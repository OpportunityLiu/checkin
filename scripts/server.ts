import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { createWebSocketStream, WebSocketServer } from 'ws'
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
const desktop = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 256 * 1024 })
server.on('upgrade', (req, socket, head) => {
  const match = /^\/api\/runs\/([1-9]\d*)\/desktop$/.exec(req.url || '')
  if (!match) {
    if (dev && req.url?.startsWith('/_next/') && nextUpgrades.emit('upgrade', req, socket, head)) return
    socket.destroy()
    return
  }
  const id = Number(match[1])
  const host = req.headers.host
  const configured = process.env.CHECKIN_ORIGIN
  const expected = configured ? new URL(configured).origin : 'http://' + host
  if (
    !host ||
    !Number.isSafeInteger(id) ||
    req.headers.origin !== expected ||
    (configured ? host !== new URL(configured).host : !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) ||
    req.headers['sec-fetch-site'] === 'cross-site' ||
    req.headers['sec-websocket-protocol'] !== 'binary'
  ) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    return
  }
  desktop.handleUpgrade(req, socket, head, (ws) => {
    ws.on('error', () => ws.terminate())
    const timer = setTimeout(() => ws.terminate(), 4500)
    ws.once('close', () => clearTimeout(timer))
    // No VNC data until the first text frame proves ownership of this running job.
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
      const local = createConnection(desktopSocket(store!.dir, id))
      const stream = createWebSocketStream(ws)
      const watchdog = setInterval(() => {
        if (!authorized()) ws.terminate()
      }, 1000)
      ws.once('close', () => {
        clearInterval(watchdog)
        local.destroy()
      })
      stream.on('error', () => local.destroy())
      local.on('error', () => ws.terminate())
      local.once('close', () => ws.terminate())
      stream.pipe(local).pipe(stream)
    })
  })
})
server.listen(port, hostname, () => console.log('Checkin web ready'))
