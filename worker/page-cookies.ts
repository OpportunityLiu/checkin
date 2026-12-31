import { isIP } from 'node:net'
import type { Page, Protocol } from 'puppeteer-core'
import { CookieJar, getPublicSuffix } from 'tough-cookie'

export interface PageCookies {
  origin: string
  dispose?(): void
  header(url: URL): Promise<string>
  store(url: URL, lines: string[]): Promise<void>
}

function site(url: URL) {
  const domain = getPublicSuffix(url.hostname, { allowSpecialUseDomain: true, ignoreError: true })
  return url.protocol + '//' + (domain || url.hostname)
}

// Use a disposable parser for the attributes of a single response field. Chromium
// remains the sole store, including when the page modifies a cookie between calls.
export function responseCookie(line: string, url: URL): Protocol.Network.CookieParam | undefined {
  const parsed = new CookieJar().setCookieSync(line, url, { ignoreError: true })
  if (!parsed?.key || !parsed.domain || !parsed.path) return
  const partitioned = parsed.extensions?.some((attr) => /^partitioned$/i.test(attr))
  if ((partitioned || parsed.sameSite === 'none') && !parsed.secure) return
  if (/^__Host-/i.test(parsed.key) && (!parsed.hostOnly || parsed.pathIsDefault || parsed.path !== '/'))
    return
  if (/^__(?:Host|Secure)-/i.test(parsed.key) && !parsed.secure) return
  if (/^__(?:Host-)?Http-/i.test(parsed.key) && (!parsed.secure || !parsed.httpOnly)) return
  const expiry = parsed.expiryTime()
  const sameSite = { strict: 'Strict', lax: 'Lax', none: 'None' } as const
  return {
    url: url.href,
    name: parsed.key,
    value: parsed.value,
    domain: parsed.hostOnly || isIP(parsed.domain) ? undefined : '.' + parsed.domain,
    path: parsed.path,
    secure: parsed.secure,
    httpOnly: parsed.httpOnly,
    sameSite: sameSite[parsed.sameSite as keyof typeof sameSite],
    // A missing expiration means session-only. Use a past positive timestamp
    // to expire exactly this (name, domain, path, partition), never the whole name.
    expires: expiry === undefined || expiry === Infinity ? undefined : Math.max(1, expiry / 1000),
    partitionKey: partitioned ? { topLevelSite: site(url), hasCrossSiteAncestor: false } : undefined,
  }
}

export async function pageCookies(
  page: Page,
  entry: URL,
  hide: (value: string) => void,
): Promise<PageCookies> {
  const session = await page.createCDPSession()
  const topLevelSite = site(entry)
  return {
    origin: entry.origin,
    dispose() {
      void session.detach().catch(() => {})
    },
    async header(url) {
      if (url.origin !== entry.origin) return ''
      const { cookies } = await session.send('Network.getCookies', { urls: [url.href] })
      return cookies
        .filter(
          ({ partitionKey: key, partitionKeyOpaque }) =>
            !partitionKeyOpaque && (!key || (!key.hasCrossSiteAncestor && key.topLevelSite === topLevelSite)),
        )
        .sort((a, b) => b.path.length - a.path.length)
        .map(({ name, value }) => {
          hide(name + '=' + value)
          return name + '=' + value
        })
        .join('; ')
    },
    async store(url, lines) {
      if (url.origin !== entry.origin) return
      for (const line of lines) {
        const pair = line.split(';', 1)[0]
        hide(pair)
        const cookie = responseCookie(line, url)
        if (!cookie) continue
        try {
          await session.send('Network.setCookie', cookie)
        } catch (error) {
          // Chromium can reject a single malformed field. Continue with the
          // other fields, but surface connection failures without header data.
          if (!(error instanceof Error && /Invalid cookie fields/i.test(error.message)))
            throw new Error('无法更新当前任务的浏览器 Cookie')
        }
      }
    },
  }
}
