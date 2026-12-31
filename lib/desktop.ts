import { createConnection } from 'node:net'
import { join } from 'node:path'

// Private to this Checkin installation. The Web and Worker share this socket through the local data volume.
export function desktopSocket(dir: string, runId: number) {
  return join(dir, 'desktop-' + runId + '.sock')
}

export function pasteSocket(desktop: string) {
  return desktop + '.paste.sock'
}

// One user gesture per connection. The payload never goes through the run queue.
export function pasteText(dir: string, id: number, text: string) {
  return new Promise<'ok' | 'focus' | 'unavailable'>((resolve) => {
    const socket = createConnection(pasteSocket(desktopSocket(dir, id)))
    socket.setTimeout(3000, () => socket.destroy())
    socket.once('connect', () => socket.end(text))
    socket.once('error', () => socket.destroy())
    socket.once('close', () => resolve('unavailable'))
    socket.once('data', (reply) => {
      if (reply[0] === 1) resolve('ok')
      if (reply[0] === 2) resolve('focus')
      socket.destroy()
    })
  })
}
