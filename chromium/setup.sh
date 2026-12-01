#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CHROOT="$ROOT/vendor/chromium"
DEPOT="$CHROOT/depot_tools"
SRC="$CHROOT/src"
OUT_DIR="out/Browsish"

mkdir -p "$CHROOT"

if [ ! -d "$DEPOT/.git" ]; then
  echo "==> Cloning depot_tools into $DEPOT"
  git clone --depth=1 https://chromium.googlesource.com/chromium/tools/depot_tools.git "$DEPOT"
fi

export PATH="$DEPOT:$PATH"
export DEPOT_TOOLS_METRICS=0

if [ ! -d "$SRC/.git" ]; then
  echo "==> Fetching shallow Chromium source into $CHROOT (this downloads ~20-25 GB)"
  cd "$CHROOT"
  fetch --no-history chromium
  touch "$CHROOT/.hooks_done"
elif [ ! -f "$CHROOT/.hooks_done" ]; then
  echo "==> Running gclient runhooks in $CHROOT"
  cd "$CHROOT"
  gclient runhooks
  touch "$CHROOT/.hooks_done"
fi

cd "$SRC"
mkdir -p "$OUT_DIR"

cat > "$OUT_DIR/args.gn" <<'GN'
is_debug = false
dcheck_always_on = false
is_component_build = true
symbol_level = 0
blink_symbol_level = 0
v8_symbol_level = 0
enable_widevine = false
proprietary_codecs = false
angle_enable_metal = false
GN

echo "==> Running gn gen $OUT_DIR"
gn gen "$OUT_DIR"

JOBS="${BROWSISH_JOBS:-6}"
echo "==> Building headless_shell with -j $JOBS (set BROWSISH_JOBS to override)"
nice -n 10 autoninja -j "$JOBS" -C "$OUT_DIR" headless_shell

echo "==> Done! Binary at $SRC/$OUT_DIR/headless_shell"
