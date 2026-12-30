import type { Run } from './types'

export function isUnread(run: Run) {
  return run.status === 'failed' && run.reviewedAt == null
}

const priority = ['failed', 'attention', 'active', 'cancelled', 'success'] as const
type Tone = (typeof priority)[number]

export function dayTone(run: Run): Tone {
  switch (run.status) {
    case 'already':
    case 'success':
      return 'success'
    case 'queued':
    case 'running':
      return 'active'
    case 'failed':
    case 'cancelled':
      return run.status
    default:
      return 'attention'
  }
}

// Calendar arithmetic uses ISO date keys in the server zone. One calendar
// day need not correspond to 24 elapsed hours in that zone.
export function historyDays(runs: Run[], dayOf: (at: number) => string, today: string) {
  const groups = new Map<string, Run[]>()
  let start = Date.parse(today) - 29 * 86_400_000
  let end = Date.parse(today)
  for (const run of runs) {
    const key = dayOf(run.createdAt)
    const group = groups.get(key)
    if (group) group.push(run)
    else {
      groups.set(key, [run])
      // A partial day can still have records inside the rolling retention window.
      start = Math.min(start, Date.parse(key))
      end = Math.max(end, Date.parse(key))
    }
  }
  const days = []
  for (let at = start; at <= end; at += 86_400_000) {
    const date = new Date(at)
    const key = date.toISOString().slice(0, 10)
    const records = groups.get(key) ?? []
    days.push({
      key,
      column: ((date.getUTCDay() + 6) % 7) + 1,
      records,
      unread: records.filter(isUnread).length,
      tone: records.length ? dayTone(records[0]) : undefined,
    })
  }
  return days
}

export type HistoryDay = ReturnType<typeof historyDays>[number]

// The API supplies newest-first records. Only the last result of each task
// counts towards the date's color. Unread failures span all attempts.
export function timelineDays(runs: Run[], dayOf: (at: number) => string, today: string) {
  return historyDays(runs, dayOf, today).map((day) => {
    const seen = new Set<number>()
    const tones = new Set<Tone>()
    for (const run of day.records) {
      if (seen.has(run.taskId)) continue
      seen.add(run.taskId)
      tones.add(dayTone(run))
    }
    return {
      ...day,
      records: day.records.reverse(),
      tone: priority.find((tone) => tones.has(tone)),
    }
  })
}
