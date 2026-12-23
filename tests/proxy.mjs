// Test-only loopback proxy for the disposable runtime container.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request as forward } from 'node:http'
import { createConnection } from 'node:net'

const target = { host: '127.0.0.1', port: 3000 }
const challenge = 'Basic realm="Checkin fixture"'
export const fixtureUser = { username: 'fixture', password: 'offline' }
export const authorization =
  'Basic ' + Buffer.from(fixtureUser.username + ':' + fixtureUser.password).toString('base64')

function authenticate(req) {
  if (req.headers.authorization !== authorization) return false
  // Consume the fixture credentials here. Preserve the public Host, Origin and If-Match.
  delete req.headers.authorization
  return true
}

export async function startTestProxy() {
  const upgrades = new Set()
  const server = createServer((req, res) => {
    if (!authenticate(req)) return res.writeHead(401, { 'WWW-Authenticate': challenge }).end()
    const upstream = forward(
      { ...target, method: req.method, path: req.url, headers: req.headers },
      (reply) => {
        res.writeHead(reply.statusCode, reply.headers)
        reply.on('error', () => res.destroy()).pipe(res)
      },
    )
    upstream.on('error', () => {
      if (res.headersSent) res.destroy()
      else res.writeHead(502).end()
    })
    res.on('close', () => upstream.destroy())
    req.pipe(upstream)
  })
  server.on('upgrade', (req, client, head) => {
    if (!authenticate(req)) {
      return client.end(
        `HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: ${challenge}\r\nConnection: close\r\n\r\n`,
      )
    }
    upgrades.add(req.url)
    const upstream = createConnection(target)
    const close = () => {
      upstream.destroy()
      client.destroy()
    }
    for (const socket of [client, upstream]) socket.on('error', close).on('close', close)
    // Relay the handshake, including any bytes read ahead, then tunnel both directions.
    const headers = Object.entries(req.headers).map(([name, value]) => name + ': ' + value)
    upstream.write([`${req.method} ${req.url} HTTP/1.1`, ...headers, '', ''].join('\r\n'))
    upstream.write(head)
    client.pipe(upstream).pipe(client)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const request = (path, options = {}) =>
    fetch(origin + path, {
      signal: AbortSignal.timeout(10000),
      ...options,
      headers: { ...options.headers, Authorization: authorization },
    })
  async function call(path, body) {
    const res = await request(
      '/api/' + path,
      body === undefined
        ? {}
        : {
            method: 'POST',
            headers: { Origin: origin, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          },
    )
    assert.ok(res.ok, path + ' HTTP ' + res.status)
    return res.json()
  }
  function close() {
    server.close()
    server.closeAllConnections()
  }
  return { origin, request, call, upgrades, close }
}
