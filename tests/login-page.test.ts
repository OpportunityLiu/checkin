import assert from 'node:assert/strict'
import test from 'node:test'
import type { HTTPResponse } from 'puppeteer-core'
import { loadLoginPage, loginError } from '../worker/login-page'

const url = 'https://example.invalid/?ticket=private'

test('慢入口只提醒一次，继续等待响应并记录 HTTP 状态和耗时', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const { signal } = new AbortController()
  const pending = Promise.withResolvers<HTTPResponse | null>()
  const logs: string[] = []
  const opened = loadLoginPage(
    {
      goto: (target, options) => {
        assert.equal(target, url)
        assert.equal(options?.timeout, 0)
        assert.equal(options?.signal, signal)
        return pending.promise
      },
    },
    url,
    signal,
    (msg, level) => logs.push(level + ' ' + msg),
  )
  t.mock.timers.tick(29_999)
  assert.deepEqual(logs, [])
  t.mock.timers.tick(35_001)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /^WARN .*30 秒.*仍在加载/)
  pending.resolve({ status: () => 503 } as HTTPResponse)
  await opened
  assert.match(logs[1], /^WARN .*HTTP 503.*65\.0 秒/)
  assert.ok(!logs.join('').includes('private'))
})

test('保存或结束后忽略迟到的导航错误和慢加载提醒', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const controller = new AbortController()
  const pending = Promise.withResolvers<null>()
  const logs: string[] = []
  const opened = loadLoginPage({ goto: () => pending.promise }, url, controller.signal, (msg) =>
    logs.push(msg),
  )
  controller.abort()
  t.mock.timers.tick(30_000)
  pending.reject(new Error('Target closed ' + url))
  await opened
  assert.deepEqual(logs, [])
})

test('登录错误仅输出已知原因，省略入口参数、命令和文件路径', () => {
  assert.equal(loginError(new Error('net::ERR_CONNECTION_RESET at ' + url)), 'net::ERR_CONNECTION_RESET')
  assert.equal(loginError(Object.assign(new Error('open /secret'), { code: 'EACCES' })), 'EACCES')
  assert.equal(loginError(new Error('ProcessSingleton /secret')), '浏览器资料正在使用')
  assert.equal(loginError(new Error('--arg=' + url)), '未知错误')
})
