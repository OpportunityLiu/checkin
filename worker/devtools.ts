import type { CDPSession, Page, Protocol } from 'puppeteer-core'
import WebSocket from 'ws'

// A page debugger for trusted Checkin administrators. Never pass through the
// browser connection or let a request select another tab, profile or session.
const pageDomains = new Set([
  'Accessibility',
  'Animation',
  'Audits',
  'CSS',
  'Console',
  'Debugger',
  'DOM',
  'DOMDebugger',
  'DOMSnapshot',
  'DOMStorage',
  'Emulation',
  'HeapProfiler',
  'Inspector',
  'LayerTree',
  'Log',
  'Media',
  'Network',
  'Overlay',
  'Page',
  'Performance',
  'Profiler',
  'Runtime',
  'Schema',
  'Security',
  'WebAudio',
])

export function allowedCommand(method: string, params: Record<string, unknown>) {
  if ('browserContextId' in params || 'targetId' in params || 'sessionId' in params) return false
  if (method === 'Target.setAutoAttach' || method === 'Target.getTargetInfo') return true
  if (!pageDomains.has(method.split('.')[0])) return false
  return !/^(?:Security\.set|Page\.(?:setDownloadBehavior|close|crash)|DOM\.setFileInputFiles|Network\.(?:.*Cookies?|clearBrowserCache|setRequestInterception|continueInterceptedRequest))/.test(
    method,
  )
}

function send(socket: WebSocket, data: string) {
  if (socket.bufferedAmount > 32 * 1024 * 1024) return socket.terminate()
  if (socket.readyState === WebSocket.OPEN) socket.send(data)
}

type Packet = { id: number; method: string; params?: Record<string, unknown>; sessionId?: string }

// One page session starts before navigation. Only buffer Network events until
// the lazy inspector has enabled its Network domain, never reissue a request.
async function pageDebugger(page: Page) {
  const root = await page.createCDPSession()
  const children = new Map<string, CDPSession>()
  let client: WebSocket | undefined
  let live = false
  const backlog: string[] = []
  let bytes = 0

  function observe(session: CDPSession, sessionId?: string) {
    session.on('*', (name, event) => {
      if (typeof name !== 'string' || !name.includes('.')) return
      if (name === 'Target.attachedToTarget') {
        const { sessionId: id, targetInfo } = event as Protocol.Target.AttachedToTargetEvent
        const child = session.connection()?.session(id)
        if (!child || !['worker', 'iframe'].includes(targetInfo.type)) return
        children.set(id, child)
        observe(child, id)
      }
      if (name === 'Target.detachedFromTarget') {
        const id = (event as Protocol.Target.DetachedFromTargetEvent).sessionId
        if (!children.delete(id)) return
      }
      const data = JSON.stringify({ method: name, params: event, sessionId })
      if (!live && !sessionId && name.startsWith('Network.')) {
        if (backlog.length < 2048 && bytes + data.length < 4 * 1024 * 1024) {
          bytes += data.length
          backlog.push(data)
        }
      } else if (client) send(client, data)
    })
  }

  function dispose() {
    client = undefined
    children.clear()
    backlog.length = 0
    void root.detach().catch(() => {})
  }
  observe(root)
  try {
    await root.send('Network.enable', {}, { timeout: 3000 })
  } catch (error) {
    dispose()
    throw error
  }

  async function request(socket: WebSocket, { id, method, params = {}, sessionId }: Packet) {
    if (!Number.isSafeInteger(id) || typeof method !== 'string' || !params || typeof params !== 'object')
      return socket.terminate()
    const target = sessionId === undefined ? root : children.get(sessionId)
    if (!target || !allowedCommand(method, params)) {
      send(
        socket,
        JSON.stringify({
          id,
          sessionId,
          error: { code: -32601, message: 'Command unavailable in this page session' },
        }),
      )
      return
    }
    if (method === 'Target.setAutoAttach') {
      params = {
        autoAttach: !!params.autoAttach,
        waitForDebuggerOnStart: false,
        flatten: true,
        filter: [{ type: 'iframe' }, { type: 'worker' }],
      }
    }
    try {
      const result = await target.send(method as Parameters<CDPSession['send']>[0], params as never)
      if (!sessionId && method === 'Network.enable' && !live) {
        live = true
        for (const data of backlog) send(socket, data)
        backlog.length = 0
      }
      send(socket, JSON.stringify({ id, sessionId, result: result ?? {} }))
    } catch (error) {
      send(
        socket,
        JSON.stringify({
          id,
          sessionId,
          error: {
            code: -32000,
            message: (error as { originalMessage?: string }).originalMessage ?? 'Page command failed',
          },
        }),
      )
    }
  }

  return {
    dispose,
    attach(socket: WebSocket) {
      client = socket
      socket.once('close', dispose)
      socket.on('message', (data) => {
        try {
          void request(socket, JSON.parse(data.toString())).catch(() => socket.terminate())
        } catch {
          socket.terminate()
        }
      })
    },
  }
}

function connectInspector(page: Page, timeout: number) {
  return new Promise<Awaited<ReturnType<typeof pageDebugger>>>((resolve, reject) => {
    let expired = false
    const timer = setTimeout(() => {
      expired = true
      reject(new Error('DevTools connection timed out'))
    }, timeout)
    void pageDebugger(page).then(
      (debuggerSession) => {
        clearTimeout(timer)
        if (expired) debuggerSession.dispose()
        else resolve(debuggerSession)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

export function prepareInspector(page: Page) {
  let pending: ReturnType<typeof pageDebugger> | undefined = connectInspector(page, 1000)
  const ready = pending.catch((error) => {
    pending = undefined
    throw error
  })
  let active: WebSocket | undefined
  return {
    ready,
    connect(socket: WebSocket) {
      active?.terminate()
      active = socket
      socket.pause()
      const next = pending ?? connectInspector(page, 5000)
      pending = undefined
      void next.then(
        (instance) => {
          if (socket.readyState !== WebSocket.OPEN) return instance.dispose()
          instance.attach(socket)
          socket.resume()
        },
        () => socket.terminate(),
      )
    },
    close() {
      active?.terminate()
      void pending?.then(
        (instance) => instance.dispose(),
        () => {},
      )
    },
  }
}
