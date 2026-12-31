#!/bin/sh
set -eu
umask 077

# Preserve explicit commands used by older deployments and offline tests.
case "${1:-all}" in
  all|web|worker) ;;
  *) exec "$@" ;;
esac
if [ "$#" -gt 1 ]; then
  echo "Expected one role: all, web or worker" >&2
  exit 64
fi

case "${1:-all}" in
  all) exec node scripts/start.mjs ;;
  web)
    unset CLOAKBROWSER_LICENSE_KEY
    exec node --import tsx scripts/server.ts --container
    ;;
  worker) exec node --import tsx worker/main.ts ;;
esac
