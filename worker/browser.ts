import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { Script } from 'node:vm'
import { launchPersistentContext } from 'cloakbrowser/puppeteer'
import type { Browser, Page } from 'puppeteer-core'
import type { Outcome, Template } from '../lib/types'
import { createScriptFetch } from './script-fetch'
import { describeError, scriptConsole, type Emit } from './logging'
import { pageCookies } from './page-cookies'

export interface BrowserInput {
  template: Template
  variables: Record<string, string>
  profileDir: string
  screenshotPath?: string
}

export type Result = { status: Outcome; message: string }
const statuses = new Set<Outcome>([
  'success',
  'already',
  'login_required',
  'manual_required',
  'unconfirmed',
  'failed',
])
const manual: Result = { status: 'manual_required', message: '页面需要人工验证，已停止执行' }

function asResult(value: unknown): Result {
  if (value && typeof value === 'object') {
    const { status, message } = value as Result
    if (statuses.has(status) && typeof message === 'string' && message.trim()) {
      return { status, message: message.trim() }
    }
  }
  return { status: 'unconfirmed', message: '脚本没有返回有效的 { status, message } 结果' }
}

function messageOf(error: unknown) {
  return error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error)
}

function pageUrl(raw: string) {
  const url = new URL(raw)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('仅支持不含账号密码的 HTTP 或 HTTPS 入口')
  }
  return url
}

// Guard normal page navigation. Scripts are trusted administrator code. Passing
// a live Puppeteer page to a vm context does not provide a security sandbox.
export async function guardNavigation(page: Page, origin: string, onMainBlocked?: () => void) {
  let blocked = false
  function blockMain() {
    blocked = true
    onMainBlocked?.()
  }
  function allowed(raw: string) {
    try {
      return pageUrl(raw).origin === origin
    } catch {
      return false
    }
  }
  await page.setRequestInterception(true)
  page.on('request', (request) => {
    if (request.isInterceptResolutionHandled()) return
    const main = !request.frame() || request.frame() === page.mainFrame()
    const reject = request.isNavigationRequest() && main && !allowed(request.url())
    if (reject) blockMain()
    void (reject ? request.abort() : request.continue()).catch(() => {})
  })
  page.on('framenavigated', (frame) => {
    // Leave Chromium's internal network-error page to page.goto's HTTP error.
    if (frame === page.mainFrame() && !frame.url().startsWith('chrome-error:') && !allowed(frame.url()))
      blockMain()
  })
  page.on('popup', (popup) => {
    blocked = true
    void popup?.close().catch(() => {})
  })
  return () => blocked
}

async function needsHuman(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const text = document.body?.innerText || ''
    for (const field of document.querySelectorAll(
      'input[name="captcha" i], input[autocomplete="one-time-code"], [data-manual-verification]',
    )) {
      if (field.getClientRects().length) return true
    }
    return /请(?:先)?(?:完成|进行)(?:人机|安全|滑块)验证|请输入(?:图形|短信)?验证码|verify (?:that )?you are human/i.test(
      text,
    )
  })
}

async function saveFailure(page: Page, path: string, secrets: string[]) {
  // Don't forward secrets to the website to decide whether an image is safe.
  const visible = await page.evaluate(() => document.body?.innerText || '')
  if (secrets.some((secret) => visible.includes(secret))) return false
  await page.addStyleTag({
    content: 'input,textarea,select,iframe,[contenteditable]{visibility:hidden!important}',
  })
  const png = await page.screenshot({ type: 'png' })
  await writeFile(path, png, { mode: 0o600 })
  return true
}

// SDK 0.6.5 ships distinct Linux revisions. Ignore newer versions in a reused cache.
const linuxBrowserVersions: Partial<Record<NodeJS.Architecture, string>> = {
  x64: '146.0.7680.177.5',
  arm64: '146.0.7680.177.3',
}

export async function launch(profileDir: string, interactive = false) {
  await mkdir(profileDir, { recursive: true, mode: 0o700 })
  const binary = process.env.CHECKIN_BROWSER_PATH || process.env.CLOAKBROWSER_BINARY_PATH
  if (binary) {
    if (!existsSync(binary)) throw new Error('找不到浏览器，请检查 CHECKIN_BROWSER_PATH')
    process.env.CLOAKBROWSER_BINARY_PATH = binary
  }
  if (process.getuid?.() === 0) {
    throw new Error('Chromium 沙箱不能以 root 身份启动，请使用非 root 用户运行 Worker')
  }
  return launchPersistentContext({
    userDataDir: profileDir,
    browserVersion: process.platform === 'linux' ? linuxBrowserVersions[process.arch] : undefined,
    headless: !interactive,
    args: interactive
      ? ['--window-position=0,0', '--window-size=1280,800', '--kiosk', '--disable-save-password-bubble']
      : undefined,
    stealthArgs: false,
    launchOptions: { pipe: true, defaultViewport: interactive ? null : { width: 1280, height: 800 } },
  })
}

export async function executeBrowser(
  input: BrowserInput,
  log: Emit,
  onBrowser?: (pid: number) => void,
): Promise<Result> {
  const { template, profileDir, screenshotPath, variables } = input
  const secrets = Object.values(variables).filter(Boolean)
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
  const output = scriptConsole(log, redact)
  let browser: Browser | undefined
  let page: Page | undefined
  let blocked = () => false
  let result: Result
  const requests = new AbortController()
  try {
    const url = pageUrl(template.url)
    const script = new Script(
      '(async function(page, vars, log) {\n' + template.script + '\n})(page, vars, log)',
      {
        filename: 'checkin.js',
        lineOffset: -1,
      },
    )
    log('启动浏览器')
    try {
      browser = await launch(profileDir)
    } catch (error) {
      // Retry only a dropped DevTools handshake, before any site navigation.
      if (!messageOf(error).includes('Protocol error (Target.setDiscoverTargets): Target closed')) throw error
      log('浏览器在启动握手期间退出，稍后重新启动一次')
      await delay(1000)
      browser = await launch(profileDir)
    }
    const pid = browser.process()?.pid
    if (pid) onBrowser?.(pid)
    page = await browser.newPage()
    page.setDefaultTimeout(15_000)
    page.setDefaultNavigationTimeout(30_000)
    blocked = await guardNavigation(page, url.origin)
    const direct = /^\s*\/\/\s*@checkin\s+fetch-first\s*(?:\r?\n|$)/.test(template.script)
    const response = direct ? null : await page.goto(url.href, { waitUntil: 'domcontentloaded' })
    if (!direct && (await needsHuman(page))) {
      result = manual
    } else if (!direct && (!response || response.status() >= 400)) {
      result = {
        status: response?.status() === 401 ? 'login_required' : 'failed',
        message: response ? '入口返回 HTTP ' + response.status() : '入口未返回页面',
      }
    } else {
      log(direct ? '按模板设置直接执行脚本' : '入口已打开，执行模板脚本')
      const activePage = page
      const fetch = createScriptFetch(
        {
          url: () => (activePage.url() === 'about:blank' ? url.href : activePage.url()),
        },
        requests.signal,
        await pageCookies(activePage, url, hideCookie),
      )
      const value = await script.runInNewContext(
        {
          page,
          vars: Object.freeze({ ...variables }),
          log: output.log,
          console: output,
          setTimeout,
          clearTimeout,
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
        },
        { timeout: 5000, contextCodeGeneration: { strings: false, wasm: false } },
      )
      result = asResult(value)
    }
  } catch (error) {
    result = { status: 'failed', message: '执行异常：' + describeError(error) }
  } finally {
    requests.abort()
  }

  try {
    if (blocked()) return { status: 'failed', message: '仅允许在模板入口所在站点和当前标签页中操作' }
    if (page && !page.isClosed() && page.url() !== 'about:blank') {
      if (await needsHuman(page).catch(() => false)) return manual
      if (screenshotPath && (result.status === 'failed' || result.status === 'unconfirmed')) {
        try {
          if (!(await saveFailure(page, screenshotPath, secrets))) log('页面包含任务变量，已跳过截图')
        } catch {
          log('未能保存失败截图')
        }
      }
    }
    return { status: result.status, message: redact(result.message) }
  } finally {
    await browser?.close().catch(() => log('浏览器关闭异常'))
  }
}
