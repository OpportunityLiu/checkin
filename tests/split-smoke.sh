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
docker stop "$worker" >/dev/null
expect_worker offline
echo "PASS: Web tracks the separate Worker over shared data, only Web listens on port 3000"
