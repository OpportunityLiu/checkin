#!/bin/sh
# Run only against an already built image. No published ports or real accounts.
set -eu
cd "$(dirname "$0")/.."
image="${1:-checkin:local}"
./tests/image-tags.sh
run_checkin_test() {
  docker run --rm --network none --shm-size 512m \
    --cap-drop ALL --cap-add SYS_CHROOT \
    --security-opt no-new-privileges:true \
    --security-opt "seccomp=$PWD/deploy/chromium-seccomp.json" \
    "$@"
}
run_checkin_test --mount "type=bind,source=$PWD/tests,target=/app/tests,readonly" \
  --mount "type=bind,source=$PWD/examples,target=/app/examples,readonly" \
  -e CHECKIN_BROWSER_TEST=1 "$image" \
  node --import tsx --test --test-concurrency=1 tests/*.test.ts
set --
if [ -n "${CHECKIN_PREVIEW_DIR:-}" ]; then
  set -- --mount "type=bind,source=$CHECKIN_PREVIEW_DIR,target=/preview" -e CHECKIN_PREVIEW_DIR=/preview
fi
if [ -n "${CHECKIN_TEST_CADDY:-}" ]; then
  set -- "$@" --mount "type=bind,source=$CHECKIN_TEST_CADDY,target=/tmp/caddy,readonly" \
    --mount "type=bind,source=$PWD/deploy/checkin.caddy.example,target=/tmp/site.caddy,readonly" \
    -e CHECKIN_TEST_CADDY=1
fi
run_checkin_test -i "$@" "$image" node --input-type=module < tests/smoke.mjs
run_checkin_test -i "$@" "$image" node --input-type=module < tests/login-smoke.mjs
