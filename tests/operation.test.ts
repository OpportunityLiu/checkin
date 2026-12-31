import assert from 'node:assert/strict'
import test from 'node:test'
import type { CDPSession, Page } from 'puppeteer-core'
import { allowedCommand, prepareInspector } from '../worker/devtools'
import { pageInput } from '../worker/page-view'
import { operationClock } from '../worker/runner'

test('手动操作的空闲、硬上限和命令超时分别生效，活动不能延长命令和会话上限', (t) => {
  const minute = 60_000
  let now = 0
  t.mock.method(Date, 'now', () => now)
  const clock = operationClock(now)
  assert.equal(clock.expired(15 * minute - 1), undefined)
  assert.match(clock.expired(15 * minute)!, /15 分钟/)
  now = 10 * minute
  clock.activity(Infinity)
  assert.equal(clock.expired(15 * minute), undefined)
  assert.match(clock.expired(25 * minute)!, /15 分钟/)
  clock.executing(true)
  now += minute
  clock.activity(now + 15 * minute)
  assert.equal(clock.expired(12 * minute - 1), undefined)
  assert.match(clock.expired(12 * minute)!, /120 秒/)
  clock.executing(false)
  assert.equal(clock.expired(12 * minute), undefined)
  for (now = 20 * minute; now < 60 * minute; now += 10 * minute) clock.activity(now + 15 * minute)
  assert.equal(clock.expired(60 * minute - 1), undefined)
  assert.match(clock.expired(60 * minute)!, /60 分钟/)
})

test('调试通道限制命令作用域，不能附加到其他浏览器目标', () => {
  for (const method of [
    'DOM.enable',
    'Network.enable',
    'Runtime.evaluate',
    'Debugger.enable',
    'Target.getTargetInfo',
  ])
    assert.ok(allowedCommand(method, {}))
  for (const method of [
    'Browser.close',
    'Target.createTarget',
    'Target.attachToTarget',
    'Storage.getCookies',
    'Page.setDownloadBehavior',
    'Network.getAllCookies',
    'DOM.setFileInputFiles',
  ])
    assert.equal(allowedCommand(method, {}), false)
  assert.equal(allowedCommand('Target.getTargetInfo', { targetId: 'other' }), false)
  assert.equal(allowedCommand('Runtime.evaluate', { sessionId: 'other' }), false)
})

test('预采集连接超时后允许继续加载网页，迟到的连接会被回收', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const session = Promise.withResolvers<CDPSession>()
  const inspector = prepareInspector({ createCDPSession: () => session.promise } as unknown as Page)
  t.mock.timers.tick(1000)
  await assert.rejects(inspector.ready, /timed out/)
  const done = Promise.withResolvers<void>()
  session.resolve({
    on() {},
    async send() {},
    async detach() {
      done.resolve()
    },
  } as unknown as CDPSession)
  await done.promise
  inspector.close()
})

test('网页失焦时释放按下的鼠标和按键，不保留修饰键', async () => {
  const events: { type: string; modifiers?: number; buttons?: number }[] = []
  const input = pageInput({
    async send(_: string, params: (typeof events)[number]) {
      events.push(params)
    },
  } as unknown as CDPSession)
  await input.dispatch({
    type: 'keyDown',
    key: 'Shift',
    code: 'ShiftLeft',
    keyCode: 16,
    modifiers: 8,
    repeat: false,
  })
  await input.dispatch({ type: 'down', button: 'left', x: 20, y: 30, clicks: 1 })
  await input.dispatch({ type: 'move', button: 'left', x: 40, y: 50, clicks: 0 })
  await input.dispatch({ type: 'blur' })
  await input.dispatch({ type: 'move', button: 'left', x: 40, y: 50, clicks: 0 })
  assert.deepEqual(
    events.map((e) => e.type),
    ['rawKeyDown', 'mousePressed', 'mouseMoved', 'mouseReleased', 'keyUp', 'mouseMoved'],
  )
  assert.equal(events[2].buttons, 1)
  assert.equal(events[2].modifiers, 8)
  assert.equal(events.at(-1)?.buttons, 0)
  assert.equal(events.at(-1)?.modifiers, 0)
})
