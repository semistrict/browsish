#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

resolve_chromium_dir() {
  if [ -n "${BROWSISH_CHROMIUM_DIR:-}" ]; then
    printf '%s\n' "$BROWSISH_CHROMIUM_DIR"
    return
  fi
  if [ -d "$ROOT/vendor/chromium/src" ]; then
    printf '%s\n' "$ROOT/vendor/chromium"
    return
  fi
  local common_git
  if common_git="$(git -C "$ROOT" rev-parse --git-common-dir 2>/dev/null)"; then
    local main_root
    main_root="$(cd "$ROOT" && cd "$common_git/.." && pwd)"
    if [ -d "$main_root/vendor/chromium/src" ]; then
      printf '%s\n' "$main_root/vendor/chromium"
      return
    fi
  fi
  printf '%s\n' "$ROOT/vendor/chromium"
}

resolve_cc_wrapper() {
  if [ "${BROWSISH_CC_WRAPPER:-}" = "none" ]; then
    return
  fi
  if [ -n "${BROWSISH_CC_WRAPPER:-}" ]; then
    printf '%s\n' "$BROWSISH_CC_WRAPPER"
    return
  fi
  if command -v ccache >/dev/null 2>&1; then
    printf 'ccache\n'
  elif command -v sccache >/dev/null 2>&1; then
    printf 'sccache\n'
  fi
}

CHROOT="$(resolve_chromium_dir)"
DEPOT="$CHROOT/depot_tools"
SRC="$CHROOT/src"
OUT_DIR="${BROWSISH_OUT_DIR:-out/Browsish}"
CC_WRAPPER="$(resolve_cc_wrapper || true)"

echo "==> Using Chromium workspace: $CHROOT"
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

BROWSISH_CHROMIUM_DIR="$CHROOT" "$ROOT/chromium/apply_patch.sh"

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
