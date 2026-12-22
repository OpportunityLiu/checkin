import { types } from 'node:util'
import type { Run } from '../lib/types'

export type Level = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR'
export type Emit = (message: string, level?: Level) => void

// Errors can originate in the template's VM realm. Only copy the relevant
// source locations, never the full stack, source lines or request metadata.
export function describeError(error: unknown): string {
  if (!types.isNativeError(error)) {
    if (error && typeof error === 'object' && 'message' in error) return String(error.message)
    return String(error)
  }
  const frames = [...(error.stack || '').matchAll(/^\s*at [^\n]*?\b(checkin\.js:\d+:\d+)\)?$/gm)].map(
    (frame) => frame[1],
  )
  const cause = error.cause as { code?: unknown } | undefined
  const code =
    typeof cause?.code === 'string' && /^[A-Z][A-Z0-9_]{1,48}$/.test(cause.code) ? ' ' + cause.code : ''
  const location = frames.length ? ' (' + frames.join(' ← ') + ')' : ''
  return error.name + location + code + ': ' + error.message
}

const privateField =
  /^(?:cookie|set-cookie|(?:proxy-)?authorization|password|passwd|secret|(?:x-)?api[-_]?key|formhash|(?:.*[-_])?token|accessToken|refreshToken|csrfToken)$/i
function formatValue(value: unknown): string {
  try {
    if (types.isNativeError(value)) return describeError(value)
    if (value === null || typeof value !== 'object') return String(value)
    const seen = new WeakSet()
    return (
      JSON.stringify(value, (key, item) => {
        if (privateField.test(key)) return '***'
        if (types.isNativeError(item)) return describeError(item)
        if (typeof item === 'bigint') return String(item)
        if (item && typeof item === 'object') {
          if (seen.has(item)) return '[Circular]'
          seen.add(item)
        }
        return item
      }) ?? '[无法序列化]'
    )
  } catch {
    return '[无法序列化]'
  }
}

export function scriptConsole(emit: Emit, redact: (text: string) => string) {
  const write =
    (level: Level) =>
    (...args: unknown[]) => {
      const value = args.map(formatValue).join(' ')
      emit(redact(value), level)
    }
  const info = write('INFO')
  return { log: info, info, dir: info, debug: write('DEBUG'), warn: write('WARN'), error: write('ERROR') }
}

const clock = new Intl.DateTimeFormat('sv-SE', {
  dateStyle: 'short',
  timeStyle: 'medium',
  timeZone: 'Asia/Shanghai',
})

// Docker's json-file driver can split at 16 KiB even inside a UTF-8 character.
// Keep the prefix on every part so filtering by task or run retains the whole output.
const dockerLineBytes = 16 * 1024
function escapeLine(value: string) {
  return value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, (c) =>
    c === '\n' ? '\\n' : c === '\r' ? '\\r' : ' ',
  )
}

export function runLogger(run: Run, name: string) {
  const prefix =
    '[Checkin] task=' +
    run.taskId +
    ' run=' +
    run.id +
    ' trigger=' +
    run.trigger +
    ' name=' +
    escapeLine(JSON.stringify(name))
  return (level: Level, message: string) => {
    const header = clock.format(Date.now()) + ' ' + prefix + ' ' + level + ' '
    const text = escapeLine(message)
    const write = level === 'ERROR' || level === 'WARN' ? console.error : console.log
    const available = dockerLineBytes - Buffer.byteLength(header) - 1
    if (Buffer.byteLength(text) <= available) return write(header + text)

    const bytes = Buffer.from(text)
    const size = Math.max(4, available - 32) // reserve space for the part number
    let part = 1
    for (let start = 0; start < bytes.length; part++) {
      let end = Math.min(start + size, bytes.length)
      while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--
      const marker = '[part ' + part + (end === bytes.length ? ' last] ' : '] ')
      write(header + marker + bytes.toString('utf8', start, end))
      start = end
    }
  }
}
