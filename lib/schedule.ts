import { sampleSecond } from './distribution'
import { blankSchedule, type Schedule, type SchedulePoint } from './types'
import { logClock } from './timezone'

// Count calendar dates from 1970-01-01. Elapsed time between consecutive
// local midnights can be shorter or longer than 24 hours.
export function localDate(ts: number) {
  const date = new Date(ts)
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000
}

function wallTime(day: number, second: number) {
  // Date uses the first occurrence in a fold and advances by the gap when
  // the local time does not exist. Apply the offset at the chosen time.
  return new Date(1970, 0, day + 1, 0, 0, second).getTime()
}
export const midnight = (day: number) => wallTime(day, 0)

// Delays are elapsed minutes, even across a daylight-saving transition.
// A regular occurrence at or before the retry takes precedence.
export function nextRetryAt(createdAt: number, endedAt: number, attempt: number, nextAt: number | null) {
  const at = endedAt + Math.min(60, 2 ** attempt) * 60_000
  if (nextAt == null || nextAt <= at || localDate(at) !== localDate(createdAt)) return null
  return at
}

export function retryNotice(attempt: number, at: number) {
  return `已安排第 ${attempt} 次自动重试 · ${logClock.format(at)}`
}

// One absolute timestamp per daily group. Triggers can occur in a different
// order than their base times, so never use a single "last base time" cursor.
export type Plan = Record<string, number>
export const earliest = (plan: Plan) => Math.min(...Object.values(plan))

function draw(point: SchedulePoint, day: number) {
  return wallTime(day, sampleSecond(point))
}

function upcoming(point: SchedulePoint, now: number) {
  const today = localDate(now)
  const pick = draw(point, today)
  return pick > now ? pick : draw(point, today + 1)
}

export function planSchedule(
  schedule: Schedule,
  now: number,
  previous?: { schedule: Schedule; enabled: boolean; plan: Plan },
): Plan {
  const prior = new Map(previous?.schedule.points.map((p) => [p.time, p]))
  const plan: Plan = {}
  for (const point of schedule.points) {
    const saved = previous?.plan[point.time]
    const old = prior.get(point.time)
    if (
      saved != null &&
      old &&
      old.sigma === point.sigma &&
      old.tau === point.tau &&
      old.before === point.before &&
      old.after === point.after
    ) {
      if (previous?.enabled || saved > now) {
        plan[point.time] = saved
        continue
      }
      // An occurrence missed while paused stays missed, even inside its window.
      if (localDate(saved) === localDate(now)) {
        plan[point.time] = draw(point, localDate(now) + 1)
        continue
      }
    }
    // A consumed group already points at tomorrow. Changing its parameters
    // must not create a second occurrence today.
    plan[point.time] =
      saved != null && localDate(saved) > localDate(now)
        ? draw(point, localDate(saved))
        : upcoming(point, now)
  }
  return plan
}

// Consume just one due group. Even if two groups pick the exact same second,
// the other group keeps its pending occurrence until the task is idle.
export function advancePlan(schedule: Schedule, plan: Plan, now: number): Plan {
  const today = localDate(now)
  const first = earliest(plan)
  for (const point of schedule.points) {
    if (localDate(plan[point.time]) < today) {
      plan[point.time] = upcoming(point, now)
    } else if (plan[point.time] === first) {
      plan[point.time] = draw(point, today + 1)
      break
    }
  }
  return plan
}

type LegacySchedule = { mode: string; time: string; end: string; cron: string }
export function migrateSchedule(
  old: LegacySchedule,
  enabled: boolean,
  nextAt: number | null,
  now: number,
  convert?: (at: number) => number,
) {
  // Only transfer rules with an exact daily equivalent. Preserve the original
  // JSON in SQLite so non-daily rules can be inspected before re-enabling.
  const daily = old.mode === 'daily'
  const schedule = daily
    ? { points: [{ time: old.time, sigma: 0, tau: 0, before: 0, after: 0 }] }
    : blankSchedule()
  const active = daily && enabled
  const saved: Plan = {}
  if (nextAt != null) saved[old.time] = convert ? convert(nextAt) : nextAt
  const plan = active ? planSchedule(schedule, now, { schedule, enabled: !convert, plan: saved }) : {}
  return { schedule, enabled: active, plan }
}
