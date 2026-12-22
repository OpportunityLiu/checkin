#!/bin/sh
# Use the exact Git tag. Never normalize two refs into the same image tag.
set -eu
export LC_ALL=C
case "$1" in
  refs/heads/main) echo latest ;;
  refs/tags/*)
    tag=${1#refs/tags/}
    case "$tag" in
      ''|latest|[.-]*|*[!a-zA-Z0-9_.-]*)
        echo 'Invalid image tag or reserved name (latest).' >&2
        exit 1 ;;
    esac
    if [ "${#tag}" -gt 128 ]; then
      echo 'Docker tags are limited to 128 characters.' >&2
      exit 1
    fi
    printf '%s\n' "$tag" ;;
  *) echo 'This ref has no release tag.' >&2; exit 1 ;;
esac
