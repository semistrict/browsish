#!/usr/bin/env bash
set -euo pipefail

# Reproducible Linux (x86_64) bootstrap + single-binary `browsish` build script.
#
# Fetches shallow Chromium into `vendor/chromium` (if absent), installs Debian/Ubuntu
# build prerequisites, runs `gclient runhooks`, and delegates to
# `chromium/build_single_binary.sh` to produce a standalone zero-sidecar `browsish`
# binary at `target/release/browsish`.
#
# Usage:
#   ./chromium/build_linux.sh [--chrome] [--jobs N] [--component] [--gn-only] [--skip-client]

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CHROOT="${BROWSISH_CHROMIUM_DIR:-$ROOT/vendor/chromium}"
DEPOT="$CHROOT/depot_tools"
SRC="$CHROOT/src"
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

mkdir -p "$CHROOT"

if [[ ! -d "$DEPOT/.git" ]]; then
  echo "==> Cloning depot_tools into $DEPOT"
  git clone --depth=1 https://chromium.googlesource.com/chromium/tools/depot_tools.git "$DEPOT"
fi

export PATH="$DEPOT:$PATH"
export DEPOT_TOOLS_METRICS=0

if [[ ! -d "$SRC/.git" ]]; then
  echo "==> Fetching shallow Linux Chromium checkout into $CHROOT (~20-25 GB)"
  (
    cd "$CHROOT"
    fetch --nohooks --no-history chromium
  )
fi

if [[ ! -f "$CHROOT/.deps_done" && -f "$SRC/build/install-build-deps.sh" ]]; then
  if command -v apt-get >/dev/null 2>&1; then
    echo "==> Installing Linux Chromium build dependencies"
    if [[ "$(id -u)" -eq 0 ]]; then
      if "$SRC/build/install-build-deps.sh" --no-prompt --no-chromeos-fonts --no-arm --no-nacl; then
        touch "$CHROOT/.deps_done"
      else
        echo "warning: install-build-deps.sh exited non-zero; continuing without stamping .deps_done" >&2
      fi
    elif sudo -n true 2>/dev/null; then
      if sudo "$SRC/build/install-build-deps.sh" --no-prompt --no-chromeos-fonts --no-arm --no-nacl; then
        touch "$CHROOT/.deps_done"
      else
        echo "warning: install-build-deps.sh exited non-zero; continuing without stamping .deps_done" >&2
      fi
    else
      echo "warning: cannot run install-build-deps.sh without passwordless sudo; assuming packages installed" >&2
    fi
  fi
fi

if [[ ! -f "$CHROOT/.hooks_done" ]]; then
  echo "==> Running gclient runhooks in $SRC"
  (
    cd "$SRC"
    gclient runhooks
  )
  touch "$CHROOT/.hooks_done"
fi

echo "==> Building Linux single-binary browsish"
BROWSISH_CHROMIUM_DIR="$CHROOT" exec "$ROOT/chromium/build_single_binary.sh" "${FORWARD_ARGS[@]}"
