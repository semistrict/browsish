#!/usr/bin/env bash
set -euo pipefail

# Reproducible Linux (x86_64) bootstrap + single-binary `browsish` build script.
#
# Brings Chromium to the pinned version with its build prerequisites (`chromium/sync.sh`), and
# delegates to `chromium/build_single_binary.sh` to produce a standalone zero-sidecar `browsish`
# binary at `target/release/browsish`.
#
# Usage:
#   ./chromium/build_linux.sh [--chrome] [--jobs N] [--component] [--gn-only] [--skip-client]

# shellcheck source=chromium/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
FORWARD_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --jobs|-j)
      export BROWSISH_JOBS="$2"
      shift 2
      ;;
    --chrome|--component|--gn-only|--skip-client)
      FORWARD_ARGS+=("$1")
      shift
      ;;
    -h|--help)
      sed -n '3,13p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown arg: $1" >&2
      exit 2
      ;;
  esac
done

"$ROOT/chromium/sync.sh"

echo "==> Building Linux single-binary browsish"
exec "$ROOT/chromium/build_single_binary.sh" "${FORWARD_ARGS[@]}"
