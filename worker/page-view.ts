import type { CDPSession, Page, Protocol } from 'puppeteer-core'
import WebSocket from 'ws'
import type { PageInput } from '../lib/operation'
import { MAX_PASTE_LENGTH } from '../lib/types'
import { loginError } from './login-page'
import type { Emit } from './logging'

const buttons = { left: 1, right: 2, middle: 4 }

// The viewer accepts only page-relative input, never arbitrary CDP commands.
export function pageInput(session: CDPSession) {
  const keys = new Map<string, Protocol.Input.DispatchKeyEventRequest>()
  let modifiers = 0
  let held = 0
  let x = 0,
    y = 0
  function release() {
    for (const button of Object.keys(buttons) as (keyof typeof buttons)[]) {
      if (!(held & buttons[button])) continue
      held &= ~buttons[button]
      void session
        .send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: held })
        .catch(() => {})
    }
    for (const event of keys.values())
      void session
        .send('Input.dispatchKeyEvent', {
          ...event,
          type: 'keyUp',
          text: undefined,
          modifiers: 0,
          autoRepeat: false,
        })
        .catch(() => {})
    keys.clear()
    modifiers = 0
  }

  function dispatch(input: PageInput) {
    if (input.type === 'blur') return release()
    if (input.type === 'text') {
      if (typeof input.text === 'string' && input.text && input.text.length <= MAX_PASTE_LENGTH)
        return session.send('Input.insertText', { text: input.text })
      return
    }
    if ('key' in input) {
      const { type, key, code, keyCode, repeat } = input
      if (
        (type !== 'keyDown' && type !== 'keyUp') ||
        typeof key !== 'string' ||
        typeof code !== 'string' ||
        key.length > 64 ||
        code.length > 64 ||
        !Number.isInteger(keyCode) ||
        !Number.isInteger(input.modifiers)
      )
        return
      modifiers = input.modifiers & 15
      const text =
        type === 'keyDown' && !(modifiers & 7)
          ? key === 'Enter'
            ? '\r'
            : key.length === 1
              ? key
              : undefined
          : undefined
      const event: Protocol.Input.DispatchKeyEventRequest = {
        type: type === 'keyUp' ? 'keyUp' : text ? 'keyDown' : 'rawKeyDown',
        text,
        key,
        code,
        modifiers,
        windowsVirtualKeyCode: keyCode,
        autoRepeat: !!repeat,
      }
      if (type === 'keyUp') keys.delete(code)
      else keys.set(code, event)
      return session.send('Input.dispatchKeyEvent', event)
    }
    if (!Number.isFinite(input.x) || !Number.isFinite(input.y)) return
    x = input.x
    y = input.y
    if (input.type === 'wheel') {
      if (!Number.isFinite(input.deltaX) || !Number.isFinite(input.deltaY)) return
      return session.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x,
        y,
        deltaX: input.deltaX,
        deltaY: input.deltaY,
        modifiers,
      })
    }
    const { button, type } = input
    if (!Object.hasOwn(buttons, button) || !['down', 'up', 'move'].includes(type)) return
    if (type === 'down') held |= buttons[button]
    if (type === 'up') held &= ~buttons[button]
    return session.send('Input.dispatchMouseEvent', {
      type: type === 'down' ? 'mousePressed' : type === 'up' ? 'mouseReleased' : 'mouseMoved',
      button: type === 'move' && !held ? 'none' : button,
      buttons: held,
      x,
      y,
      modifiers,
      clickCount: type === 'move' ? 0 : input.clicks === 3 ? 3 : input.clicks === 2 ? 2 : 1,
    })
  }
  return { dispatch, release }
}

// Dedicated page stream. The inspector may disconnect, reload or remain closed
// without affecting the view or the Puppeteer session used by the template.
export function pageView(page: Page, log: Emit) {
  let active: WebSocket | undefined
  let dispose: (() => void) | undefined

  async function start(socket: WebSocket) {
    const session = await page.createCDPSession()
    if (active !== socket || socket.readyState !== WebSocket.OPEN) return session.detach()
    const input = pageInput(session)
    let stopped = false
    let shown = false
    let fallback: NodeJS.Timeout | undefined
    function stop() {
      if (stopped) return
      stopped = true
      clearTimeout(fallback)
      input.release()
      void session.detach().catch(() => {})
    }
    dispose = stop
    socket.once('close', stop)
    socket.on('message', (data, binary) => {
      if (stopped || active !== socket || binary) return
      try {
        void input.dispatch(JSON.parse(data.toString()))?.catch(() => {})
      } catch {
        socket.terminate()
      }
    })
    session.on('Page.screencastFrame', ({ data, sessionId }) => {
      if (stopped || socket.readyState !== WebSocket.OPEN) return
      shown = true
      // Chromium limits outstanding frames. Acknowledge after sending to keep
      // slow local connections from accumulating stale screenshots.
      socket.send(Buffer.from(data, 'base64'), () => {
        if (!stopped) void session.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
      })
    })
    await session.send('Page.startScreencast', { format: 'jpeg', quality: 90, everyNthFrame: 1 })
    if (stopped || shown) return
    // A static page can be between paints on the initial connection.
    fallback = setTimeout(async () => {
      if (stopped || shown) return
      const frame = await session
        .send('Page.captureScreenshot', { format: 'jpeg', quality: 90 })
        .catch(() => null)
      if (!shown && !stopped && frame && socket.readyState === WebSocket.OPEN)
        socket.send(Buffer.from(frame.data, 'base64'))
    }, 300)
  }
  function close() {
    dispose?.()
    active?.terminate()
    active = undefined
  }
  return {
    connected: () => active?.readyState === WebSocket.OPEN,
    connect(socket: WebSocket) {
      close()
      active = socket
      void start(socket).catch((error) => {
        if (socket !== active || socket.readyState !== WebSocket.OPEN) return
        log('网页画面连接失败 · ' + loginError(error), 'WARN')
        socket.terminate()
      })
    },
    close,
  }
}
