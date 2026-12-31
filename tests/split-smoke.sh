#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
image="${1:-checkin:local}"
web=
worker=
cleanup() {
  result=$?
  if [ "$result" -ne 0 ]; then
    for id in "$worker" "$web"; do
      [ -z "$id" ] || docker logs "$id" >&2 || true
    done
  fi
  if [ -n "$worker" ]; then docker rm -f "$worker" >/dev/null || result=1; fi
  if [ -n "$web" ]; then docker rm -fv "$web" >/dev/null || result=1; fi
  exit "$result"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

expect_worker() {
  docker exec "$web" node --input-type=module -e '
    import { setTimeout as delay } from "node:timers/promises"
    const expected = process.argv[1] === "online"
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetch("http://127.0.0.1:3000/api/state?summary=1", { signal: AbortSignal.timeout(5000) })
        if (!res.ok) throw new Error("State endpoint returned HTTP " + res.status)
        if ((await res.json()).workerOnline === expected) process.exit(0)
      } catch (error) {
        if (error.cause?.code !== "ECONNREFUSED") throw error
      }
      await delay(200)
    }
    throw new Error("Expected Worker to be " + process.argv[1])
  ' "$1"
}

# Separate loopbacks, no host ports. Only a fresh anonymous /data volume is shared.
web=$(docker run -d --pull never --network none --volume /data --cap-drop ALL \
  --security-opt no-new-privileges:true "$image" web)
expect_worker offline
worker=$(docker run -d --pull never --network none --volumes-from "$web" --shm-size 512m \
  --cap-drop ALL --cap-add SYS_CHROOT --security-opt no-new-privileges:true \
  --security-opt "seccomp=$PWD/deploy/chromium-seccomp.json" "$image" worker)
expect_worker online
docker exec "$worker" node -e '
  const socket = require("node:net").connect(3000, "127.0.0.1")
  socket.on("connect", () => { throw new Error("Worker unexpectedly listens on port 3000") })
  socket.on("error", error => { if (error.code !== "ECONNREFUSED") throw error })
'
# Only the worker can reach this fixture. Both channels must inspect the same page.
docker exec -d "$worker" node -e '
  require("node:http").createServer((_, res) => res.end("<title>split-test</title>")).listen(18879, "127.0.0.1")
'
docker exec -i "$web" node --input-type=module <<'NODE'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'

const origin = 'http://127.0.0.1:3000'
async function api(path, body) {
  const r = await fetch(origin + '/api/' + path, body && {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  assert.ok(r.ok, path + ' HTTP ' + r.status)
  return r.json()
}
const template = await api('templates', {
  name: 'split', url: 'http://127.0.0.1:18879/', script: "throw Error('must not run')",
})
const task = await api('tasks', {
  name: 'split', templateId: template.id, enabled: false, screenshot: false, variables: {},
  schedule: { points: [{ time: '08:00', sigma: 0, tau: 0, before: 0, after: 0 }] },
})
const { run, token } = await api('tasks/' + task.id + '/login', {})
async function waitForRun(check) {
  for (let i = 0; i < 100; i++) {
    const current = await api('runs/' + run.id)
    if (check(current)) return current
    await delay(200)
  }
  throw Error('Manual operation did not reach expected state')
}
await waitForRun(r => r.loginReady && r.logs.some(line => line.message.includes('HTTP 200')))
async function exchange(channel, request, match) {
  const url = 'ws://127.0.0.1:3000/api/runs/' + run.id + '/' + channel
  const socket = new WebSocket(url, channel === 'desktop' ? 'binary' : [], { origin })
  try {
    return await new Promise((resolve, reject) => {
      socket.once('error', reject)
      socket.once('close', () => reject(Error(channel + ' disconnected')))
      socket.once('open', () => {
        socket.send(token)
        if (channel === 'devtools') socket.send(JSON.stringify(request))
      })
      socket.on('message', (raw, binary) => {
        if (channel === 'desktop') {
          assert.ok(binary && raw.length > 0)
          return resolve(raw)
        }
        const event = JSON.parse(raw)
        if (event.type === 'state' && request) {
          assert.ok(event.idleAt - event.now > 13 * 60000 && event.idleAt - event.now <= 15 * 60000)
          assert.ok(event.deadline - event.now > 58 * 60000 && event.deadline - event.now <= 60 * 60000)
          socket.send(JSON.stringify(request))
          request = null
        }
        if (match(event)) resolve(event)
      })
      AbortSignal.timeout(10000).onabort = () => reject(Error(channel + ' timed out'))
    })
  } finally {
    socket.terminate()
  }
}
await exchange('desktop')
const repl = await exchange('repl', {
  type: 'eval', id: 'fixture', mode: 'repl', trace: false,
  code: "await page.evaluate(() => document.title += '-live')",
}, e => e.type === 'output' && e.level === 'RESULT')
assert.match(repl.message, /split-test-live/)
const cdp = await exchange('devtools', {
  id: 1, method: 'Runtime.evaluate', params: { expression: 'document.title' },
}, e => e.id === 1)
assert.equal(cdp.result.result.value, 'split-test-live')
await api('runs/' + run.id + '/finish-login', { token })
assert.equal((await waitForRun(r => r.endedAt)).status, 'success')
console.log('PASS: CDP frames, REPL and DevTools share the same page across isolated Web and Worker')
NODE
docker stop "$worker" >/dev/null
expect_worker offline
echo "PASS: Web tracks the separate Worker over shared data, only Web listens on port 3000"
