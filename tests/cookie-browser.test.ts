import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { executeBrowser } from '../worker/browser'

const browserTest = process.env.CHECKIN_BROWSER_PATH || process.env.CHECKIN_BROWSER_TEST === '1'

test(
  '脚本 fetch 和当前任务的浏览器双向共享站内 Cookie',
  {
    skip: browserTest ? false : '指定 CHECKIN_BROWSER_PATH 或 CHECKIN_BROWSER_TEST=1 执行浏览器测试',
    timeout: 90_000,
  },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'checkin-cookie-'))
    // Compare the requests received by the local fixture. Scripts need not read or log cookie values.
    const received = new Map<string, string[]>()
    const server = createServer((req, res) => {
      const path = req.url!
      received.set(path, req.headers.cookie?.split(/;\s*/).sort() ?? [])
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      if (path === '/entry') res.setHeader('Set-Cookie', 'member=initial; HttpOnly; Path=/; SameSite=Strict')
      if (path === '/rotate') {
        res.writeHead(302, {
          'Set-Cookie': ['member=rotated==; HttpOnly; Path=/', 'theme=light; Path=/account'],
          Location: '/account/landing',
        })
      }
      if (path === '/account/browser') res.setHeader('Set-Cookie', 'member=updated; HttpOnly; Path=/')
      if (path === '/omit') res.setHeader('Set-Cookie', 'member=ignored; HttpOnly; Path=/')
      if (path === '/delete') {
        res.setHeader('Set-Cookie', [
          'member=gone; Path=/; HttpOnly; Max-Age=0',
          'theme=gone; Path=/account; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
        ])
      }
      if (path === '/nested/start') res.setHeader('Set-Cookie', 'mode=direct; Path=/; HttpOnly; Max-Age=3600')
      if (path === '/preferences/start') {
        res.setHeader('Set-Cookie', ['theme=light; Path=/; Max-Age=3600', 'panel=open; Path=/'])
      }
      if (path === '/preferences/update') res.setHeader('Set-Cookie', 'theme=dark; Path=/; Max-Age=3600')
      if (path === '/preferences/clear') res.setHeader('Set-Cookie', 'theme=gone; Path=/; Max-Age=0')
      res.end('<p>OK</p>')
    })
    t.after(async () => {
      server.closeAllConnections()
      server.close()
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const origin = 'http://127.0.0.1:' + address.port
    async function run(
      profile: string,
      script: string,
      path = '/entry',
      variables: Record<string, string> = {},
    ) {
      const logs: string[] = []
      const result = await executeBrowser(
        {
          profileDir: join(dir, profile),
          variables,
          template: { id: 1, name: '本机模拟站', url: origin + path, script, updatedAt: 0 },
        },
        (line) => logs.push(line),
      )
      assert.equal(result.status, 'success', result.message)
      return [...logs, result.message].join('\n')
    }

    await t.test('请求中得到的 Cookie 会脱敏，数字积分仍可阅读', async () => {
      const output = await run(
        'redact',
        `
        const res = await fetch('/rotate', { redirect: 'manual' })
        log(res.headers.getSetCookie())
        return { status: 'success', message: '本次 101 积分' }
      `,
      )
      assert.doesNotMatch(output, /rotated==|theme=light/)
      assert.match(output, /101 积分/)
    })

    await t.test('页面、请求和重定向逐次更新，遵循 HttpOnly、路径、过期和删除', async () => {
      await run(
        'mixed',
        `
        await fetch('/rotate')
        await fetch('/accounting')
        await page.goto(new URL('/account/page', page.url()).href)
        await page.evaluate(async () => {
          if (document.cookie !== 'theme=light') throw Error('页面可见的 Cookie 不正确')
          await fetch('/account/browser')
        })
        await fetch('/account/updated')
        await fetch('/delete')
        await fetch('/account/after-delete')
        await page.goto(new URL('/account/final', page.url()).href)
        return { status: 'success', message: '完成' }
      `,
      )
      assert.deepEqual(received.get('/rotate'), ['member=initial'])
      for (const path of ['/account/landing', '/account/page', '/account/browser']) {
        assert.deepEqual(received.get(path), ['member=rotated==', 'theme=light'], path)
      }
      assert.deepEqual(received.get('/accounting'), ['member=rotated=='])
      assert.deepEqual(received.get('/account/updated'), ['member=updated', 'theme=light'])
      assert.deepEqual(received.get('/delete'), ['member=updated'])
      assert.deepEqual(received.get('/account/after-delete'), [])
      assert.deepEqual(received.get('/account/final'), [])
    })

    await t.test('omit 不读取也不保存，手写 Cookie 仅覆盖本次请求', async () => {
      await run(
        'options',
        `
        await fetch('/omit', { credentials: 'omit' })
        await fetch('/explicit', { headers: { cOoKiE: 'one=only' } })
        await fetch('/normal')
        await page.goto(new URL('/visible', page.url()).href)
        return { status: 'success', message: '完成' }
      `,
      )
      assert.deepEqual(received.get('/omit'), [])
      assert.deepEqual(received.get('/explicit'), ['one=only'])
      assert.deepEqual(received.get('/normal'), ['member=initial'])
      assert.deepEqual(received.get('/visible'), ['member=initial'])
    })

    await t.test(
      '重启后保留同一资料的 localStorage 和持久 Cookie 更新，隔离其他资料并遵守删除和会话期限',
      async () => {
        // Each run closes the browser. Check the initial request before any page script can change it.
        for (const [profile, step, before, after, cookies] of [
          ['prefs', 'start', null, 'grid', []],
          ['prefs', 'update', 'grid', 'list', ['theme=light']],
          ['separate', 'isolated', null, 'compact', []],
          ['prefs', 'clear', 'list', null, ['theme=dark']],
          ['prefs', 'final', 'list', null, []],
        ] as const) {
          const path = '/preferences/' + step
          await run(
            profile,
            `
          await page.evaluate((before, after) => {
            if (localStorage.getItem('layout') !== before) throw Error('布局偏好不匹配')
            if (after) localStorage.setItem('layout', after)
          }, ${JSON.stringify(before)}, ${JSON.stringify(after)})
          await fetch('${path}/active')
          return { status: 'success', message: '完成' }
          `,
            path,
          )
          assert.deepEqual(received.get(path), cookies, step)
        }
        assert.deepEqual(received.get('/preferences/start/active'), ['panel=open', 'theme=light'])
        assert.deepEqual(received.get('/preferences/update/active'), ['theme=dark'])
        assert.deepEqual(received.get('/preferences/clear/active'), [])
      },
    )

    await t.test('先请求模式与后续页面共享，持久 Cookie 限于原任务', async () => {
      const entry = '/nested/unused'
      await run(
        'first',
        `// @checkin fetch-first
        const response = await fetch('start')
        if (page.url() !== 'about:blank') throw Error('不应提前访问入口')
        await page.goto(new URL('next', response.url).href)
        return { status: 'success', message: '完成' }
      `,
        entry,
      )
      for (const profile of ['first', 'other']) {
        await run(
          profile,
          `// @checkin fetch-first
          await fetch('${profile}')
          return { status: 'success', message: '完成' }
        `,
          entry,
        )
      }
      assert.equal(received.has(entry), false)
      assert.deepEqual(received.get('/nested/start'), [])
      assert.deepEqual(received.get('/nested/next'), ['mode=direct'])
      assert.deepEqual(received.get('/nested/first'), ['mode=direct'])
      assert.deepEqual(received.get('/nested/other'), [])
    })
  },
)
