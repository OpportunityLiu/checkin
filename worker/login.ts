import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes, randomInt } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Browser, Page } from 'puppeteer-core'
import { pasteSocket } from '../lib/desktop'
import { MAX_PASTE_LENGTH } from '../lib/types'
import { guardNavigation, launch, type BrowserInput, type Result } from './browser'
import { loadLoginPage, loginError } from './login-page'
import { openOperation, type OperationHooks } from './operation'
import type { Emit } from './logging'

// Send text only to a focused form control without touching the system clipboard.
function createPasteServer(page: Page, origin: string, connected: () => boolean) {
  return createServer({ allowHalfOpen: true }, (socket) => {
    socket.setEncoding('utf8')
    socket.setTimeout(3000, () => socket.destroy())
    socket.on('error', () => socket.destroy())
    let text = ''
    socket.on('data', (chunk) => {
      text += chunk
      if (text.length > MAX_PASTE_LENGTH) socket.destroy()
    })
    socket.once('end', async () => {
      try {
        if (!text || socket.destroyed || !connected()) return socket.destroy()
        const editable = await page.evaluate(() => {
          let el = document.activeElement
          while (el) {
            // Follow only same-origin embedded forms. Never inspect field values.
            if (el.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
            else if (el.tagName === 'IFRAME')
              el = (el as HTMLIFrameElement).contentDocument?.activeElement ?? null
            else return el.matches(':read-write')
          }
          return false
        })
        if (socket.destroyed || !connected() || new URL(page.url()).origin !== origin) return socket.destroy()
        if (!editable) return socket.end(Buffer.from([2]))
        await page.keyboard.sendCharacter(text)
        socket.end(Buffer.from([1]))
      } catch {
        socket.destroy()
      }
    })
  })
}

async function stop(child?: ChildProcess) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  const closed = once(child, 'exit').catch(() => {})
  child.kill('SIGTERM')
  const force = setTimeout(() => child.kill('SIGKILL'), 1500)
  await closed
  clearTimeout(force)
}

export async function interactiveLogin(
  input: BrowserInput,
  socketPath: string,
  end: Promise<'finish' | 'stop'>,
  hooks: OperationHooks,
): Promise<Result> {
  const log: Emit = (message, level = 'INFO') => process.send?.({ kind: 'log', level, message })
  function failure(message: string): Result {
    log(message, 'ERROR')
    return { status: 'failed', message }
  }
  let stage = '准备虚拟显示'
  const navigation = new AbortController()
  void end.then(() => navigation.abort())
  let dir: string | undefined
  let x: ChildProcess | undefined
  let browser: Browser | undefined
  let operation: Awaited<ReturnType<typeof openOperation>> | undefined
  let paste: ReturnType<typeof createPasteServer> | undefined
  let closing = false
  try {
    log('正在准备手动操作窗口')
    dir = await mkdtemp(join(tmpdir(), 'checkin-display-'))
    const display = randomInt(100, 10000)
    const authority = join(dir, 'Xauthority')
    process.env.DISPLAY = ':' + display
    process.env.XAUTHORITY = authority
    const displayEnv = { ...process.env }
    delete displayEnv.CLOAKBROWSER_LICENSE_KEY
    await writeFile(authority, '', { mode: 0o600 })
    stage = '虚拟显示授权（xauth）'
    const auth = spawnSync('xauth', ['-q', '-f', authority], {
      env: displayEnv,
      input: 'add :' + display + ' . ' + randomBytes(16).toString('hex') + '\n',
      timeout: 3000,
    })
    if (auth.error) throw auth.error
    if (auth.status !== 0) return failure(stage + '失败 · 退出码 ' + (auth.status ?? auth.signal))
    stage = '启动虚拟显示（Xvfb）'
    x = spawn(
      'Xvfb',
      [
        process.env.DISPLAY,
        '-screen',
        '0',
        '1280x800x24',
        '-nolisten',
        'tcp',
        '-auth',
        authority,
        '-noreset',
      ],
      { stdio: 'ignore', env: displayEnv },
    )
    const displayClosed = once(x, 'exit').then(
      () => 'display-closed' as const,
      () => 'display-closed' as const,
    )
    for (let i = 0; !existsSync('/tmp/.X11-unix/X' + display); i++) {
      if (!x.pid || x.exitCode !== null || x.signalCode) return failure(stage + '失败 · 进程未启动或提前退出')
      if (i >= 100) return failure(stage + '失败 · 等待显示服务超时（5 秒）')
      await sleep(50)
    }

    stage = '启动浏览器'
    log('虚拟显示已就绪，正在启动浏览器')
    browser = await launch(input.profileDir, true)
    const processId = browser.process()?.pid
    if (processId) process.send?.({ kind: 'browser', pid: processId })
    const disconnected = new Promise<'browser-closed'>((resolve) =>
      browser!.once('disconnected', () => resolve('browser-closed')),
    )
    stage = '初始化浏览器标签页'
    log('浏览器已启动，正在准备网页画面')
    const page = (await browser.pages())[0] ?? (await browser.newPage())
    page.setDefaultTimeout(15_000)
    page.setDefaultNavigationTimeout(30_000)
    const origin = new URL(input.template.url).origin
    const blocked = Promise.withResolvers<'blocked'>()
    await guardNavigation(page, origin, () => blocked.resolve('blocked'))
    const session = await page.createCDPSession()
    await session.send('Browser.setDownloadBehavior', { behavior: 'deny' })
    await session.detach()
    browser.on('targetcreated', (target) => {
      if (target.type() === 'page' && target !== page.target()) {
        void target
          .page()
          .then((p) => p?.close())
          .catch(() => {})
      }
    })
    await page.bringToFront()
    stage = '启动剪贴板服务'
    paste = createPasteServer(page, origin, () => !closing && !!operation?.connected())
    paste.listen(pasteSocket(socketPath))
    await once(paste, 'listening')
    stage = '准备手动操作与调试通道'
    operation = await openOperation(page, new URL(input.template.url), socketPath, hooks, log)

    // Expose only a guarded browser with both local sockets listening. Never
    // gate desktop access, saving or cancellation on a network response.
    const action = Promise.race([end, disconnected, displayClosed, blocked.promise])
    if (!navigation.signal.aborted) {
      process.send?.({ kind: 'ready' })
      log('网页画面已就绪，正在加载入口页')
      void operation.capture.then(() => {
        if (!navigation.signal.aborted) return loadLoginPage(page, input.template.url, navigation.signal, log)
      })
    }
    const reason = await action
    closing = true
    navigation.abort()
    operation.close()
    if (reason === 'blocked') return failure('页面跳转到了其他站点，已停止')
    if (reason === 'display-closed') return failure('虚拟显示服务（Xvfb）意外退出')
    if (reason === 'browser-closed') {
      log('浏览器连接已断开，未收到保存请求', 'WARN')
      return { status: 'unconfirmed', message: '手动操作窗口已关闭，请核对站点状态' }
    }
    if (reason === 'stop') return { status: 'cancelled', message: '已停止手动操作' }
    stage = '保存浏览器资料'
    await browser.close()
    browser = undefined
    return { status: 'success', message: '手动操作已结束，浏览器资料已保存' }
  } catch (error) {
    return failure(stage + '失败 · ' + loginError(error))
  } finally {
    closing = true
    operation?.close()
    navigation.abort()
    if (paste?.listening) paste.close()
    await browser?.close().catch(() => {})
    await stop(x)
    if (dir) await rm(dir, { recursive: true, force: true })
  }
}
