import { once } from 'node:events'
import { createServer } from 'node:http'
import type { Page } from 'puppeteer-core'
import WebSocket, { WebSocketServer } from 'ws'
import { idleTimeout, type OperationCommand, type OperationEvent } from '../lib/operation'
import { prepareInspector } from './devtools'
import { pageView } from './page-view'
import { loginError } from './login-page'
import type { Emit } from './logging'
import { createRepl } from './repl'

type Output = Extract<OperationEvent, { type: 'output' }>
export type OperationHooks = {
  deadline: number
  variables: () => Promise<Record<string, string>>
  activity: (idleAt: number) => void
  executing: (running: boolean) => void
}

export async function openOperation(page: Page, url: URL, desktop: string, hooks: OperationHooks, log: Emit) {
  const server = createServer((_, res) => res.writeHead(404).end())
  const channels = new WebSocketServer({ server, perMessageDeflate: false, maxPayload: 512 * 1024 })
  const inspector = prepareInspector(page)
  const view = pageView(page, log)
  let repl: Awaited<ReturnType<typeof createRepl>> | undefined
  let consoleSocket: WebSocket | undefined
  let busy = false
  let closed = false
  let idleAt = Date.now() + idleTimeout
  const executed = new Set<string>()

  function send(event: OperationEvent) {
    const socket = consoleSocket
    if (!socket || socket.readyState !== WebSocket.OPEN) return
    if (socket.bufferedAmount > 16 * 1024 * 1024) return socket.terminate()
    socket.send(JSON.stringify(event))
  }
  function state() {
    send({ type: 'state', now: Date.now(), deadline: hooks.deadline, idleAt, busy })
  }
  function output(level: Output['level'], message: string) {
    send({ type: 'output', level, message })
  }
  function activity() {
    idleAt = Date.now() + idleTimeout
    hooks.activity(idleAt)
  }

  async function execute(command: OperationCommand) {
    if (command.type === 'activity') {
      activity()
      state()
      return
    }
    if (busy) return output('WARN', '已有操作正在执行')
    busy = true
    activity()
    hooks.executing(true)
    state()
    try {
      if (command.type === 'reset') {
        repl?.dispose()
        repl = undefined
        send({ type: 'reset' })
      } else if (command.type === 'reload' || command.type === 'home') {
        const options = { waitUntil: 'domcontentloaded' as const, timeout: 60_000 }
        const response =
          command.type === 'reload' ? await page.reload(options) : await page.goto(url.href, options)
        output('INFO', '页面已刷新' + (response ? ' · HTTP ' + response.status() : ''))
      } else if (command.type === 'eval') {
        const { mode, code, trace, id } = command
        if (
          typeof id !== 'string' ||
          !id ||
          id.length > 128 ||
          typeof code !== 'string' ||
          !code.trim() ||
          !['repl', 'script'].includes(mode) ||
          typeof trace !== 'boolean'
        )
          return output('ERROR', '无效的调试指令')
        if (executed.has(id)) return output('WARN', '已忽略重复命令')
        executed.add(id)
        if (!repl) {
          const variables = await hooks.variables()
          if (closed) return
          repl = await createRepl(page, url, variables, output)
          if (closed) return repl.dispose()
        }
        try {
          output('RESULT', await repl.evaluate(code, mode, trace))
        } catch (error) {
          // Only evaluate's already-redacted errors may reach the viewer.
          output('ERROR', error instanceof Error ? error.message : '执行失败')
        }
      } else output('ERROR', '未知的调试指令')
    } catch (error) {
      output('ERROR', '操作失败 · ' + loginError(error))
    } finally {
      busy = false
      hooks.executing(false)
      state()
    }
  }

  channels.on('connection', (socket, req) => {
    socket.on('error', () => socket.terminate())
    if (closed) return socket.terminate()
    if (req.url === '/desktop') return view.connect(socket)
    if (req.url === '/devtools') return inspector.connect(socket)
    if (req.url !== '/repl') return socket.terminate()
    consoleSocket?.close(4001, 'Replaced')
    consoleSocket = socket
    state()
    socket.on('message', (data) => {
      if (closed || socket !== consoleSocket) return
      try {
        const command = JSON.parse(data.toString())
        if (!command || typeof command.type !== 'string') return socket.terminate()
        void execute(command).catch(() => socket.terminate())
      } catch {
        socket.terminate()
      }
    })
  })
  function close() {
    if (closed) return
    closed = true
    for (const socket of channels.clients) socket.terminate()
    channels.close()
    if (server.listening) server.close()
    inspector.close()
    view.close()
    repl?.dispose()
  }
  try {
    const capture = inspector.ready.catch(() => log('无法预先记录网络请求，打开 DevTools 时可重连', 'WARN'))
    server.listen(desktop)
    await once(server, 'listening')
    activity()
    return { close, capture, connected: view.connected }
  } catch (error) {
    close()
    throw error
  }
}
