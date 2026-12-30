import assert from 'node:assert/strict'
import test from 'node:test'
import { historyDays, timelineDays } from '../lib/history'
import type { Run } from '../lib/types'

const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York' }).format

test('总日志逐任务取当日最终状态，按时间顺序展示每次尝试并独立保留未读失败', () => {
  const run = (taskId: number, status: Run['status'], id: number) =>
    ({ taskId, status, id, createdAt: Date.parse('2026-12-31T23:10Z') + id * 1000 }) as Run
  const records = [run(2, 'success', 3), run(1, 'failed', 2), run(1, 'queued', 1)]
  const days = () => timelineDays(records, day, '2027-01-01')
  const yesterday = () => days().at(-2)!
  assert.equal(yesterday().tone, 'failed')
  assert.equal(days().at(-1)!.tone, undefined)
  assert.deepEqual(days().at(-1)!.records, [])
  records.unshift(run(1, 'already', 4))
  assert.equal(yesterday().tone, 'success')
  assert.equal(yesterday().unread, 1)
  records.unshift(run(3, 'cancelled', 5))
  assert.equal(yesterday().tone, 'cancelled')
  records.unshift(run(4, 'running', 6))
  assert.equal(yesterday().tone, 'active')
  records.unshift(run(2, 'manual_required', 7))
  assert.equal(yesterday().tone, 'attention')
  assert.deepEqual(
    yesterday().records.map((r) => r.id),
    [1, 2, 3, 4, 5, 6, 7],
  )
})

test('日历在夏令时和跨年时仍按服务端日期对齐，周一为第一列', () => {
  for (const [start, end] of [
    ['2026-02-08', '2026-03-09'],
    ['2026-10-04', '2026-11-02'],
    ['2026-12-06', '2027-01-04'],
  ]) {
    const days = historyDays([], day, end)
    assert.equal(days.length, 30)
    assert.equal(days[0].key, start)
    assert.equal(days[0].column, 7)
    assert.equal(days.at(-1)!.key, end)
    assert.equal(days.at(-1)!.column, 1)
    assert.equal(new Set(days.map((d) => d.key)).size, 30)
  }
})

test('保留窗口起始日的部分记录，重试成功和查看失败各自更新底色及红点', () => {
  const run = (status: Run['status'], at: string, reviewedAt: number | null = null) =>
    ({ status, createdAt: Date.parse(at), reviewedAt }) as Run
  const days = historyDays(
    [
      run('unconfirmed', '2026-11-02T05:01Z'),
      // Both local 01:30 occurrences belong to the same day.
      run('already', '2026-11-01T06:30Z'),
      run('failed', '2026-11-01T05:30Z'),
      run('failed', '2026-11-01T04:00Z', 1),
      run('failed', '2026-10-04T03:59Z'),
    ],
    day,
    '2026-11-02',
  )
  assert.deepEqual(
    days.filter((d) => d.records.length).map((d) => [d.key, d.tone, d.unread]),
    [
      ['2026-10-03', 'failed', 1],
      ['2026-11-01', 'success', 1],
      ['2026-11-02', 'attention', 0],
    ],
  )
})
