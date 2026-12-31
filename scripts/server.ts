import { createServer } from 'node:http'
import WebSocket, { WebSocketServer } from 'ws'
import next from 'next'
import { Store } from '../lib/store'
import { desktopSocket } from '../lib/desktop'

process.umask(0o077)
const container = process.argv.includes('--container')
const dev = process.argv.includes('--dev')
const hostname = container ? '0.0.0.0' : '127.0.0.1'
const port = container ? 3000 : 8924
// Route only Next's own upgrades to its handler. Login sockets never reach the app router.
const nextUpgrades = createServer()
const app = next({ dev, webpack: true, hostname, port, httpServer: nextUpgrades })
await app.prepare()
const handle = app.getRequestHandler()
const server = createServer((req, res) => {
  void handle(req, res).catch(() => {
    if (!res.headersSent) res.writeHead(500)
    res.end()
  })
})
let store: Store | undefined
// Keep protocol frames intact across the private Web/Worker socket. Do not
// forward the external request headers or the user's session token.
function forwardDebug(ws: WebSocket, path: string, channel: string, authorized: () => boolean) {
  const local = new WebSocket('ws+unix://' + path + ':/' + channel, {
    perMessageDeflate: false,
    maxPayload: 32 * 1024 * 1024,
    handshakeTimeout: 5000,
  })
  ws.pause()
  const pending: string[] = []
  const close = () => {
    if (ws.readyState < WebSocket.CLOSING) ws.terminate()
    if (local.readyState < WebSocket.CLOSING) local.terminate()
  }
  ws.once('close', close)
  local.once('error', close)
  local.once('close', (code) => {
    if (code === 4001 && ws.readyState === WebSocket.OPEN) ws.close(4001)
    else close()
  })
  ws.on('message', (message, binary) => {
    if (binary || local.bufferedAmount > 4 * 1024 * 1024 || !authorized()) return close()
    if (local.readyState === WebSocket.OPEN) local.send(message.toString())
    else if (pending.length < 64) pending.push(message.toString())
    else close()
  })
  local.on('open', () => {
    if (!authorized()) return close()
    for (const value of pending) local.send(value)
    pending.length = 0
    ws.resume()
  })
  local.on('message', (message) => {
    if (ws.bufferedAmount > 32 * 1024 * 1024) return close()
    if (ws.readyState === WebSocket.OPEN) ws.send(message, { binary: channel === 'desktop' })
  })
}

const desktop = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 512 * 1024 })
server.on('upgrade', (req, socket, head) => {
  const match = /^\/api\/runs\/([1-9]\d*)\/(desktop|repl|devtools)$/.exec(req.url || '')
  if (!match) {
    if (dev && req.url?.startsWith('/_next/') && nextUpgrades.emit('upgrade', req, socket, head)) return
    socket.destroy()
    return
  }
  const id = Number(match[1])
  const channel = match[2]
  const host = req.headers.host
  const configured = process.env.CHECKIN_ORIGIN
  const expected = configured ? new URL(configured).origin : 'http://' + host
  if (
    !host ||
    !Number.isSafeInteger(id) ||
    req.headers.origin !== expected ||
    (configured ? host !== new URL(configured).host : !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) ||
    req.headers['sec-fetch-site'] === 'cross-site' ||
    req.headers['sec-websocket-protocol'] !== (channel === 'desktop' ? 'binary' : undefined)
  ) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    return
  }
  desktop.handleUpgrade(req, socket, head, (ws) => {
    ws.on('error', () => ws.terminate())
    const timer = setTimeout(() => ws.terminate(), 4500)
    ws.once('close', () => clearTimeout(timer))
    // No data until the first text frame proves ownership of this running job.
    ws.once('message', (message, binary) => {
      clearTimeout(timer)
      if (binary || !Buffer.isBuffer(message) || message.length !== 64) return ws.terminate()
      const token = message.toString()
      const authorized = () => {
        try {
          return (store ??= new Store()).loginAuthorized(id, token)
        } catch {
          return false
        }
      }
      if (!authorized()) return ws.terminate()
      const path = desktopSocket(store!.dir, id)
      const watchdog = setInterval(() => {
        if (!authorized()) ws.terminate()
      }, 1000)
      ws.once('close', () => clearInterval(watchdog))
      forwardDebug(ws, path, channel, authorized)
    })
  })
})
server.listen(port, hostname, () => console.log('Checkin web ready'))
