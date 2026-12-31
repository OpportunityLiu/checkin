import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import type { Page } from 'puppeteer-core'
import { createRepl } from '../worker/repl'

const entry = new URL('https://example.invalid/')
async function fixture(t: TestContext) {
  const lines: string[] = []
  const counters = { calls: 0, detached: 0 }
  const page = {
    url: () => entry.origin + '/nested/page',
    title: async () => 'Example ' + ++counters.calls,
    createCDPSession: async () => ({
      detach: async () => ++counters.detached,
      send: async (action: string) => {
        assert.equal(action, 'Network.getCookies')
        return { cookies: [] }
      },
    }),
  } as unknown as Page
  const repl = await createRepl(page, entry, { name: 'fixture-private' }, (level, text) =>
    lines.push(level + ' ' + text),
  )
  t.after(() => repl.dispose())
  const evaluate = (code: string, trace = false) => repl.evaluate(code, 'repl', trace)
  const script = (code: string) => repl.evaluate(code, 'script', false)
  return { repl, lines, counters, evaluate, script }
}

test('REPL 保留声明和对象引用，支持顶层 await 和未显式 await 的 Promise，不重放历史命令', async (t) => {
  const { counters, evaluate, script } = await fixture(t)
  assert.equal(await evaluate('const title = await page.title()'), 'undefined')
  assert.equal(await evaluate('title'), '"Example 1"')
  assert.equal(await evaluate('let state = { count: 1 }; state.self = state; ++state.count'), '2')
  assert.equal(await evaluate('state'), '{"count":2,"self":"[Circular]"}')
  assert.equal(await evaluate('new Promise(resolve => setTimeout(resolve, 1, title))'), '"Example 1"')
  assert.equal(counters.calls, 1)
  assert.equal(await evaluate('typeof process + " " + typeof require'), '"undefined undefined"')
  assert.equal(await evaluate('Object.isFrozen(vars)'), 'true')
  assert.equal(await evaluate('42n'), '42n')
  assert.equal(await evaluate('NaN'), 'NaN')
  assert.equal(await evaluate('-0'), '-0')
  const full = 'const title = await page.title(); return {status:"success", message:title}'
  assert.equal(await script(full), '{"status":"success","message":"Example 2"}')
  assert.equal(await script(full), '{"status":"success","message":"Example 3"}')
  assert.equal(await evaluate('title'), '"Example 1"')
})

test('REPL 结果、日志和异常共享脱敏规则，语法错误后可继续执行', async (t) => {
  const { evaluate, script, lines } = await fixture(t)
  assert.equal(await evaluate('vars.name'), '"***"')
  assert.equal(
    await evaluate('({ account: vars.name, token: "test-token" })'),
    '{"account":"***","token":"***"}',
  )
  await evaluate('console.warn(vars.name); log({ password: "test-password" })')
  await script('log(vars.name)')
  assert.deepEqual(lines, ['WARN ***', 'INFO {"password":"***"}', 'INFO ***'])
  await assert.rejects(evaluate('const bad = ;'), /SyntaxError/)
  await assert.rejects(evaluate('throw new Error(vars.name)'), /checkin\.js:1:\d+\): \*\*\*$/)
  await assert.rejects(
    script('await page.title()\nthrow new Error(vars.name)'),
    /checkin\.js:2:\d+\): \*\*\*$/,
  )
  assert.equal(await evaluate('await Promise.resolve(123)'), '123')
})

test('Worker 请求摘要逐跳显示并屏蔽变量和地址参数，关闭后无输出', async (t) => {
  const { lines, evaluate } = await fixture(t)
  t.mock.method(globalThis, 'fetch', async (req: Request) => {
    if (req.method === 'POST') {
      return new Response(null, { status: 303, headers: { Location: '/done?info=hidden' } })
    }
    if (req.url.endsWith('/failed')) throw new TypeError('fetch failed')
    return new Response('private-response')
  })
  const command =
    'const res = await fetch(vars.name + "?info=hidden", { method: "POST", headers: {"x-test":"hidden"}, body:"hidden" }); res.status'
  assert.equal(await evaluate(command, true), '200')
  assert.equal(await evaluate('await fetch("/silent"); 0'), '0')
  await assert.rejects(evaluate('await fetch("/failed")', true), /fetch failed/)
  assert.equal(lines.length, 3)
  assert.match(lines[0], /^FETCH POST \/nested\/\*\*\*  303  \d+ ms$/)
  assert.match(lines[1], /^FETCH GET \/done  200  \d+ ms$/)
  assert.match(lines[2], /^FETCH GET \/failed  请求失败  \d+ ms$/)
})

test('REPL 串行执行，销毁时清理定时器与连接，新环境不继承旧变量', async (t) => {
  const { repl, lines, evaluate, counters } = await fixture(t)
  const pending = evaluate('const oldValue = 1; await new Promise(resolve => setTimeout(resolve, 5))')
  await assert.rejects(evaluate('page.title()'), /正在执行/)
  await pending
  await evaluate('setTimeout(() => { page.title(); log("late") }, 30); undefined')
  repl.dispose()
  repl.dispose()
  await assert.rejects(evaluate('1'), /已关闭/)
  await wait(50)
  assert.equal(counters.detached, 1)
  assert.equal(counters.calls, 0)
  assert.deepEqual(lines, [])
  const next = await fixture(t)
  assert.equal(await next.evaluate('typeof oldValue'), '"undefined"')
})
