// Server only. Date's local calendar, Intl formatters and child processes must
// agree, including when a source install has no TZ in its environment.
export const defaultTimeZone = 'Asia/Shanghai'

function configureTimeZone() {
  const zone = process.env.TZ?.trim() || defaultTimeZone
  try {
    const canonical = new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone
    // Intl accepts numeric offsets that Node's TZ setting cannot interpret.
    if (/^[+-]/.test(canonical)) throw new RangeError()
    // Intl is case-insensitive, but the system zone database used by Date is not.
    process.env.TZ = canonical
    return canonical
  } catch {
    throw new Error('TZ 无效，请使用 IANA 时区名称，例如 Asia/Shanghai、America/New_York 或 UTC')
  }
}

export const timeZone = configureTimeZone()
export const logClock = new Intl.DateTimeFormat('sv-SE', {
  dateStyle: 'short',
  timeStyle: 'medium',
  timeZone,
})

// Preserve the sampled calendar date and wall time when TZ changes. Never
// change the instants stored for historical runs, logs or queue entries.
export function moveWallTimeFrom(previousZone: string) {
  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone: previousZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hourCycle: 'h23',
  })
  return (at: number) => {
    const parts = Object.fromEntries(clock.formatToParts(at).map(({ type, value }) => [type, Number(value)]))
    return new Date(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
      at % 1000,
    ).getTime()
  }
}
