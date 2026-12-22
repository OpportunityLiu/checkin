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
  const dir = await mkdtemp(join(tmpdir(), 'checkin-display-'))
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
      viewer = spawn(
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
      viewer.on('error', () => {})
    }
    socket.destroy()
  })
  function log(message: string) {
    process.send?.({ kind: 'log', level: 'INFO', message })
  }
  try {
    const display = randomInt(100, 10000)
    const authority = join(dir, 'Xauthority')
    process.env.DISPLAY = ':' + display
    process.env.XAUTHORITY = authority
    await writeFile(authority, '', { mode: 0o600 })
    const auth = spawnSync('xauth', ['-q', '-f', authority], {
      input: 'add :' + display + ' . ' + randomBytes(16).toString('hex') + '\n',
      timeout: 3000,
    })
    if (auth.status !== 0) throw Error('Xauth')
    log('正在准备手动登录窗口')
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
      () => 'closed' as const,
      () => 'closed' as const,
    )
    for (let i = 0; !existsSync('/tmp/.X11-unix/X' + display); i++) {
      if (i >= 100 || !x.pid || x.exitCode !== null) throw Error('Xvfb')
      await sleep(50)
    }

    browser = await launch(input.profileDir, true)
    const processId = browser.process()?.pid
    if (processId) process.send?.({ kind: 'browser', pid: processId })
    const disconnected = new Promise<'closed'>((resolve) =>
      browser!.once('disconnected', () => resolve('closed')),
    )
    const page = (await browser.pages())[0] ?? (await browser.newPage())
    const origin = new URL(input.template.url).origin
    const blocked = await guardNavigation(page, origin)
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
    const closed: Result = { status: 'unconfirmed', message: '手动登录窗口已关闭，请核对登录状态' }
    const action = Promise.race([end, disconnected, displayClosed])
    // Stop promptly even if the site hasn't sent its first response yet.
    const loading = page.goto(input.template.url, { waitUntil: 'domcontentloaded', timeout: 30000 })
    if ((await Promise.race([loading.then(() => 'loaded'), action])) !== 'loaded') return closed
    if (blocked()) return { status: 'failed', message: '入口跳转到了其他站点，已停止' }
    server.listen(socketPath)
    await once(server, 'listening')
    paste = createPasteServer(
      page,
      origin,
      () => !closing && !!viewer?.pid && viewer.exitCode === null && !viewer.signalCode,
    )
    paste.listen(pasteSocket(socketPath))
    await once(paste, 'listening')
    process.send?.({ kind: 'ready' })
    log('已打开站点，请在窗口内登录，完成后保存并退出')
    const reason = await action
    closing = true
    server.close()
    await stop(viewer)
    if (reason !== 'finish') return closed
    await browser.close()
    browser = undefined
    return { status: 'success', message: '浏览器资料已保存，请运行任务验证登录状态' }
  } finally {
    closing = true
    if (paste?.listening) paste.close()
    if (server.listening) server.close()
    await stop(viewer)
    await browser?.close().catch(() => {})
    await stop(x)
    await rm(dir, { recursive: true, force: true })
  }
}
