import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { blankSchedule } from '../lib/types'

// Each test file runs in its own Node process. Set TZ before loading server code.
process.env.TZ = 'America/New_York'
const { Store } = await import('../lib/store')
const { advancePlan, localDate, midnight, planSchedule } = await import('../lib/schedule')
const { logClock, timeZone } = await import('../lib/timezone')
const fixed = (time: string) => ({ time, sigma: 0, tau: 0, before: 0, after: 0 })

test('不设 TZ 时沿用旧时区，无效 TZ 不会静默变成 UTC', () => {
  function probe(TZ: string) {
    const child = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        "import { timeZone } from './lib/timezone.ts'; console.log(timeZone, new Date(2026, 0, 1).getTimezoneOffset())",
      ],
      { env: { ...process.env, TZ }, encoding: 'utf8' },
    )
    if (child.error) throw child.error
    return child
  }
  assert.equal(probe('').stdout.trim(), 'Asia/Shanghai -480')
  assert.equal(probe('UTC').stdout.trim(), 'UTC 0')
  assert.equal(probe('asia/shanghai').stdout.trim(), 'Asia/Shanghai -480')
  assert.match(probe('Asia/Kathmandu').stdout.trim(), /^Asia\/Kath?mandu -345$/)
  assert.match(probe('Invalid/Zone').stderr, /TZ 无效/)
})

test('夏令时切换按当地日期推进，跳过的时刻顺延，重复的时刻只触发一次', () => {
  assert.equal(timeZone, 'America/New_York')
  for (const [day, hours, morning] of [
    ['2026-03-08', 23, '12:00'],
    ['2026-11-01', 25, '13:00'],
  ] as const) {
    const start = Date.parse(day + 'T00:00')
    const date = localDate(start)
    assert.equal(midnight(date), start)
    assert.equal(localDate(start - 1), date - 1)
    assert.equal(midnight(date + 1) - start, hours * 3600000)
    const next = planSchedule({ points: [fixed('08:00')] }, start)['08:00']
    assert.equal(next, Date.parse(day + 'T' + morning + 'Z'))
    assert.equal(logClock.format(next), day + ' 08:00:00')
  }
  const gap = planSchedule({ points: [fixed('02:30')] }, Date.parse('2026-03-08T05:00Z'))
  assert.equal(gap['02:30'], Date.parse('2026-03-08T07:30Z'))
  const fall = { points: [fixed('01:30')] }
  const fold = planSchedule(fall, Date.parse('2026-11-01T04:00Z'))
  assert.equal(fold['01:30'], Date.parse('2026-11-01T05:30Z'))
  assert.equal(advancePlan(fall, fold, fold['01:30'])['01:30'], Date.parse('2026-11-02T06:30Z'))
})

test('旧库更换时区后保留已抽取的日期和时分秒、暂停开关及历史时间戳', (t) => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-15T11:00Z'))
  const dir = mkdtempSync(join(tmpdir(), 'checkin-zone-'))
  let db = new Store(dir)
  t.after(() => {
    db.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const template = db.saveTemplate({ name: '示例', url: 'https://example.org', script: 'return {}' })
  const schedule = { points: [...blankSchedule().points, fixed('20:00')] }
  const task = {
    name: '测试',
    templateId: template.id,
    enabled: true,
    screenshot: false,
    variables: {},
    schedule,
  }
  const active = db.saveTask(task)
  const paused = db.saveTask({ ...task, enabled: false })
  const manual = db.manual(active.id)
  db.cancel(manual.id)
  // The old zone has already consumed today's morning slot. Keep it on the 16th.
  const old = {
    '08:00': Date.parse('2026-12-16T08:15:23+08:00'),
    '20:00': Date.parse('2026-12-15T20:00+08:00'),
  }
  db.db
    .prepare('UPDATE tasks SET plan=?, nextAt=CASE WHEN enabled THEN ? END')
    .run(JSON.stringify(old), old['20:00'])
  db.db.exec('ALTER TABLE runtime DROP COLUMN timeZone; PRAGMA user_version=3')
  db.db.close()

  const expected = { '08:00': Date.parse('2026-12-16T13:15:23Z'), '20:00': Date.parse('2026-12-16T01:00Z') }
  for (let i = 0; i < 2; i++) {
    db = new Store(dir)
    assert.equal(db.snapshot(true).timeZone, timeZone)
    assert.equal(db.task(active.id).nextAt, expected['20:00'])
    assert.equal(db.task(paused.id).nextAt, null)
    assert.equal(db.run(manual.id).createdAt, manual.createdAt)
    for (const row of db.db.prepare('SELECT plan FROM tasks').all()) {
      assert.deepEqual(JSON.parse(String(row.plan)), expected)
    }
    db.db.close()
  }
  // A future Pacific time moved into the past in New York should not be replayed.
  db = new Store(dir)
  db.db.exec("UPDATE runtime SET timeZone='America/Los_Angeles'")
  const missed = Date.parse('2026-12-15T04:00-08:00')
  db.db
    .prepare('UPDATE tasks SET schedule=?, plan=?, nextAt=? WHERE id=?')
    .run(JSON.stringify({ points: [fixed('04:00')] }), JSON.stringify({ '04:00': missed }), missed, active.id)
  db.db.close()
  db = new Store(dir)
  db.scheduleDue()
  assert.equal(db.task(active.id).nextAt, Date.parse('2026-12-16T09:00Z'))
  assert.equal(db.history(active.id).length, 1)
  db.db.exec("UPDATE runtime SET timeZone='UTC'")
  assert.throws(() => db.saveTask(task), /统一.*TZ/)
  assert.throws(() => db.snapshot(), /统一.*TZ/)
  assert.throws(() => db.acquire('worker'), /统一.*TZ/)
})
