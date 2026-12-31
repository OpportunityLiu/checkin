import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { blankSchedule, type Run, type SchedulePoint } from '../lib/types'
import { Store } from '../lib/store'
import { validateTask, validateTemplate } from '../lib/validation'
import { handle } from '../lib/api'
import { v1, v2, v5 } from './schema'

const fixed = (time: string): SchedulePoint => ({ time, sigma: 0, tau: 0, before: 0, after: 0 })
const at = (time: string, day = 15) => Date.parse('2026-12-' + day + 'T' + time)
function planFor(db: Store, id: number): Record<string, number> {
  const row = db.db.prepare('SELECT plan FROM tasks WHERE id=?').get(id)!
  return JSON.parse(String(row.plan))
}
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'checkin-test-'))
  const db = new Store(dir)
  t.after(() => {
    db.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const template = {
    name: '示例',
    url: 'https://example.org',
    script: 'return { status:"already", message:"已签" }',
  }
  const tpl = db.saveTemplate(template)
  const payload = {
    name: '任务',
    templateId: tpl.id,
    schedule: blankSchedule(),
    enabled: true,
    variables: { pin: 'fake-secret-987' },
    screenshot: false,
  }
  return { db, payload, template }
}

test('手动和定时任务共用串行队列，不能重复运行或占用同一浏览器', (t) => {
  const { db, payload } = setup(t)
  db.acquire('first')
  const other = new Store(db.dir)
  t.after(() => other.db.close())
  assert.throws(() => other.acquire('second'), /已存在/)
  const a = db.saveTask(payload)
  const b = db.saveTask(payload)
  const manual = db.manual(a.id)
  assert.throws(() => db.manual(a.id), /排队/)
  assert.equal(db.claim('first')?.id, manual.id)
  const now = Date.now()
  db.db.prepare('UPDATE tasks SET nextAt=? WHERE id=?').run(now, b.id)
  db.scheduleDue(now)
  assert.equal(db.history(b.id)[0].trigger, 'schedule')
  assert.equal(other.claim('first'), undefined)
  assert.throws(() => other.claim('second'), /租约/)
  db.finish(manual.id, 'already', '已签')
  const scheduled = db.claim('first')!
  assert.equal(scheduled.taskId, b.id)
  assert.ok(scheduled.startedAt! >= db.run(manual.id).endedAt!)
  assert.throws(() => db.deleteTask(b.id), /执行/)
  db.cancel(scheduled.id)
  db.finish(scheduled.id, 'success', '迟到的结果')
  assert.equal(db.run(scheduled.id).status, 'cancelled')
  assert.equal(db.cancel(db.manual(a.id).id).status, 'cancelled')
})

test('旧版日志和追加日志均可查看，长文本、下载和列表摘要相互独立', async (t) => {
  const { db, payload } = setup(t)
  const origin = process.env.CHECKIN_ORIGIN || 'http://127.0.0.1:8924'
  const get = (path: string) =>
    handle(
      new Request(origin + '/api/' + path, { headers: { host: new URL(origin).host } }),
      path.split('?')[0].split('/'),
      db,
    )
  db.acquire('one')
  const task = db.saveTask(payload)
  const { id } = db.manual(task.id)
  db.claim('one')
  const url = 'runs/' + id
  const legacy = { at: Date.now(), message: '旧版日志' }
  db.db.prepare('UPDATE runs SET logs=? WHERE id=?').run(JSON.stringify([legacy]), id)
  assert.deepEqual(db.run(id).logs, [legacy])
  const long = '开头\n' + '长🧭'.repeat(50_000) + '尾部'
  const revision = db.runtime().revision
  db.log(id, long)
  assert.ok(db.runtime().revision > revision)
  const early = await get(url + '/logs')
  const version = db.snapshot(true).runs[0].logVersion!
  for (let i = 0; i < 300; i++) db.log(id, 'message-' + i)
  const summary = (await (await get('state?summary=1')).json()).runs[0]
  assert.ok(summary.logVersion > version)
  assert.deepEqual(summary.logs, [])
  const result = '完整结果' + 'xyz'.repeat(3000)
  db.finish(id, 'success', result)
  db.log(id, '运行结束后不再接收')
  const partial = await early.text()
  assert.ok(partial.includes(long))
  assert.doesNotMatch(partial, /message-0|完整结果/)
  const full = await (await get(url)).json()
  assert.equal(full.logs.length, 302)
  assert.deepEqual(full.logs[0], legacy)
  assert.equal(full.logs[1].message, long)
  assert.equal(full.logs.at(-1).message, 'message-299')
  assert.equal(full.message, result)
  assert.deepEqual(db.snapshot().runs[0], full)
  assert.deepEqual(db.history(task.id)[0], full)
  const list = await (await get('tasks/' + task.id + '/runs?summary=1')).json()
  assert.deepEqual(list[0].logs, [])
  assert.equal(list[0].message, '')
  const previews = await (await get('runs')).json()
  assert.deepEqual(previews, [{ ...list[0], message: result.slice(0, 255) + '…' }])
  const download = await get(url + '/logs')
  assert.match(download.headers.get('cache-control')!, /no-store/)
  const text = await download.text()
  assert.ok(text.includes(legacy.message) && text.includes(long) && text.includes('message-299'))
  assert.ok(text.includes(result))
  assert.doesNotMatch(text, /已截断|运行结束后不再接收/)
  db.deleteTask(task.id)
  assert.equal(db.db.prepare('SELECT * FROM run_logs WHERE runId=?').get(id), undefined)
  assert.equal((await get(url + '/logs')).status, 404)
  assert.equal((await get(url)).status, 404)
})

test('总日志按编号倒序汇总保留期内的运行，仅返回单行摘要，展开后仍能读取原文', async (t) => {
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { db, payload } = setup(t)
  const origin = process.env.CHECKIN_ORIGIN || 'http://127.0.0.1:8924'
  const get = async (): Promise<Run[]> => {
    const req = new Request(origin + '/api/runs', { headers: { host: new URL(origin).host } })
    const res = await handle(req, ['runs'], db)
    assert.equal(res.status, 200)
    assert.match(res.headers.get('cache-control')!, /no-store/)
    return res.json()
  }
  assert.deepEqual(await get(), [])
  db.acquire('worker')
  const a = db.saveTask(payload)
  const b = db.saveTask(payload)
  const failed = db.manual(a.id)
  db.claim('worker')
  const long = '🧭'.repeat(256) + '尾部'
  db.log(failed.id, '仅详情可见')
  db.finish(failed.id, 'failed', long)
  const first = await get()
  assert.deepEqual(first, [{ ...db.run(failed.id), logs: [], message: '🧭'.repeat(255) + '…' }])
  assert.equal(db.run(failed.id).message, long)
  assert.equal(db.task(a.id).unreadFailures, 1)
  db.review(a.id, [failed.id])
  const other = db.manual(b.id)
  db.claim('worker')
  db.finish(other.id, 'success', '完成\r\n  多行结果')
  const active = db.manual(a.id)
  db.claim('worker')
  db.log(active.id, '等待完成')
  const all = await get()
  assert.deepEqual(all, [
    { ...db.run(active.id), logs: [] },
    { ...db.run(other.id), message: '完成 多行结果' },
    { ...first[0], reviewedAt: now },
  ])
  db.finish(active.id, 'already', '签'.repeat(256))
  const cutoff = now - 30 * 86_400_000
  const age = db.db.prepare('UPDATE runs SET createdAt=?,startedAt=?,endedAt=? WHERE id=?')
  age.run(cutoff - 1, cutoff - 1, cutoff - 1, failed.id)
  age.run(cutoff, cutoff, cutoff, other.id)
  const retained = await get()
  assert.deepEqual(
    retained.map((r) => r.id),
    [active.id, other.id],
  )
  assert.equal(retained[0].message, '签'.repeat(256))
})

test('同源批量确认只覆盖本次展示的失败，保留其他日期、其他任务和后来出现的失败', async (t) => {
  let now = at('09:00')
  t.mock.method(Date, 'now', () => now)
  const { db, payload } = setup(t)
  const task = db.saveTask(payload)
  const other = db.saveTask(payload)
  const origin = process.env.CHECKIN_ORIGIN || 'http://127.0.0.1:8924'
  const review = (runIds: unknown, from = origin, taskId = task.id) => {
    const path = ['tasks', String(taskId), 'review']
    return handle(
      new Request(origin + '/api/' + path.join('/'), {
        method: 'POST',
        headers: { host: new URL(origin).host, origin: from, 'content-type': 'application/json' },
        body: JSON.stringify({ runIds }),
      }),
      path,
      db,
    )
  }
  db.acquire('worker')
  const fail = (taskId: number) => {
    const { id } = db.manual(taskId)
    db.claim('worker')
    db.log(id, '长日志'.repeat(50_000))
    db.finish(id, 'failed', '长结果'.repeat(5000))
    return id
  }
  const yesterday = fail(task.id)
  now = at('09:00', 16)
  const first = fail(task.id)
  const second = fail(task.id)
  const detail = db.run(second)
  const summary = db.snapshot(true).runs[0]
  assert.equal(detail.reviewedAt, null)
  assert.equal(summary.reviewedAt, null)
  assert.equal(summary.message, '')
  assert.deepEqual(summary.logs, [])
  const later = fail(task.id)
  const foreign = fail(other.id)
  const revision = db.runtime().revision
  const ids = [first, second, first, foreign]
  assert.equal((await review(ids, 'https://invalid.example')).status, 403)
  assert.equal((await review(ids, origin, other.id + 1)).status, 404)
  for (const invalid of [undefined, first, [first, '2'], [0], [-1], [0.1], [2 ** 53]])
    assert.equal((await review(invalid)).status, 400)
  assert.equal(db.task(task.id).unreadFailures, 4)
  const reviewedAt = now
  assert.equal((await review(ids)).status, 204)
  assert.deepEqual(db.run(second), { ...detail, reviewedAt })
  assert.deepEqual(db.task(task.id), { ...task, unreadFailures: 2 })
  assert.equal(db.task(other.id).unreadFailures, 1)
  now += 1000
  assert.equal((await review(ids)).status, 204)
  const reopened = new Store(db.dir)
  t.after(() => reopened.db.close())
  assert.deepEqual(
    reopened.history(task.id, true).map((run) => [run.id, run.reviewedAt]),
    [
      [later, null],
      [second, reviewedAt],
      [first, reviewedAt],
      [yesterday, null],
    ],
  )
  assert.equal(reopened.runtime().revision, revision + 1)
})

test('批量查看跳过排队、执行中以及非失败的结果', (t) => {
  const { db, payload } = setup(t)
  const task = db.saveTask(payload)
  db.acquire('worker')
  const statuses = [
    'success',
    'already',
    'login_required',
    'manual_required',
    'unconfirmed',
    'cancelled',
  ] as const
  for (const status of statuses) {
    const { id } = db.manual(task.id)
    db.review(task.id, [id])
    db.claim('worker')
    db.review(task.id, [id])
    db.finish(id, status, status)
    db.review(task.id, [id])
    assert.equal(db.run(id).reviewedAt, null)
  }
  assert.equal(db.task(task.id).unreadFailures, 0)
})

test('旧库失败记录默认未确认，过期或删除任务会清理对应的确认记录', (t) => {
  const { db, payload } = setup(t)
  const task = db.saveTask(payload)
  db.acquire('worker')
  const fail = () => {
    const { id } = db.manual(task.id)
    db.claim('worker')
    db.finish(id, 'failed', '失败')
    return id
  }
  const old = fail()
  fail()
  db.db.exec(v5)
  const upgraded = new Store(db.dir)
  t.after(() => upgraded.db.close())
  assert.equal(upgraded.run(old).reviewedAt, null)
  assert.equal(upgraded.task(task.id).unreadFailures, 2)
  assert.equal(upgraded.saveTask(payload).unreadFailures, 0)
  upgraded.review(task.id, [old])
  assert.equal(upgraded.task(task.id).unreadFailures, 1)
  const reviews = upgraded.db.prepare('SELECT runId FROM run_reviews')
  upgraded.clean(Date.now() + 31 * 86_400_000)
  assert.equal(upgraded.task(task.id).unreadFailures, 0)
  assert.deepEqual(reviews.all(), [])
  const recent = fail()
  upgraded.review(task.id, [old, recent])
  assert.equal(reviews.get()?.runId, recent)
  upgraded.deleteTask(task.id)
  assert.deepEqual(reviews.all(), [])
})

test('取消执行只返回状态，已写入的完整日志仍在详情内', (t) => {
  const { db, payload } = setup(t)
  db.acquire('worker')
  const task = db.saveTask(payload)
  const { id } = db.manual(task.id)
  db.claim('worker')
  const message = '测试'.repeat(100_000)
  db.log(id, message)
  const stopping = db.cancel(id)
  assert.equal(stopping.cancelRequested, true)
  assert.deepEqual(stopping.logs, [])
  db.finish(id, 'unconfirmed', '已取消')
  const final = db.run(id)
  assert.equal(final.status, 'cancelled')
  assert.equal(final.logs[0].message, message)
})

test('手动操作与签到共用浏览器队列和任务资料，不吞掉操作期间到点的调度', (t) => {
  let now = at('07:59:57')
  t.mock.method(Date, 'now', () => now)
  const { db, payload, template } = setup(t)
  db.acquire('worker')
  const schedule = { points: [fixed('08:00')] }
  const task = db.saveTask({ ...payload, screenshot: true, schedule })
  const other = db.saveTask({ ...payload, enabled: false })
  db.saveTemplate({ ...template, script: '// @checkin profile-by pin\n' + template.script }, task.templateId)
  const login = db.login(task.id)
  assert.equal(login.run.trigger, 'login')
  assert.equal(login.run.loginReady, false)
  assert.equal(db.loginAuthorized(login.run.id, login.token), false)
  assert.throws(() => db.manual(task.id), /排队/)
  assert.throws(() => db.login(task.id), /排队/)
  db.manual(other.id)
  const run = db.claim('worker')!
  assert.equal(run.id, login.run.id)
  assert.equal(db.claim('worker'), undefined)
  assert.throws(() => db.saveTask(payload, task.id), /执行/)
  assert.throws(() => db.deleteTask(task.id), /执行/)
  const input = db.input(run)
  assert.equal(input.template.url, template.url)
  assert.equal(input.template.script, '')
  assert.equal(input.screenshotPath, undefined)
  assert.deepEqual(input.variables, {})
  assert.throws(() => db.operationVariables(run.id), /调试会话已结束/)
  db.setLoginReady(run.id)
  assert.deepEqual(db.operationVariables(run.id), payload.variables)
  now = at('08:00:01')
  db.scheduleDue()
  assert.equal(db.task(task.id).nextAt, at('08:00'))
  db.finishLogin(run.id, login.token)
  assert.throws(() => db.operationVariables(run.id), /调试会话已结束/)
  assert.equal(db.claim('worker'), undefined)
  db.finish(run.id, 'success', '已保存')
  db.scheduleDue()
  const second = db.claim('worker')!
  assert.equal(second.taskId, other.id)
  assert.equal(second.trigger, 'manual')
  db.finish(second.id, 'success', '完成')
  const scheduled = db.claim('worker')!
  assert.equal(scheduled.trigger, 'schedule')
  assert.equal(scheduled.taskId, task.id)
  assert.equal(db.input(scheduled).profileDir, input.profileDir)
  assert.equal(db.task(task.id).nextAt, at('08:00', 16))
  assert.equal(db.loginAuthorized(scheduled.id, login.token), false)
})

test('手动操作 API 仅在创建时返回授权，保存需同源且匹配就绪的操作窗口', async (t) => {
  const { db, payload } = setup(t)
  const origin = process.env.CHECKIN_ORIGIN || 'http://127.0.0.1:8924'
  const task = db.saveTask({ ...payload, screenshot: true, enabled: false })
  const worker = new Store(db.dir)
  t.after(() => worker.db.close())
  worker.acquire('worker')
  const post = (path: string, data?: unknown, from = origin) =>
    handle(
      new Request(origin + '/api/' + path, {
        method: 'POST',
        headers: { host: new URL(origin).host, origin: from, 'content-type': 'application/json' },
        body: JSON.stringify(data),
      }),
      path.split('/'),
      db,
    )
  const create = 'tasks/' + task.id + '/login'
  assert.equal((await post(create, {}, 'https://invalid.example')).status, 403)
  const res = await post(create)
  assert.equal(res.status, 202)
  assert.match(res.headers.get('cache-control')!, /no-store/)
  const { run, token } = await res.json()
  assert.match(token, /^[0-9a-f]{64}$/)
  assert.equal((await post(create)).status, 409)
  const finish = 'runs/' + run.id + '/finish-login'
  const paste = 'runs/' + run.id + '/paste'
  const sample = { token, text: 'unrecorded paste sample' }
  worker.claim('worker')
  assert.equal((await post(finish, { token })).status, 403)
  assert.equal((await post(paste, sample)).status, 403)
  worker.setLoginReady(run.id)
  assert.equal(db.run(run.id).loginReady, true)
  assert.equal(db.snapshot().runs[0].loginReady, true)
  assert.equal(db.history(task.id)[0].loginReady, true)
  const privateRow = db.db.prepare('SELECT digest FROM login_sessions WHERE runId=?').get(run.id)!
  assert.equal((privateRow.digest as Uint8Array).length, 32)
  const visible = JSON.stringify([db.snapshot(), db.history(task.id), db.run(run.id)])
  assert.ok(!visible.includes(token))
  assert.doesNotMatch(visible, /digest|token|fake-secret/)
  assert.equal(db.loginAuthorized(run.id, token), true)
  assert.equal((await post(paste, sample, 'https://invalid.example')).status, 403)
  assert.equal((await post(paste, { ...sample, token: '0'.repeat(64) })).status, 403)
  for (const text of ['', 1, null, 'a'.repeat(16385)])
    assert.equal((await post(paste, { token, text })).status, 400)
  // This fixture has no interactive viewer. Never queue the text for a later connection.
  const unavailable = await post(paste, sample)
  assert.equal(unavailable.status, 503)
  assert.ok(!(await unavailable.text()).includes(sample.text))
  assert.ok(!JSON.stringify([db.snapshot(), db.history(task.id)]).includes(sample.text))
  for (const invalid of [null, {}, 12, token.slice(1), 'f'.repeat(64)]) {
    assert.equal(db.loginAuthorized(run.id, invalid), false)
    assert.equal((await post(finish, { token: invalid })).status, 403)
  }
  assert.equal((await post(finish, { token }, 'https://invalid.example')).status, 403)
  assert.equal(worker.loginFinishing(run.id), false)
  const done = await post(finish, { token })
  assert.equal(done.status, 202)
  assert.equal((await done.json()).loginReady, false)
  assert.equal(worker.loginFinishing(run.id), true)
  assert.equal((await post(paste, sample)).status, 403)
  assert.equal(db.loginAuthorized(run.id, token), false)
  assert.equal((await post(finish, { token })).status, 403)
  writeFileSync(db.artifact(run.id), 'unexpected screenshot')
  worker.finish(run.id, 'success', '已保存')
  assert.equal(db.run(run.id).screenshot, false)
  assert.equal(worker.loginFinishing(run.id), false)
  assert.equal(db.db.prepare('SELECT * FROM login_sessions').get(), undefined)
})

test('手动操作取消、排队超时及 Worker 中断后撤销授权，旧授权不会跨运行复用', (t) => {
  const { db, payload } = setup(t)
  const task = db.saveTask(payload)
  db.acquire('worker')
  const queued = db.login(task.id)
  db.cancel(queued.run.id)
  assert.equal(db.db.prepare('SELECT * FROM login_sessions').get(), undefined)
  const stale = db.login(task.id)
  assert.equal(db.claim('worker', stale.run.createdAt + 600_000), undefined)
  assert.equal(db.run(stale.run.id).status, 'cancelled')
  assert.equal(db.db.prepare('SELECT * FROM login_sessions').get(), undefined)
  const first = db.login(task.id)
  db.claim('worker')
  db.setLoginReady(first.run.id)
  db.cancel(first.run.id)
  assert.equal(db.loginAuthorized(first.run.id, first.token), false)
  assert.equal(db.run(first.run.id).loginReady, false)
  db.finish(first.run.id, 'success', '迟到的结果')
  assert.equal(db.run(first.run.id).status, 'cancelled')
  const next = db.login(task.id)
  db.claim('worker')
  db.setLoginReady(next.run.id)
  assert.equal(db.loginAuthorized(next.run.id, first.token), false)
  assert.equal(db.loginAuthorized(next.run.id, next.token), true)
  db.release('worker')
  assert.equal(db.loginAuthorized(next.run.id, next.token), false)
  db.acquire('replacement')
  assert.equal(db.run(next.run.id).status, 'unconfirmed')
  assert.equal(db.loginAuthorized(next.run.id, next.token), false)
  assert.equal(db.db.prepare('SELECT * FROM login_sessions').get(), undefined)
})

test('任务独立配置每日多组时间，只推进实际触发的那一组', (t) => {
  let now = at('06:00')
  t.mock.method(Date, 'now', () => now)
  const { db, payload } = setup(t)
  db.acquire('w')
  const first = db.saveTask({ ...payload, schedule: { points: [fixed('18:00'), fixed('08:00')] } })
  const other = db.saveTask({ ...payload, schedule: { points: [fixed('09:30')] } })
  assert.equal(first.nextAt, at('08:00'))
  assert.deepEqual(
    first.schedule.points.map((p) => p.time),
    ['08:00', '18:00'],
  )
  const trigger = (time: string, taskId: number) => {
    now = at(time)
    db.scheduleDue()
    assert.equal(db.claim('w')?.taskId, taskId)
    db.finish(db.history(taskId)[0].id, 'success', '完成')
    db.scheduleDue()
    assert.equal(db.claim('w'), undefined)
  }
  trigger('08:00', first.id)
  assert.equal(db.task(first.id).nextAt, at('18:00'))
  trigger('09:30', other.id)
  assert.equal(db.task(other.id).nextAt, at('09:30', 16))
  trigger('18:00', first.id)
  assert.equal(db.task(first.id).nextAt, at('08:00', 16))
  assert.equal(db.history(first.id).length, 2)
})

test('各组抽样结果跨重启、改名、暂停恢复保持一致，改一组不影响另一组', (t) => {
  let now = at('06:00')
  t.mock.method(Date, 'now', () => now)
  const { db, payload } = setup(t)
  const morning = blankSchedule().points[0]
  const evening = { ...morning, time: '19:20', sigma: 7, tau: 12, before: 30, after: 40 }
  const data = { ...payload, schedule: { points: [morning, evening] } }
  const task = db.saveTask(data)
  const plan = planFor(db, task.id)
  assert.ok(plan['08:00'] >= at('07:00') && plan['08:00'] <= at('10:00'))
  assert.ok(plan['19:20'] >= at('18:50') && plan['19:20'] <= at('20:00'))
  const reopened = new Store(db.dir)
  t.after(() => reopened.db.close())
  assert.deepEqual(planFor(reopened, task.id), plan)
  reopened.saveTask({ ...data, name: '修改名称' }, task.id)
  assert.deepEqual(planFor(db, task.id), plan)
  db.saveTask({ ...data, enabled: false }, task.id)
  assert.equal(db.task(task.id).nextAt, null)
  db.saveTask(data, task.id)
  assert.deepEqual(planFor(db, task.id), plan)
  db.saveTask({ ...data, schedule: { points: [morning, fixed('19:20')] } }, task.id)
  assert.deepEqual(planFor(db, task.id), { '08:00': plan['08:00'], '19:20': at('19:20') })
  now = plan['08:00']
  db.scheduleDue()
  assert.equal(db.task(task.id).nextAt, at('19:20'))
  assert.ok(planFor(db, task.id)['08:00'] >= at('07:00', 16))
})

test('同一任务两组抽中同一秒，第二组等第一组结束后执行', (t) => {
  let now = at('06:00')
  t.mock.method(Date, 'now', () => now)
  const { db, payload } = setup(t)
  const a = db.saveTask({
    ...payload,
    schedule: { points: [{ ...fixed('08:00'), tau: 3, after: 5 }, fixed('08:01')] },
  })
  now = at('08:01')
  db.db
    .prepare('UPDATE tasks SET plan=?,nextAt=? WHERE id=?')
    .run(JSON.stringify({ '08:00': now, '08:01': now }), now, a.id)
  db.acquire('w')
  db.scheduleDue()
  db.scheduleDue()
  assert.equal(db.history(a.id).length, 1)
  const one = db.claim('w')!
  db.scheduleDue()
  assert.equal(db.task(a.id).nextAt, now)
  assert.equal(db.claim('w'), undefined)
  now += 5000
  db.finish(one.id, 'success', '已完成')
  db.scheduleDue()
  const two = db.claim('w')!
  assert.equal(two.taskId, a.id)
  assert.notEqual(two.id, one.id)
  assert.equal(db.history(a.id).length, 2)
  assert.ok(db.task(a.id).nextAt! >= at('08:00', 16))
})

test('重启后跳过跨日排队和过期计划，恢复运行中断状态', (t) => {
  let now = at('06:00')
  t.mock.method(Date, 'now', () => now)
  const { db, payload } = setup(t)
  const a = db.saveTask({ ...payload, schedule: { points: [fixed('08:00'), fixed('19:00')] } })
  const b = db.saveTask({ ...payload, enabled: false })
  db.acquire('worker')
  db.manual(b.id)
  db.claim('worker')
  now = at('08:00')
  db.scheduleDue()
  db.release('worker')
  now = at('10:00', 17)
  db.acquire('restarted')
  db.scheduleDue()
  assert.equal(db.history(b.id)[0].status, 'unconfirmed')
  assert.equal(db.claim('restarted'), undefined)
  assert.equal(db.history(a.id)[0].status, 'cancelled')
  assert.equal(db.task(a.id).nextAt, at('19:00', 17))
})

test('提前触发后暂停、修改其他组或调整本组参数，不会在当天再次触发', (t) => {
  let now = at('06:00')
  t.mock.method(Date, 'now', () => now)
  const { db, payload } = setup(t)
  const morning = blankSchedule().points[0]
  const data = { ...payload, schedule: { points: [morning, fixed('18:00')] } }
  const a = db.saveTask(data)
  now = at('07:55')
  db.db
    .prepare('UPDATE tasks SET plan=?,nextAt=? WHERE id=?')
    .run(JSON.stringify({ '08:00': now, '18:00': at('18:00') }), now, a.id)
  db.acquire('worker')
  db.scheduleDue()
  const run = db.claim('worker')!
  db.finish(run.id, 'success', '已完成')
  const nextMorning = planFor(db, a.id)['08:00']
  now = at('07:56')
  db.saveTask({ ...data, enabled: false }, a.id)
  const changed = { ...data, schedule: { points: [morning, fixed('19:00')] } }
  db.saveTask({ ...changed, enabled: false }, a.id)
  db.saveTask(changed, a.id)
  assert.equal(planFor(db, a.id)['08:00'], nextMorning)
  db.saveTask({ ...data, schedule: { points: [fixed('08:00'), fixed('19:00')] } }, a.id)
  assert.deepEqual(planFor(db, a.id), { '08:00': at('08:00', 16), '19:00': at('19:00') })
})

test('较晚提交的手动任务不会吞掉已到期的两组定时任务', (t) => {
  let now = at('07:00')
  t.mock.method(Date, 'now', () => now)
  const { db, payload } = setup(t)
  const task = db.saveTask({ ...payload, schedule: { points: [fixed('08:00'), fixed('09:00')] } })
  now = at('09:59')
  db.manual(task.id)
  db.acquire('worker')
  for (const trigger of ['manual', 'schedule', 'schedule']) {
    db.scheduleDue()
    const run = db.claim('worker')!
    assert.equal(run.trigger, trigger)
    db.finish(run.id, 'success', '已完成')
    now += 1000
  }
  assert.equal(db.task(task.id).nextAt, at('08:00', 16))
})

test('从旧库迁移每日定时，保留原始配置并暂停无法等价转换的规则', (t) => {
  t.mock.method(Date, 'now', () => at('06:00'))
  const { db, payload } = setup(t)
  const a = db.saveTask(payload)
  const b = db.saveTask(payload)
  const c = db.saveTask(payload)
  const unscheduled = db.saveTask(payload)
  const time = '09:15'
  const daily = { mode: 'daily', time, end: '11:00', cron: '15 9 * * *' }
  db.manual(b.id)
  db.db
    .prepare(`INSERT INTO runs(taskId,status,"trigger",createdAt) VALUES(?,'queued','schedule',?)`)
    .run(c.id, Date.now())
  db.db.exec(v1)
  const change = db.db.prepare('UPDATE tasks SET schedule=?,nextAt=? WHERE id=?')
  change.run(JSON.stringify(daily), Date.parse('2026-12-16T09:15+08:00'), a.id)
  change.run(JSON.stringify(daily), null, unscheduled.id)
  change.run(JSON.stringify({ ...daily, mode: 'manual' }), null, b.id)
  change.run(JSON.stringify({ ...daily, mode: 'cron' }), at('09:15', 16), c.id)
  const upgraded = new Store(db.dir)
  t.after(() => upgraded.db.close())
  assert.deepEqual(upgraded.task(a.id).schedule.points, [fixed(time)])
  assert.equal(upgraded.task(a.id).nextAt, at('09:15', 16))
  assert.deepEqual(planFor(upgraded, a.id), { [time]: at('09:15', 16) })
  assert.equal(upgraded.task(unscheduled.id).nextAt, at('09:15'))
  assert.equal(upgraded.task(b.id).enabled, false)
  assert.equal(upgraded.task(c.id).nextAt, null)
  assert.equal(upgraded.task(c.id).enabled, false)
  assert.equal(
    upgraded.db.prepare('SELECT previousSchedule FROM tasks WHERE id=?').get(c.id)?.previousSchedule,
    JSON.stringify({ ...daily, mode: 'cron' }),
  )
  assert.equal(upgraded.history(c.id)[0].status, 'cancelled')
  const retained = upgraded.history(b.id)[0]
  assert.equal(retained.status, 'queued')
  assert.equal(upgraded.input(retained).variables.pin, payload.variables.pin)
})

test('手动执行覆盖的触发点不会补签，暂停保留手动执行', (t) => {
  const { db, payload } = setup(t)
  const manual = db.saveTask(payload)
  const run = db.manual(manual.id)
  db.acquire('w')
  db.claim('w')
  db.db.prepare('UPDATE tasks SET nextAt=?').run(Date.now())
  db.finish(run.id, 'success', 'ok')
  db.scheduleDue()
  assert.equal(db.history(manual.id).length, 1)
  const paused = db.saveTask({ ...payload, enabled: false }, manual.id)
  assert.equal(paused.nextAt, null)
  assert.equal(db.manual(manual.id).status, 'queued')
})

test('从 v2 升级保留旧凭据和调度，新增空变量可分次填写', (t) => {
  t.mock.method(Date, 'now', () => at('06:00'))
  const { db, payload } = setup(t)
  const saved = db.saveTask({ ...payload, schedule: { points: [fixed('08:00')] } })
  const original = Date.parse('2026-12-15T08:00+08:00')
  db.db.prepare('UPDATE tasks SET nextAt=?,plan=?').run(original, JSON.stringify({ '08:00': original }))
  db.db.exec(v2)
  const upgraded = new Store(db.dir)
  t.after(() => upgraded.db.close())
  assert.deepEqual(upgraded.task(saved.id), saved)
  const updated = upgraded.saveTask(
    { ...payload, schedule: saved.schedule, variables: { pin: '', cookie: '' } },
    saved.id,
  )
  assert.deepEqual(updated.emptyVariableNames, ['cookie'])
  assert.equal(updated.nextAt, saved.nextAt)
  assert.deepEqual(upgraded.input(upgraded.manual(saved.id)).variables, { ...payload.variables, cookie: '' })

  const draft = { ...payload, enabled: false, variables: { username: '', password: '' } }
  const task = upgraded.saveTask(draft)
  assert.deepEqual(task.variableNames, ['username', 'password'])
  assert.deepEqual(task.emptyVariableNames, task.variableNames)
  assert.equal(task.nextAt, null)
  const partial = upgraded.saveTask({ ...draft, variables: { username: 'demo-user', password: '' } }, task.id)
  assert.deepEqual(partial.emptyVariableNames, ['password'])
  assert.deepEqual(upgraded.saveTask(draft, task.id).emptyVariableNames, ['password'])
  const filled = upgraded.saveTask({ ...draft, variables: { username: '', password: 'demo-pass' } }, task.id)
  assert.deepEqual(filled.emptyVariableNames, [])
  assert.doesNotMatch(JSON.stringify(upgraded.snapshot()), /demo-user|demo-pass/)
  assert.deepEqual(upgraded.input(upgraded.manual(task.id)).variables, {
    username: 'demo-user',
    password: 'demo-pass',
  })
})

test('变量加密存储，空值保留旧值，删除清理截图，模板不能误删', (t) => {
  const { db, payload } = setup(t)
  const a = db.saveTask(payload)
  const secret = payload.variables.pin
  assert.ok(!JSON.stringify(db.snapshot()).includes(secret))
  assert.ok(!JSON.stringify(db.db.prepare('SELECT * FROM tasks').get()).includes(secret))
  assert.throws(() => db.deleteTemplate(a.templateId), /关联任务/)
  db.saveTask({ ...payload, variables: { pin: '' } }, a.id)
  const item = db.manual(a.id)
  assert.equal(db.input(item).variables.pin, secret)
  db.acquire('one')
  db.claim('one')
  writeFileSync(db.artifact(item.id), 'fake png')
  db.finish(item.id, 'failed', 'failed')
  assert.equal(db.run(item.id).screenshot, true)
  db.clean(Date.now() + 31 * 86400000)
  assert.equal(db.history(a.id).length, 0)
  assert.equal(existsSync(db.artifact(item.id)), false)
  db.deleteTask(a.id)
  db.deleteTemplate(a.templateId)
  assert.equal(db.snapshot().templates.length, 0)
})

test('已有任务时拒绝丢失和不匹配的密钥，恢复密钥后可再次读取', (t) => {
  const { db, payload } = setup(t)
  const task = db.saveTask(payload)
  const path = join(db.dir, 'master.key')
  rmSync(path)
  assert.throws(() => new Store(db.dir), /缺少 master.key/)
  assert.equal(existsSync(path), false)
  writeFileSync(path, Buffer.alloc(32))
  assert.throws(() => new Store(db.dir), /无法解密/)
  writeFileSync(path, db.key)
  const restored = new Store(db.dir)
  t.after(() => restored.db.close())
  assert.equal(restored.input(restored.manual(task.id)).variables.pin, payload.variables.pin)
})

test('校验 JS 语法、时间及任务变量，禁止无效 URL', (t) => {
  const { template, payload } = setup(t)
  assert.throws(() => validateTemplate({ ...template, url: 'file:///index.html' }), /HTTP/)
  assert.throws(() => validateTemplate({ ...template, script: 'await (' }), /语法/)
  assert.throws(() => validateTask({ ...payload, variables: { 'a.b': 'x' } }), /标识符/)
  const schedule = (points: unknown[]) => validateTask({ ...payload, schedule: { points } })
  assert.throws(() => schedule([]), /至少/)
  assert.throws(() => schedule([fixed('08:00'), fixed('08:00')]), /重复/)
  assert.throws(() => schedule([fixed('24:00')]), /HH:mm/)
  for (const field of ['sigma', 'tau', 'before', 'after']) {
    for (const value of [-1, 0.1, 1440, NaN, Infinity, '5', null]) {
      assert.throws(() => schedule([{ ...fixed('08:00'), [field]: value }]), /整数分钟/)
    }
  }
  assert.throws(() => validateTask({ ...payload, schedule: { mode: 'daily', time: '08:00' } }), /至少/)
})

test('API 只接受同源写入，响应不返回任务变量，SSE 可以正常断开', async (t) => {
  const { db, payload } = setup(t)
  const origin = process.env.CHECKIN_ORIGIN || 'http://127.0.0.1:8924'
  const host = new URL(origin).host
  const create = (from: string) =>
    handle(
      new Request(origin + '/api/tasks', {
        method: 'POST',
        headers: { host, origin: from, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }),
      ['tasks'],
      db,
    )
  assert.equal((await create('https://different.invalid')).status, 403)
  const res = await create(origin)
  assert.equal(res.status, 201)
  assert.deepEqual((await res.json()).variableNames, ['pin'])
  const changes = await handle(new Request(origin + '/api/events', { headers: { host } }), ['events'], db)
  const reader = changes.body!.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value), /refresh/)
  await reader.cancel()
})

test('旧页面无法覆盖或删除其他页面更新过的任务和模板', async (t) => {
  const { db, payload, template } = setup(t)
  const origin = process.env.CHECKIN_ORIGIN || 'http://127.0.0.1:8924'
  const task = db.saveTask(payload)
  const tpl = db.template(task.templateId)
  for (const [area, initial, data] of [
    ['tasks', task, { ...payload, variables: { pin: '', extra: 'fixture' } }],
    ['templates', tpl, { ...template, name: '已更新' }],
  ] as const) {
    const path = [area, String(initial.id)]
    const change = (method: string, at: number, body?: unknown) =>
      handle(
        new Request(origin + '/api/' + path.join('/'), {
          method,
          headers: {
            host: new URL(origin).host,
            origin,
            'content-type': 'application/json',
            'if-match': '"' + at + '"',
          },
          body: JSON.stringify(body),
        }),
        path,
        db,
      )
    const saved = await change('PUT', initial.updatedAt, data)
    assert.equal(saved.status, 200)
    assert.ok((await saved.json()).updatedAt > initial.updatedAt)
    assert.equal((await change('PUT', initial.updatedAt, area === 'tasks' ? payload : template)).status, 412)
    assert.equal((await change('DELETE', initial.updatedAt)).status, 412)
  }
  assert.deepEqual(db.task(task.id).variableNames, ['pin', 'extra'])
  assert.equal(db.template(tpl.id).name, '已更新')
  db.deleteTask(task.id, db.task(task.id).updatedAt)
  db.deleteTemplate(tpl.id, db.template(tpl.id).updatedAt)
})

test('清除任务的全部账号资料，保留其他任务、变量、调度、待重试记录和截图', async (t) => {
  let now = at('07:00')
  t.mock.method(Date, 'now', () => now)
  const { db, payload, template } = setup(t)
  const script = '// @checkin profile-by pin\n' + template.script
  db.saveTemplate({ ...template, script }, payload.templateId)
  const task = db.saveTask({ ...payload, schedule: { points: [fixed('08:00')] }, screenshot: true })
  const other = db.saveTask({ ...payload, enabled: false })
  const root = db.profile(task.id)
  mkdirSync(join(root, 'old-account'), { recursive: true })
  mkdirSync(db.profile(other.id))
  const neighbor = join(db.profile(other.id), 'Cookies')
  writeFileSync(neighbor, 'fixture')

  now = at('08:00')
  db.acquire('worker')
  db.scheduleDue()
  const run = db.claim('worker')!
  const input = db.input(run)
  mkdirSync(input.profileDir)
  writeFileSync(join(input.profileDir, 'Cookies'), 'fixture')
  writeFileSync(db.artifact(run.id), 'fake png')
  db.finish(run.id, 'failed', '等待超时')
  const before = db.task(task.id)
  const history = db.history(task.id)
  assert.ok(before.retry)

  await db.clearProfile(task.id, task.updatedAt)
  assert.equal(existsSync(root), false)
  assert.ok(existsSync(neighbor))
  assert.ok(existsSync(db.artifact(run.id)))
  assert.deepEqual(db.task(task.id), before)
  assert.deepEqual(db.history(task.id), history)
  assert.deepEqual(db.input(run), input)
})

test('旧资料异步删除时，新运行可以立即使用同名目录且不会被误删', async (t) => {
  const { db, payload } = setup(t)
  const task = db.saveTask(payload)
  const root = db.profile(task.id)
  const file = join(root, 'Cookies')
  mkdirSync(root)
  writeFileSync(file, 'old')

  const clearing = db.clearProfile(task.id, task.updatedAt)
  const run = db.manual(task.id)
  mkdirSync(db.input(run).profileDir)
  writeFileSync(file, 'new')
  await clearing

  assert.equal(readFileSync(file, 'utf8'), 'new')
  assert.deepEqual(readdirSync(join(db.dir, 'profiles')), [String(task.id)])
})

test('清除和删除任务都会清理上次中断的旧资料，不碰其他目录', async (t) => {
  const { db, payload } = setup(t)
  const task = db.saveTask(payload)
  const path = db.profile(task.id)
  const suffix = '.deleting-' + 'a'.repeat(24)
  const other = db.profile(task.id + 10) + suffix
  mkdirSync(other)
  mkdirSync(path + '.deleting-backup')
  for (const action of ['clear', 'delete']) {
    mkdirSync(path + suffix)
    if (action === 'clear') await db.clearProfile(task.id, task.updatedAt)
    else db.deleteTask(task.id, task.updatedAt)
    assert.equal(existsSync(path + suffix), false)
    assert.ok(existsSync(path + '.deleting-backup'))
    assert.ok(existsSync(other))
  }
})

test('清除浏览器存储要求同源和当前版本，排队、运行或手动操作期间拒绝清除', async (t) => {
  const { db, payload } = setup(t)
  const task = db.saveTask(payload)
  const origin = process.env.CHECKIN_ORIGIN || 'http://127.0.0.1:8924'
  const path = ['tasks', String(task.id), 'profile']
  const clear = async (version: number | null = task.updatedAt, from = origin) => {
    const headers = new Headers({ host: new URL(origin).host, origin: from })
    if (version != null) headers.set('if-match', '"' + version + '"')
    const req = new Request(origin + '/api/' + path.join('/'), { method: 'DELETE', headers })
    return (await handle(req, path, db)).status
  }
  mkdirSync(db.profile(task.id))
  const file = join(db.profile(task.id), 'Cookies')
  writeFileSync(file, 'fixture')
  assert.equal(await clear(task.updatedAt, 'https://different.invalid'), 403)
  assert.equal(await clear(null), 428)
  assert.equal(await clear(task.updatedAt - 1), 412)
  db.acquire('worker')
  for (const login of [false, true]) {
    const run = login ? db.login(task.id).run : db.manual(task.id)
    assert.equal(await clear(), 409)
    db.claim('worker')
    assert.equal(await clear(), 409)
    db.finish(run.id, 'success', '已结束')
  }
  assert.ok(existsSync(file))
  assert.equal(await clear(), 204)
  assert.equal(existsSync(file), false)
  assert.equal(await clear(), 204)
})

test('绑定变量区分账号，改调度、留空保留旧值或编辑非绑定字段不会切换资料', (t) => {
  const { db, payload, template } = setup(t)
  const task = db.saveTask(payload)
  function dir(id: number) {
    const run = db.manual(id)
    const path = db.input(run).profileDir
    db.cancel(run.id)
    return path
  }
  assert.equal(dir(task.id), db.profile(task.id))
  const script = '// @checkin fetch-first\n// @checkin profile-by pin\n' + template.script
  db.saveTemplate({ ...template, script }, task.templateId)
  const original = dir(task.id)
  assert.notEqual(original, db.profile(task.id))
  assert.doesNotMatch(original, /fake-secret/)
  assert.notEqual(dir(db.saveTask(payload).id), original)
  db.saveTask({ ...payload, enabled: false, variables: { pin: '', note: 'changed' } }, task.id)
  assert.equal(dir(task.id), original)
  db.saveTask({ ...payload, variables: { pin: 'replacement' } }, task.id)
  assert.notEqual(dir(task.id), original)
  db.saveTask(payload, task.id)
  assert.equal(dir(task.id), original)
  db.saveTemplate({ ...template, script, url: 'https://other.example.org' }, task.templateId)
  assert.notEqual(dir(task.id), original)
})
