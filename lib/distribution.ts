import type { SchedulePoint } from './types'

// Twice the one-second trapezoidal sum at the first displayed second.
// Warm up from the left tail so truncation applies to the *sum* of the two noises.
// For wide distributions use coarser intervals with the leading Euler–Maclaurin
// correction. The initial sum then takes at most 40 × 240 steps, even for 24 h.
function initialValue(left: number, sigma: number, tau: number, bell: number) {
  if (!tau || !bell) return bell
  const step = Math.ceil(Math.min(sigma, tau) / 240)
  const cutoff = Math.min(10 * sigma + left, 40 * tau)
  let sum = bell
  for (let k = step; k <= cutoff; k += step) {
    sum += 2 * Math.exp(-k / tau - 0.5 * ((left - k) / sigma) ** 2)
  }
  const slope = bell * (left / sigma ** 2 - 1 / tau)
  return step * sum + ((step ** 2 - 1) * slope) / 6
}

/** Each weight corresponds to one second of the Beijing calendar day, starting at start. */
export function distribution(point: SchedulePoint): { start: number; weights: Float64Array } {
  const [hours, minutes] = point.time.split(':').map(Number)
  const base = (hours * 60 + minutes) * 60
  const sigma = point.sigma * 60
  const tau = point.tau * 60
  const left = sigma ? Math.max(-base, -point.before * 60) : 0
  const right = Math.min(86_399 - base, point.after * 60)
  if ((!sigma && !tau) || left === right) return { start: base, weights: Float64Array.of(1) }

  // Each previous interval decays by exp(-1/tau). The new interval contributes
  // the two Gaussian endpoints, weighted by the delay. Constant factors cancel.
  const decay = tau ? Math.exp(-1 / tau) : 0
  const weights = new Float64Array(right - left + 1)
  const first = Math.max(left, -10 * sigma)
  const last = Math.min(right, 10 * sigma + 40 * tau)
  let previous = sigma ? Math.exp(-0.5 * (first / sigma) ** 2) : 0
  let value = sigma ? initialValue(first, sigma, tau, previous) : 1
  weights[first - left] = value
  let sum = value
  for (let t = first + 1; t <= last; t++) {
    const bell = sigma && t <= 10 * sigma ? Math.exp(-0.5 * (t / sigma) ** 2) : 0
    value = decay * (value + previous) + bell
    previous = bell
    weights[t - left] = value
    sum += value
  }
  for (let i = 0; i < weights.length; i++) weights[i] /= sum
  return { start: base + left, weights }
}

/** Invert the same discrete distribution as the chart, summing from the nearer tail. */
export function sampleSecond(point: SchedulePoint, random: () => number = Math.random): number {
  const { start, weights } = distribution(point)
  if (weights.length === 1) return start
  let p = random()
  if (p < 0.5) {
    let i = 0
    while (i < weights.length - 1 && p >= weights[i]) p -= weights[i++]
    return start + i
  }
  p = 1 - p
  let i = weights.length - 1
  while (i > 0 && p > weights[i]) p -= weights[i--]
  return start + i
}
