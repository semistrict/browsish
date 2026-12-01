#!/usr/bin/env bash
set -euo pipefail

# Reproducible Linux (x86_64 / arm64) build script for patched browsish-chromium `headless_shell`.
#
# Usage:
#   ./chromium/build_linux.sh [--jobs N]
#
# Prerequisites on Debian/Ubuntu:
#   - git, python3, curl, lsb-release, sudo (for install-build-deps.sh on first run)
#   - ~60 GB free disk space under vendor/chromium

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEPOT_TOOLS="${DEPOT_TOOLS:-$HOME/src/depot_tools}"
CHROMIUM_DIR="$ROOT/vendor/chromium"
SRC="$CHROMIUM_DIR/src"
OUT_DIR="out/BrowsishLinux"
JOBS=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --jobs|-j)
      JOBS="-j $2"
      shift 2
      ;;
    *)
      echo "Unknown arg: $1" >&2
      exit 2
      ;;
  esac
done

if [[ ! -d "$DEPOT_TOOLS" ]]; then
  echo "==> Cloning depot_tools into $DEPOT_TOOLS"
  mkdir -p "$(dirname "$DEPOT_TOOLS")"
  git clone --depth=1 https://chromium.googlesource.com/chromium/tools/depot_tools.git "$DEPOT_TOOLS"
fi
export PATH="$DEPOT_TOOLS:$PATH"

if [[ ! -d "$SRC" ]]; then
  echo "==> Fetching shallow Linux Chromium checkout into $CHROMIUM_DIR"
  mkdir -p "$CHROMIUM_DIR"
  (
    cd "$CHROMIUM_DIR"
    fetch --nohooks --no-history chromium
  )
  if [[ -f "$SRC/build/install-build-deps.sh" ]]; then
    echo "==> Installing Linux Chromium build dependencies"
    "$SRC/build/install-build-deps.sh" --no-prompt --no-chromeos-fonts --no-arm
  fi
  (
    cd "$SRC"
    gclient runhooks
  )
fi

echo "==> Applying surgical browsish capture hooks"
"$ROOT/chromium/apply_patch.sh"

echo "==> Generating GN build config ($OUT_DIR)"
mkdir -p "$SRC/$OUT_DIR"
cat > "$SRC/$OUT_DIR/args.gn" <<'GN'
import("//build/args/headless.gn")
is_debug = false
symbol_level = 0
blink_symbol_level = 0
v8_symbol_level = 0
is_component_build = false
use_siso = true
enable_nacl = false
proprietary_codecs = true
ffmpeg_branding = "Chrome"
GN

(
  cd "$SRC"
  gn gen "$OUT_DIR"
  echo "==> Building headless_shell"
  # shellcheck disable=SC2086
  autoninja $JOBS -C "$OUT_DIR" headless_shell
)

echo "==> Built Linux browsish-chromium: $SRC/$OUT_DIR/headless_shell"
