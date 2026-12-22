#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

[ "$(./scripts/image-tag.sh refs/heads/main)" = latest ]
for tag in v1.2.3 2026.12.22 release-1.0_rc.2; do
  [ "$(./scripts/image-tag.sh "refs/tags/$tag")" = "$tag" ]
done

for ref in refs/heads/dev refs/tags/latest refs/tags/-x refs/tags/a/b refs/tags/a+b "refs/tags/$(printf '%0129d' 0)"; do
  if ./scripts/image-tag.sh "$ref" >/dev/null 2>&1; then
    echo "Unexpected image tag for $ref" >&2
    exit 1
  fi
done
echo 'PASS: only main publishes latest, valid Git tags keep their original names'
