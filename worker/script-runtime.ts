import { Script } from 'node:vm'
import type { Page } from 'puppeteer-core'
import { scriptConsole, type Emit } from './logging'
import { pageCookies } from './page-cookies'
import { createScriptFetch } from './script-fetch'

export const scriptTimeout = 5000
export const codeGeneration = { strings: false, wasm: false }

export function compileTemplate(code: string) {
  return new Script('(async function(page, vars, log) {\n' + code + '\n})(page, vars, log)', {
    filename: 'checkin.js',
    lineOffset: -1,
  })
}

export function scriptRedactor(variables: Record<string, string>) {
  const secrets = Object.values(variables).filter(Boolean)
  const license = process.env.CLOAKBROWSER_LICENSE_KEY?.trim()
  if (license) secrets.push(license)
  // A header can contain multiple values that might also occur separately in logs.
  for (const [key, value] of Object.entries(variables)) {
    if (key.toLowerCase() !== 'cookie') continue
    for (const pair of value.split(';')) {
      const part = pair.slice(pair.indexOf('=') + 1).trim()
      if (part.length >= 6) secrets.push(part)
    }
  }
  const hidden = [
    ...new Set(
      secrets.flatMap((secret) => [
        secret,
        encodeURIComponent(secret.toWellFormed()),
        JSON.stringify(secret).slice(1, -1),
      ]),
    ),
  ].sort((a, b) => b.length - a.length)
  const hideCookie = (pair: string) => {
    const value = pair.slice(pair.indexOf('=') + 1).trim()
    // Short flag values (0, 1, etc.) also occur in timestamps and balances.
    for (const secret of value.length >= 6 ? [pair, value] : [pair]) {
      if (!secret || hidden.includes(secret)) continue
      secrets.push(secret)
      for (const item of [
        secret,
        encodeURIComponent(secret.toWellFormed()),
        JSON.stringify(secret).slice(1, -1),
      ]) {
        if (!hidden.includes(item)) hidden.push(item)
      }
      hidden.sort((a, b) => b.length - a.length)
    }
  }
  const redact = (value: string) => {
    for (const secret of hidden) value = value.replaceAll(secret, '***')
    // Raw header strings and URL credentials can also appear in thrown errors.
    return value
      .replace(/\b((?:set-)?cookie|(?:proxy-)?authorization)\s*:\s*[^\r\n]*/gi, '$1: ***')
      .replace(
        /([?&](?:token|password|access_token|refresh_token|auth|api_key|formhash|key|secret|csrf_token)=)[^&#\s]*/gi,
        '$1***',
      )
  }
  return { redact, secrets, hideCookie }
}

// Both template runs and the debugger use these bindings. The caller owns the
// page, including its navigation and lifetime. Resetting a REPL keeps that page.
export async function createScriptRuntime(
  page: Page,
  url: URL,
  variables: Record<string, string>,
  log: Emit,
  redaction: ReturnType<typeof scriptRedactor>,
  trace?: (line: string) => void,
) {
  const requests = new AbortController()
  const cookies = await pageCookies(page, url, redaction.hideCookie)
  const timers = new Set<NodeJS.Timeout>()
  const output = scriptConsole((message, level) => {
    if (!requests.signal.aborted) log(message, level)
  }, redaction.redact)
  const fetch = createScriptFetch(
    { url: () => (page.url() === 'about:blank' ? url.href : page.url()) },
    requests.signal,
    cookies,
    trace,
  )
  const globals = {
    page,
    vars: Object.freeze({ ...variables }),
    log: output.log,
    console: output,
    setTimeout(callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) {
      if (typeof callback !== 'function') throw new TypeError('定时器需要回调函数')
      requests.signal.throwIfAborted()
      const timer = setTimeout(() => {
        timers.delete(timer)
        callback(...args)
      }, delay)
      timers.add(timer)
      return timer
    },
    clearTimeout(timer: NodeJS.Timeout) {
      timers.delete(timer)
      clearTimeout(timer)
    },
    fetch,
    Request,
    Response,
    Headers,
    FormData,
    Blob,
    File,
    AbortSignal,
    AbortController,
    DOMException,
    ReadableStream,
    WritableStream,
    TransformStream,
    TextEncoder,
    TextDecoder,
    crypto: globalThis.crypto,
    atob,
    btoa,
    URL,
    URLSearchParams,
  }

  return {
    globals,
    run(script: Script) {
      // Fresh bindings on every full-template run, even after REPL declarations.
      return script.runInNewContext(
        { ...globals },
        { timeout: scriptTimeout, contextCodeGeneration: codeGeneration },
      ) as Promise<unknown>
    },
    dispose() {
      if (requests.signal.aborted) return
      requests.abort()
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      cookies.dispose?.()
    },
  }
}
