import type { Page } from 'puppeteer-core'
import type { PageCookies } from './page-cookies'

const redirectCodes = new Set([301, 302, 303, 307, 308])
const bodyHeaders = [
  'content-encoding',
  'content-language',
  'content-location',
  'content-type',
  'content-length',
]

function checkTarget(url: URL, page: URL, mode: RequestMode) {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new TypeError('fetch 仅支持不含账号密码的 HTTP 或 HTTPS 地址')
  if (mode === 'same-origin' && url.origin !== page.origin)
    throw new TypeError('fetch 的 same-origin 模式不允许跨源请求')
}

function setReferer(request: Request, page: URL, target: URL) {
  if (request.headers.has('referer') || !request.referrer || request.referrerPolicy === 'no-referrer') return
  if (page.origin !== target.origin) return
  const source = new URL(request.referrer === 'about:client' ? page : request.referrer)
  if (!['http:', 'https:'].includes(source.protocol)) return
  source.username = source.password = source.hash = ''
  const originOnly = request.referrerPolicy === 'origin' || request.referrerPolicy === 'strict-origin'
  request.headers.set('referer', originOnly ? source.origin + '/' : source.href)
}

// Redirects are followed here so custom credentials do not leak to a new origin.
// Keep the native response (including its URL, stream and immutable headers).
function markRedirected(response: Response): Response {
  const clone = response.clone.bind(response)
  return Object.defineProperties(response, {
    redirected: { value: true },
    clone: { value: () => markRedirected(clone()) },
  })
}

export function createScriptFetch(
  page: Pick<Page, 'url'>,
  signal?: AbortSignal,
  cookies?: PageCookies,
  trace?: (line: string) => void,
): typeof fetch {
  return async (input, init) => {
    const base = new URL(page.url())
    const source = input instanceof Request ? input : new URL(input, base)
    // A Request with additional init options normally resets referrer settings.
    // A saved opt-out must still suppress the automatic page Referer.
    const referrer = init?.referrer ?? (source instanceof Request ? source.referrer : undefined)
    const referrerPolicy =
      init?.referrerPolicy ?? (source instanceof Request ? source.referrerPolicy : undefined)
    let request = new Request(source, {
      ...init,
      referrer: referrer ? new URL(referrer, base).href : referrer,
      referrerPolicy,
    })
    const target = new URL(request.url)
    checkTarget(target, base, request.mode)
    setReferer(request, base, target)
    const abort = signal ? AbortSignal.any([signal, request.signal]) : request.signal
    const redirect = request.redirect
    let shared =
      cookies &&
      cookies.origin === base.origin &&
      base.origin === target.origin &&
      request.credentials !== 'omit'
        ? cookies
        : undefined
    const streaming =
      typeof init?.body === 'object' && init.body !== null && Symbol.asyncIterator in init.body

    for (let hops = 0; ; hops++) {
      abort.throwIfAborted()
      const current = new URL(request.url)
      // Keep generated cookies out of the original Request and reselect them
      // for the destination path after processing each redirect's Set-Cookie.
      const outgoing = new Headers(request.headers)
      if (shared && !outgoing.has('cookie')) {
        const header = await shared.header(current)
        if (header) outgoing.set('cookie', header)
        abort.throwIfAborted()
      }
      // A body may be needed again on a 307/308. Never tee a streaming upload.
      let replay = redirect === 'follow' && request.body && !streaming ? request.clone().body : null
      const started = trace ? performance.now() : 0
      const sentMethod = request.method
      let status: number | undefined
      try {
        const response = await fetch(request, {
          signal: abort,
          headers: outgoing,
          redirect: 'manual',
          referrer: '', // The explicit header above is the only Referer source.
        })
        status = response.status
        if (shared) {
          try {
            await shared.store(current, response.headers.getSetCookie())
            abort.throwIfAborted()
          } catch (error) {
            void response.body?.cancel().catch(() => {})
            throw error
          }
        }
        if (redirect === 'error' && redirectCodes.has(response.status)) {
          void response.body?.cancel().catch(() => {})
          throw new TypeError('fetch 不允许重定向')
        }
        const location = response.headers.get('location')
        if (redirect !== 'follow' || !redirectCodes.has(response.status) || location === null)
          return hops ? markRedirected(response) : response

        void response.body?.cancel().catch(() => {})
        if (hops >= 20) throw new TypeError('fetch 重定向次数过多')
        const next = new URL(location, request.url)
        checkTarget(next, base, request.mode)
        const { method, mode, credentials, cache, integrity } = request
        const changeToGet =
          (response.status === 303 && method !== 'HEAD') ||
          ((response.status === 301 || response.status === 302) && method === 'POST')
        const crossOrigin = next.origin !== current.origin
        if (crossOrigin) shared = undefined
        if (crossOrigin && !changeToGet && method !== 'GET' && method !== 'HEAD')
          throw new TypeError('fetch 不会向其他来源自动重发写入请求')
        const headers = new Headers(crossOrigin ? undefined : request.headers)
        headers.delete('cookie')
        if (changeToGet) for (const key of bodyHeaders) headers.delete(key)
        if (!changeToGet && request.body && !replay) throw new TypeError('流式请求体无法自动重发')
        const options: RequestInit & { duplex: 'half' } = {
          method: changeToGet ? 'GET' : method,
          headers,
          mode,
          credentials,
          cache,
          integrity,
          body: changeToGet ? null : replay,
          duplex: 'half',
        }
        request = new Request(next, options)
        if (!changeToGet) replay = null
      } finally {
        void replay?.cancel().catch(() => {})
        if (trace && !signal?.aborted) {
          const path = (current.origin === base.origin ? '' : current.origin) + current.pathname
          trace(
            `${sentMethod} ${path}  ${status ?? '请求失败'}  ${Math.round(performance.now() - started)} ms`,
          )
        }
      }
    }
  }
}
