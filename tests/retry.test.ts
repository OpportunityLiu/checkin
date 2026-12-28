import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Store } from '../lib/store'
import { v4 } from './schema'

const at = (time: string, day = 15) => Date.parse('2026-12-' + day + 'T' + time)
function setup(t: TestContext, first = '08:00', ...others: string[]) {
  const clock = { now: at('06:00') }
  t.mock.method(Date, 'now', () => clock.now)
  const dir = mkdtempSync(join(tmpdir(), 'checkin-retry-'))
  const db = new Store(dir)
  t.after(() => {
    db.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const template = db.saveTemplate({ name: '示例', url: 'https://example.org', script: 'return {}' })
  const points = [first, ...others].map((time) => ({ time, sigma: 0, tau: 0, before: 0, after: 0 }))
  const payload = {
    name: '任务',
    templateId: template.id,
    schedule: { points },
    enabled: true,
    variables: {},
    screenshot: false,
  }
  const task = db.saveTask(payload)
  db.acquire('worker')
  clock.now = at(first)
  db.scheduleDue()
  const run = db.claim('worker')!
  assert.equal(run.trigger, 'schedule')
  return { db, clock, payload, task, run }
}

test('定时失败从结束时刻指数退避，封顶一小时后继续重试，成功不影响当天其他组', (t) => {
  const { db, clock, task, run } = setup(t, '08:00', '18:00')
  assert.equal(run.retryAttempt, 0)
  assert.equal(run.retryOf, null)
  let current = run
  for (const [i, minutes] of [1, 2, 4, 8, 16, 32, 60, 60, 60].entries()) {
    clock.now += 7_123
    db.finish(current.id, 'failed', '失败')
    const due = clock.now + minutes * 60_000
    const saved = db.snapshot(true).tasks[0]
    assert.deepEqual(saved.retry, { at: due, attempt: i + 1, runId: current.id })
    assert.equal(saved.nextAt, at('18:00'))
    clock.now = due - 1
    db.scheduleDue()
    assert.equal(db.claim('worker'), undefined)
    clock.now = due
    db.scheduleDue()
    db.scheduleDue()
    const retry = db.claim('worker')!
    assert.equal(retry.trigger, 'retry')
    assert.equal(retry.retryAttempt, i + 1)
    assert.equal(retry.retryOf, current.id)
    assert.equal(db.task(task.id).retry, null)
    current = retry
  }
  db.finish(current.id, 'success', '完成')
  assert.equal(db.task(task.id).retry, null)
  clock.now = at('18:00')
  db.scheduleDue()
  assert.equal(db.claim('worker')?.trigger, 'schedule')
  assert.equal(db.task(task.id).nextAt, at('08:00', 16))
})

test('查看失败记录不取消重试，重试成功仍保留之前未查看的失败', (t) => {
  const { db, clock, task, run } = setup(t)
  db.finish(run.id, 'failed', '首次失败')
  clock.now = at('08:01')
  db.scheduleDue()
  const first = db.claim('worker')!
  db.finish(first.id, 'failed', '重试失败')
  const pending = db.task(task.id)
  assert.equal(pending.unreadFailures, 2)
  assert.equal(pending.retry?.at, at('08:03'))
  const detail = db.run(first.id)
  db.review(task.id, [first.id])
  assert.deepEqual(db.task(task.id), { ...pending, unreadFailures: 1 })
  assert.deepEqual(db.run(first.id), { ...detail, reviewedAt: clock.now })
  clock.now = at('08:03')
  db.scheduleDue()
  const second = db.claim('worker')!
  assert.equal(second.retryOf, first.id)
  db.finish(second.id, 'success', '完成')
  const snapshot = db.snapshot(true)
  assert.equal(snapshot.runs[0].status, 'success')
  assert.equal(snapshot.tasks[0].unreadFailures, 1)
  assert.deepEqual(
    db.history(task.id, true).map((item) => item.reviewedAt),
    [null, at('08:01'), null],
  )
  db.review(task.id, [run.id])
  assert.equal(db.task(task.id).unreadFailures, 0)
})

test('重启保留等待，其他任务可手动执行，到点的重试共用唯一浏览器', (t) => {
  const { db, clock, payload, task, run } = setup(t)
  db.finish(run.id, 'failed', '失败')
  db.release('worker')
  const worker = new Store(db.dir)
  t.after(() => worker.db.close())
  worker.acquire('replacement')
  assert.deepEqual(worker.task(task.id).retry, { at: at('08:01'), attempt: 1, runId: run.id })
  const manual = db.manual(db.saveTask({ ...payload, enabled: false }).id)
  assert.equal(worker.claim('replacement')?.id, manual.id)
  clock.now = at('08:01')
  worker.scheduleDue()
  const queued = db.history(task.id, true)[0]
  assert.equal(queued.status, 'queued')
  assert.equal(queued.retryOf, run.id)
  assert.equal(queued.retryAttempt, 1)
  assert.equal(db.claim('replacement'), undefined)
  worker.finish(manual.id, 'success', '完成')
  assert.equal(worker.claim('replacement')?.id, queued.id)
  db.cancel(queued.id)
  worker.finish(queued.id, 'failed', '迟到的失败')
  assert.equal(db.run(queued.id).status, 'cancelled')
  assert.equal(db.task(task.id).retry, null)
})

test('手动执行取代等待，手动签到和登录失败都不再安排重试', (t) => {
  const { db, clock, task, run } = setup(t)
  db.finish(run.id, 'failed', '失败')
  assert.ok(db.task(task.id).retry)
  const manual = db.manual(task.id)
  assert.equal(db.task(task.id).retry, null)
  assert.equal(db.claim('worker')?.id, manual.id)
  db.finish(manual.id, 'failed', '手动失败')
  assert.equal(db.task(task.id).retry, null)
  const login = db.login(task.id)
  assert.equal(db.claim('worker')?.id, login.run.id)
  db.finish(login.run.id, 'failed', '登录失败')
  assert.equal(db.task(task.id).retry, null)
  clock.now = at('08:01')
  db.scheduleDue()
  assert.equal(db.claim('worker'), undefined)
})

for (const status of ['already', 'login_required', 'manual_required', 'unconfirmed', 'cancelled'] as const) {
  test(`重试结果为 ${status} 时停止重试`, (t) => {
    const { db, clock, task, run } = setup(t)
    db.finish(run.id, 'failed', '失败')
    clock.now = at('08:01')
    db.scheduleDue()
    const retry = db.claim('worker')!
    db.finish(retry.id, status, status)
    assert.equal(db.task(task.id).retry, null)
  })
}

for (const action of ['取消', '暂停再恢复', '删除']) {
  test(`${action}任务后不再执行等待中的重试`, (t) => {
    const { db, clock, payload, task, run } = setup(t)
    db.finish(run.id, 'failed', '失败')
    assert.ok(db.task(task.id).retry)
    if (action === '取消') {
      db.cancel(run.id)
      assert.equal(db.run(run.id).status, 'failed')
      assert.equal(db.task(task.id).retry, null)
    } else if (action === '暂停再恢复') {
      assert.equal(db.saveTask({ ...payload, enabled: false }, task.id).retry, null)
      assert.equal(db.saveTask(payload, task.id).retry, null)
    } else {
      db.deleteTask(task.id)
      assert.deepEqual(db.snapshot().runs, [])
    }
    clock.now = at('08:01')
    db.scheduleDue()
    assert.equal(db.claim('worker'), undefined)
  })
}

test('下一组定时等于或早于重试时刻时只运行该组', (t) => {
  const { db, clock, task, run } = setup(t, '08:00', '08:01', '08:02')
  let current = run
  for (const time of ['08:01', '08:02']) {
    db.finish(current.id, 'failed', '失败')
    assert.equal(db.task(task.id).retry, null)
    clock.now = at(time)
    db.scheduleDue()
    current = db.claim('worker')!
    assert.equal(current.trigger, 'schedule')
    assert.equal(current.retryAttempt, 0)
    clock.now += 15_000
  }
})

test('从 v4 升级保留定时和失败记录，只为升级后的失败安排重试', (t) => {
  const { db, clock, task, run } = setup(t, '08:00', '10:00')
  db.release('worker')
  db.db.exec(v4)
  db.db.prepare("UPDATE runs SET status='failed',endedAt=?,message='旧记录'").run(clock.now)
  const worker = new Store(db.dir)
  t.after(() => worker.db.close())
  worker.acquire('upgraded')
  assert.equal(worker.run(run.id).message, '旧记录')
  assert.equal(worker.run(run.id).retryAttempt, 0)
  assert.equal(worker.task(task.id).nextAt, at('10:00'))
  assert.equal(worker.task(task.id).retry, null)
  clock.now = at('10:00')
  worker.scheduleDue()
  const fresh = worker.claim('upgraded')!
  assert.equal(fresh.trigger, 'schedule')
  worker.finish(fresh.id, 'failed', '新记录')
  assert.equal(worker.task(task.id).retry?.at, at('10:01'))
})

test('登录阻塞到点的重试，若下一组也已到点则只排正常定时', (t) => {
  const { db, clock, task, run } = setup(t, '08:00', '08:02')
  db.finish(run.id, 'failed', '失败')
  const login = db.login(task.id).run
  db.claim('worker')
  clock.now = at('08:01')
  db.scheduleDue()
  assert.equal(db.task(task.id).retry?.at, clock.now)
  clock.now = at('08:02')
  db.scheduleDue()
  db.finish(login.id, 'success', '已登录')
  db.scheduleDue()
  assert.equal(db.claim('worker')?.trigger, 'schedule')
  assert.equal(db.task(task.id).retry, null)
})

for (const status of ['success', 'unconfirmed', 'failed'] as const) {
  test('重试执行覆盖下一组时间点，结果为 ' + status, (t) => {
    const { db, clock, task, run } = setup(t, '08:00', '08:02')
    db.finish(run.id, 'failed', '失败')
    clock.now = at('08:01')
    db.scheduleDue()
    const retry = db.claim('worker')!
    clock.now = at('08:02')
    db.scheduleDue()
    db.finish(retry.id, status, status)
    db.scheduleDue()
    assert.equal(db.claim('worker')?.trigger, status === 'failed' ? 'schedule' : undefined)
    assert.equal(db.task(task.id).retry, null)
    assert.equal(db.task(task.id).nextAt, at('08:00', 16))
  })
}

test('昨天排队的重试不会覆盖今天零点的新定时', (t) => {
  const { db, clock, task, run } = setup(t, '23:58', '00:00')
  db.finish(run.id, 'failed', '失败')
  clock.now = at('23:59')
  db.scheduleDue()
  const queued = db.history(task.id)[0]
  assert.equal(queued.trigger, 'retry')
  clock.now = at('00:00', 16)
  db.scheduleDue()
  assert.equal(db.claim('worker')?.trigger, 'schedule')
  assert.equal(db.run(queued.id).status, 'cancelled')
  assert.equal(db.task(task.id).nextAt, at('23:58', 16))
})

test('首次重试恰好到当地零点时不安排重试', (t) => {
  const { db, task, run } = setup(t, '23:59')
  db.finish(run.id, 'failed', '失败')
  assert.equal(db.task(task.id).retry, null)
})

for (const stage of ['等待', '排队', '执行']) {
  test(`重试在${stage}期间跨日，次日不再继续`, (t) => {
    const { db, clock, task, run } = setup(t, '23:58')
    db.finish(run.id, 'failed', '失败')
    assert.equal(db.task(task.id).retry?.at, at('23:59'))
    clock.now = at('23:59')
    if (stage !== '等待') db.scheduleDue()
    const retry = stage === '执行' ? db.claim('worker') : undefined
    if (stage === '执行') assert.equal(retry?.trigger, 'retry')
    clock.now = at('00:00', 16)
    if (retry) db.finish(retry.id, 'failed', '跨日失败')
    if (stage === '排队') {
      assert.equal(db.claim('worker'), undefined)
      assert.equal(db.history(task.id)[0].status, 'cancelled')
    }
    db.scheduleDue()
    assert.equal(db.claim('worker'), undefined)
    assert.equal(db.task(task.id).retry, null)
    assert.equal(db.task(task.id).nextAt, at('23:58', 16))
  })
}
