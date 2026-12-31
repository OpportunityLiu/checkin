#!/bin/sh
# Run only against an already built image. No published ports or real accounts.
set -eu
cd "$(dirname "$0")/.."
image="${1:-checkin:local}"
./tests/image-tags.sh
# Keep CI independent of private license keys. Only the disposable test layer
# adds Debian Chromium. The original image is the one published by CI.
docker run --rm --network none "$image" node --input-type=module -e '
  import assert from "node:assert/strict"
  import { binaryInfo } from "cloakbrowser"
  assert.equal(binaryInfo().installed, false)
  assert.equal(process.env.CLOAKBROWSER_LICENSE_KEY, undefined)
  assert.equal(binaryInfo().platform, "linux-" + process.arch)
'
image=$(docker build -q --build-arg "CHECKIN_IMAGE=$image" - <<'EOF'
ARG CHECKIN_IMAGE
FROM ${CHECKIN_IMAGE}
USER root
RUN apt-get update && apt-get install -y --no-install-recommends chromium chromium-l10n && rm -rf /var/lib/apt/lists/*
ENV CHECKIN_BROWSER_PATH=/usr/lib/chromium/chromium
USER node
EOF
)
./tests/split-smoke.sh "$image"
run_checkin_test() {
  docker run --rm --network none --shm-size 512m \
    --cap-drop ALL --cap-add SYS_CHROOT \
    --security-opt no-new-privileges:true \
    --security-opt "seccomp=$PWD/deploy/chromium-seccomp.json" \
    "$@"
}
# Mount only the files used by each suite. Local site fixtures stay on the host.
set --
for file in tests/*.test.ts tests/schema.ts examples/basic.js; do
  set -- "$@" --mount "type=bind,source=$PWD/$file,target=/app/$file,readonly"
done
run_checkin_test "$@" -e CHECKIN_BROWSER_TEST=1 "$image" \
  node --import tsx --test --test-concurrency=1 tests/*.test.ts
set -- --mount "type=bind,source=$PWD/tests/proxy.mjs,target=/app/tests/proxy.mjs,readonly"
if [ -n "${CHECKIN_PREVIEW_DIR:-}" ]; then
  set -- "$@" --mount "type=bind,source=$CHECKIN_PREVIEW_DIR,target=/preview" -e CHECKIN_PREVIEW_DIR=/preview
fi
for file in tests/smoke.mjs tests/login-smoke.mjs; do
  run_checkin_test "$@" --mount "type=bind,source=$PWD/$file,target=/app/$file,readonly" \
    "$image" node "$file"
done
