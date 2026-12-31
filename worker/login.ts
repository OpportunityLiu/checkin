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
import type { Emit } from './logging'

// Insert text directly in Chromium. VNC's legacy clipboard can lose Unicode
// characters and would leave a second copy on the X11 display.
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
  let viewer: ChildProcess | undefined
  let browser: Browser | undefined
  let paste: ReturnType<typeof createPasteServer> | undefined
  let closing = false
  const server = createServer({ pauseOnConnect: true }, (socket) => {
    if (!closing) {
      // inetd mode gives this one connection to x11vnc. No TCP listener, clipboard
      // sync, screen recording, external commands or sharing between viewers.
      viewer?.kill()
      const next = spawn(
        'x11vnc',
        [
          '-inetd',
          '-q',
          '-display',
          process.env.DISPLAY!,
          '-auth',
          process.env.XAUTHORITY!,
          '-nopw',
          '-noremote',
          '-nocmds',
          '-nosel',
          '-noxdamage',
          '-norepeat',
          '-xkb',
        ],
        { stdio: [socket, socket, 'ignore'] },
      )
      viewer = next
      next.on('error', (error) => {
        if (!closing && viewer === next) log('启动远程桌面（x11vnc）失败 · ' + loginError(error), 'ERROR')
      })
      next.on('exit', (code) => {
        if (!closing && viewer === next && code)
          log('远程桌面连接已断开 · x11vnc 退出码 ' + code + '，可重新连接', 'WARN')
      })
    }
    socket.destroy()
  })
  try {
    log('正在准备手动登录窗口')
    dir = await mkdtemp(join(tmpdir(), 'checkin-display-'))
    const display = randomInt(100, 10000)
    const authority = join(dir, 'Xauthority')
    process.env.DISPLAY = ':' + display
    process.env.XAUTHORITY = authority
    await writeFile(authority, '', { mode: 0o600 })
    stage = '虚拟显示授权（xauth）'
    const auth = spawnSync('xauth', ['-q', '-f', authority], {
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
      { stdio: 'ignore' },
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
    log('浏览器已启动，正在准备远程桌面')
    const page = (await browser.pages())[0] ?? (await browser.newPage())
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
    stage = '启动远程桌面连接'
    server.listen(socketPath)
    await once(server, 'listening')
    stage = '启动剪贴板服务'
    paste = createPasteServer(
      page,
      origin,
      () => !closing && !!viewer?.pid && viewer.exitCode === null && !viewer.signalCode,
    )
    paste.listen(pasteSocket(socketPath))
    await once(paste, 'listening')

    // Expose only a guarded browser with both local sockets listening. Never
    // gate desktop access, saving or cancellation on a network response.
    const action = Promise.race([end, disconnected, displayClosed, blocked.promise])
    if (!navigation.signal.aborted) {
      process.send?.({ kind: 'ready' })
      log('远程桌面已就绪，正在加载入口页')
      void loadLoginPage(page, input.template.url, navigation.signal, log)
    }
    const reason = await action
    closing = true
    navigation.abort()
    if (reason === 'blocked') return failure('登录页面跳转到了其他站点，已停止')
    if (reason === 'display-closed') return failure('虚拟显示服务（Xvfb）意外退出')
    if (reason === 'browser-closed') {
      log('浏览器连接已断开，未收到保存请求', 'WARN')
      return { status: 'unconfirmed', message: '手动登录窗口已关闭，请核对登录状态' }
    }
    if (reason === 'stop') return { status: 'cancelled', message: '已停止手动登录' }
    stage = '保存浏览器资料'
    server.close()
    await stop(viewer)
    await browser.close()
    browser = undefined
    return { status: 'success', message: '浏览器资料已保存，请运行任务验证登录状态' }
  } catch (error) {
    return failure(stage + '失败 · ' + loginError(error))
  } finally {
    closing = true
    navigation.abort()
    if (paste?.listening) paste.close()
    if (server.listening) server.close()
    await stop(viewer)
    await browser?.close().catch(() => {})
    await stop(x)
    if (dir) await rm(dir, { recursive: true, force: true })
  }
}
