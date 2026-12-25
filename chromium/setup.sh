#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=chromium/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

OUT_DIR="${BROWSISH_OUT_DIR:-out/Browsish}"

echo "==> Using Chromium workspace: $CHROOT"
"$ROOT/chromium/sync.sh"
"$ROOT/chromium/apply_patch.sh"

use_depot_tools
cd "$SRC"
mkdir -p "$OUT_DIR"

{
  cat <<'GN'
is_debug = false
dcheck_always_on = false
is_component_build = true
symbol_level = 0
blink_symbol_level = 0
v8_symbol_level = 0
enable_widevine = false
proprietary_codecs = true
ffmpeg_branding = "Chrome"
angle_enable_metal = false
GN
  if [ -n "$CC_WRAPPER" ]; then
    echo "cc_wrapper = \"$CC_WRAPPER\""
    # ccache/sccache cannot cache Chromium's Clang C++ modules (-fmodules) or PCHs.
    echo "use_clang_modules = false"
    echo "enable_precompiled_headers = false"
  fi
} > "$OUT_DIR/args.gn"

if [ "$CC_WRAPPER" = "ccache" ]; then
  export CCACHE_SLOPPINESS="${CCACHE_SLOPPINESS:-time_macros,include_file_mtime,include_file_ctime}"
  export CCACHE_BASEDIR="${CCACHE_BASEDIR:-$SRC}"
  echo "==> Compiler cache: ccache (CCACHE_BASEDIR=$CCACHE_BASEDIR)"
elif [ -n "$CC_WRAPPER" ]; then
  echo "==> Compiler cache: $CC_WRAPPER"
fi

echo "==> Running gn gen $OUT_DIR"
gn gen "$OUT_DIR"

JOBS="${BROWSISH_JOBS:-6}"
echo "==> Building headless_shell with -j $JOBS (set BROWSISH_JOBS to override)"
nice -n 10 autoninja -j "$JOBS" -C "$OUT_DIR" headless_shell

echo "==> Done! Binary at $SRC/$OUT_DIR/headless_shell"
