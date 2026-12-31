import type { Page } from 'puppeteer-core'
import type { Emit } from './logging'

// Puppeteer errors can include the full redirect URL, launch arguments or profile path.
export function loginError(error: unknown) {
  if (!(error instanceof Error)) return '未知错误'
  const network = error.message.match(/^net::ERR_[A-Z0-9_]{1,48}\b/)
  if (network) return network[0]
  if (error.name === 'TimeoutError') return '等待超时'
  if (error.message.startsWith('找不到浏览器')) return '请检查 CHECKIN_BROWSER_PATH'
  if (error.message.includes('以 root 身份启动')) return '请使用非 root 用户运行 Worker'
  if (/Target closed|Session closed|Connection closed/i.test(error.message)) return '浏览器连接已关闭'
  if (/ProcessSingleton|profile.*in use/i.test(error.message)) return '浏览器资料正在使用'
  const code = (error as NodeJS.ErrnoException).code
  if (code && /^(ENOENT|EACCES|EPERM|ENOSPC|EADDRINUSE|ETIMEDOUT|ENOMEM|EMFILE|EPIPE)$/.test(code))
    return code
  return '未知错误'
}

export async function loadLoginPage(page: Pick<Page, 'goto'>, url: string, signal: AbortSignal, log: Emit) {
  const started = Date.now()
  const elapsed = () => '（' + ((Date.now() - started) / 1000).toFixed(1) + ' 秒）'
  // The session has its own deadline. A slow page must not close the user's desktop.
  const slow = setTimeout(() => {
    if (!signal.aborted) log('入口页已等待 30 秒，仍在加载，可继续等待或手动刷新', 'WARN')
  }, 30_000)
  try {
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 0, signal })
    if (signal.aborted) return
    const status = response?.status()
    const http = status ? ' · HTTP ' + status : ''
    log('入口页已打开' + http + elapsed(), status && status >= 400 ? 'WARN' : 'INFO')
  } catch (error) {
    if (signal.aborted) return
    const reason = loginError(error)
    if (reason === 'net::ERR_ABORTED') log('入口页导航已中断' + elapsed(), 'WARN')
    else log('入口页加载失败 · ' + reason + elapsed() + '，可在浏览器内重试', 'WARN')
  } finally {
    clearTimeout(slow)
  }
}
