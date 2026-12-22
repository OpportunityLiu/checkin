import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Store } from '../lib/store'
import { executeRun } from './runner'

process.umask(0o077)
const owner = randomUUID()
const store = new Store()
const shutdown = new AbortController()
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => shutdown.abort())

store.acquire(owner)
let nextHeartbeat = 0
const heart = setInterval(() => {
  try {
    if (Date.now() >= nextHeartbeat) {
      store.heartbeat(owner)
      nextHeartbeat = Date.now() + 4000
    }
    store.scheduleDue()
  } catch {
    console.error('无法更新 Worker 租约')
    shutdown.abort()
  }
}, 800)
try {
  console.log('Checkin Worker ready · 模板运行日志已接入 stdout / stderr')
  store.scheduleDue()
  let cleanupAt = 0
  while (!shutdown.signal.aborted) {
    if (Date.now() >= cleanupAt) {
      store.clean()
      cleanupAt = Date.now() + 3600000
    }
    const run = store.claim(owner)
    if (run) await executeRun(store, run, shutdown.signal)
    else await delay(800)
  }
} finally {
  clearInterval(heart)
  store.release(owner)
  store.db.close()
}
