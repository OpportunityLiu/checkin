import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { executeBrowser } from '../worker/browser'
import { resolveLocale } from '../worker/locale'
import type { Template } from '../lib/types'

test('浏览器 LOCALE 默认使用简体中文，规范化语言标签并拒绝格式错误的值', () => {
  assert.equal(resolveLocale(undefined), 'zh-CN')
  assert.equal(resolveLocale('  '), 'zh-CN')
  assert.equal(resolveLocale(' zh-hant-tw '), 'zh-Hant-TW')
  assert.throws(() => resolveLocale('en_US.UTF-8'), /LOCALE 无效/)
})

test('在启动浏览器之前拒绝不支持的入口', async () => {
  for (const url of ['file:///index.html', 'https://example:example@example.invalid/']) {
    const result = await executeBrowser(
      {
        template: { id: 1, name: '异常地址', url, script: 'return true', updatedAt: 0 },
        variables: {},
        profileDir: '',
      },
      () => {},
    )
    assert.equal(result.status, 'failed')
    assert.match(result.message, /HTTP/)
  }
})

// No account, external website, or downloaded test script is used. The browser
// test is opt-in to keep an ordinary unit test run from downloading a browser.
const browserTest = process.env.CHECKIN_BROWSER_PATH || process.env.CHECKIN_BROWSER_TEST === '1'
const script = await readFile(new URL('../examples/basic.js', import.meta.url), 'utf8')

test(
  '本地浏览器执行、状态复用与失败处理',
  {
    skip: browserTest ? false : '指定 CHECKIN_BROWSER_PATH 或 CHECKIN_BROWSER_TEST=1 执行浏览器测试',
    timeout: 120_000,
  },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'checkin-browser-'))
    t.after(async () => {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    })
    let logins = 0
    let checkins = 0
    let unexpectedRequests = 0
    const server = createServer(async (request, response) => {
      response.setHeader('Content-Type', 'text/html; charset=utf-8')
      response.setHeader('Cache-Control', 'no-store')
      if (request.url === '/external') unexpectedRequests++
      if (request.url === '/nested/echo') {
        let body = ''
        for await (const chunk of request) body += chunk
        response.setHeader('Content-Type', 'application/json')
        response.end(
          JSON.stringify({
            method: request.method,
            referer: request.headers.referer,
            custom: request.headers['x-example'],
            hasCookie: !!request.headers.cookie,
            body,
          }),
        )
        return
      }
      if (request.url === '/verify') {
        response.end('<label>请输入验证码<input name="captcha"></label>')
        return
      }
      if (request.url === '/signin' && request.method === 'POST') {
        logins++
        response
          .writeHead(303, {
            'Set-Cookie': 'member=yes; HttpOnly; Max-Age=3600; SameSite=Strict; Path=/',
            Location: '/',
          })
          .end()
        return
      }
      if (!request.headers.cookie?.includes('member=yes')) {
        response.end(
          '<form action="/signin" method="post"><input id="name" name="name"><input id="pin" name="pin" type="password"><button id="login">登录</button></form>',
        )
        return
      }
      if (request.url === '/checkin' && request.method === 'POST') {
        checkins++
        response.writeHead(303, { Location: '/' }).end()
        return
      }
      response.end(
        '<main id="member">' +
          (checkins
            ? '<h1 id="done">今日已签到</h1><span id="reward">12</span>'
            : '<form action="/checkin" method="post"><button id="checkin">签到</button></form>') +
          '</main>',
      )
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const url = 'http://127.0.0.1:' + address.port + '/'
    const template: Template = { id: 1, name: '本地演示', url, script, updatedAt: Date.now() }
    const profileDir = join(dir, 'task-1')
    const variables = { name: 'fixture-account', pin: 'example-only-pin' }
    const logs: string[] = []
    const log = (line: string) => logs.push(line)
    const input = { template, profileDir, variables }
    let browserPid = 0
    const result = await executeBrowser(input, log, (pid) => {
      browserPid = pid
    })
    assert.deepEqual(result, { status: 'success', message: '签到获得 12 积分' })
    assert.ok(browserPid > 0)
    assert.equal(logins, 1)
    assert.equal(checkins, 1)
    assert.match(logs.join(' '), /已登录/)
    assert.doesNotMatch(logs.join(' '), /fixture-account|example-only-pin/)

    const existing = await executeBrowser({ ...input, variables: {} }, log)
    assert.equal(existing.status, 'already', existing.message)
    assert.equal(logins, 1)
    assert.equal(checkins, 1)
    await t.test('脚本 fetch 跟随当前页面解析相对路径，支持自定义请求头和表单且不导航', async () => {
      const fetchScript = `
        await page.goto(new URL('/nested/index?tab=1#part', page.url()).href)
        const before = page.url()
        const first = await fetch('./echo')
        if (!(first instanceof Response) || !first.ok) throw Error('响应类型或状态错误')
        const headers = new Headers({Referer: new URL('/custom', before).href, 'X-Example': 'demo'})
        const request = new Request(new URL('echo', before), {
          method: 'POST', headers, body: new URLSearchParams({note: '测试 a&b'})
        })
        const second = await fetch(request)
        if (page.url() !== before || !await page.$('#member')) throw Error('当前页面发生变化')
        return {status: 'success', message: JSON.stringify([await first.json(), await second.json()])}
      `
      const fetched = await executeBrowser(
        { ...input, variables: {}, template: { ...template, script: fetchScript } },
        log,
      )
      assert.equal(fetched.status, 'success', fetched.message)
      assert.deepEqual(JSON.parse(fetched.message), [
        { method: 'GET', referer: url + 'nested/index?tab=1', hasCookie: true, body: '' },
        {
          method: 'POST',
          referer: url + 'custom',
          custom: 'demo',
          hasCookie: true,
          body: new URLSearchParams({ note: '测试 a&b' }).toString(),
        },
      ])
    })
    await t.test('先请求模式使用模板基准地址，页面不提前访问入口', async () => {
      const direct = await executeBrowser(
        {
          ...input,
          template: {
            ...template,
            url: url + 'nested/start#section',
            script: `// @checkin fetch-first
          const res=await fetch('echo')
          const digest=await crypto.subtle.digest('SHA-256', new TextEncoder().encode('demo'))
          return {status:'success',message:JSON.stringify([page.url(),(await res.json()).referer,digest.byteLength])}`,
          },
        },
        log,
      )
      assert.equal(direct.status, 'success', direct.message)
      assert.deepEqual(JSON.parse(direct.message), ['about:blank', url + 'nested/start', 32])
    })
    const isolated = await executeBrowser(
      {
        template,
        profileDir: join(dir, 'task-2'),
        variables: {},
      },
      log,
    )
    assert.equal(isolated.status, 'login_required', isolated.message)
    const manual = await executeBrowser(
      {
        ...input,
        template: { ...template, url: url + 'verify', script: 'throw Error("不应该执行")' },
      },
      log,
    )
    assert.equal(manual.status, 'manual_required', manual.message)
    const screenshotPath = join(dir, 'failure.png')
    const unknown = await executeBrowser(
      {
        ...input,
        screenshotPath,
        template: { ...template, script: 'return true' },
      },
      log,
    )
    assert.equal(unknown.status, 'unconfirmed', unknown.message)
    assert.deepEqual(
      (await readFile(screenshotPath)).subarray(0, 8),
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    )
    const failed = await executeBrowser(
      {
        ...input,
        template: { ...template, script: 'throw Error("示例异常 " + vars.pin)' },
      },
      log,
    )
    assert.equal(failed.status, 'failed')
    assert.match(failed.message, /示例异常/)
    assert.match(failed.message, /checkin\.js:1:\d+/)
    assert.doesNotMatch([...logs, failed.message].join(' '), /fixture-account|example-only-pin/)
    const caught = await executeBrowser(
      {
        ...input,
        template: {
          ...template,
          script: `// @checkin fetch-first
            try {
              throw new Error('测试异常 ' + vars.pin)
            } catch (error) {
              console.error(error)
            }
            console.debug('Authorization: Bearer raw-header')
            log('url?token=raw-token')
            return { status: 'unconfirmed', message: '未确认' }`,
        },
      },
      log,
    )
    assert.equal(caught.status, 'unconfirmed')
    assert.match(logs.join(' '), /checkin\.js:3:\d+.*测试异常 \*\*\*/)
    assert.doesNotMatch(logs.join(' '), /raw-header|raw-token|example-only-pin/)
    const guarded = await executeBrowser(
      {
        ...input,
        template: { ...template, script: `await page.goto('http://localhost:${address.port}/external')` },
      },
      log,
    )
    assert.equal(guarded.status, 'failed')
    assert.match(guarded.message, /仅允许/)
    assert.equal(unexpectedRequests, 0)
    assert.equal(logins, 1)
    assert.equal(checkins, 1)
  },
)
