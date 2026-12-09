#!/usr/bin/env bash
set -euo pipefail

# Copies Browsish C++ sources from chromium/browsish_capture/ into the Chromium
# checkout and applies all unified diffs in chromium/patches/*.patch.
#
# Idempotent: unchanged files are not rewritten (preserving Ninja mtimes) and
# already-applied patches are skipped cleanly.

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

CHROOT="$(resolve_chromium_dir)"
SRC="$CHROOT/src"
CAP_SRC="$ROOT/chromium/browsish_capture"
PATCH_DIR="$ROOT/chromium/patches"

if [ ! -d "$SRC/cc" ]; then
  echo "error: Chromium checkout not found at $SRC (set BROWSISH_CHROMIUM_DIR or run chromium/setup.sh)" >&2
  exit 1
fi

copy_if_changed() {
  local src_file="$1"
  local dst_file="$2"
  mkdir -p "$(dirname "$dst_file")"
  if [ ! -f "$dst_file" ] || ! cmp -s "$src_file" "$dst_file"; then
    cp "$src_file" "$dst_file"
  fi
}

echo "==> Applying browsish sources and patches into $SRC"

# Copy Browsish-owned files into Chromium's tree.
for f in bvs_writer.h bvs_writer.cc bvs_sk_canvas.h bvs_sk_canvas.cc scene_capturer.h scene_capturer.cc; do
  copy_if_changed "$CAP_SRC/$f" "$SRC/cc/browsish/$f"
done

copy_if_changed "$CAP_SRC/browsish_video_passthrough.h" "$SRC/media/base/browsish_video_passthrough.h"
copy_if_changed "$CAP_SRC/browsish_video_passthrough.cc" "$SRC/media/base/browsish_video_passthrough.cc"
copy_if_changed "$CAP_SRC/browsish_passthrough_video_decoder.h" "$SRC/media/filters/browsish_passthrough_video_decoder.h"
copy_if_changed "$CAP_SRC/browsish_passthrough_video_decoder.cc" "$SRC/media/filters/browsish_passthrough_video_decoder.cc"

copy_if_changed "$CAP_SRC/browsish_bvs.mojom" "$SRC/headless/lib/common/browsish_bvs.mojom"
copy_if_changed "$CAP_SRC/browsish_ffi.h" "$SRC/headless/lib/common/browsish_ffi.h"
copy_if_changed "$CAP_SRC/browsish_renderer_bridge.h" "$SRC/headless/lib/renderer/browsish_renderer_bridge.h"
copy_if_changed "$CAP_SRC/browsish_renderer_bridge.cc" "$SRC/headless/lib/renderer/browsish_renderer_bridge.cc"
copy_if_changed "$CAP_SRC/browsish_browser_host.h" "$SRC/headless/lib/browser/browsish_browser_host.h"
copy_if_changed "$CAP_SRC/browsish_browser_host.cc" "$SRC/headless/lib/browser/browsish_browser_host.cc"
copy_if_changed "$CAP_SRC/browsish_main.cc" "$SRC/headless/app/browsish_main.cc"

copy_if_changed "$CAP_SRC/browsish_chrome_host.h" "$SRC/chrome/browser/browsish/browsish_chrome_host.h"
copy_if_changed "$CAP_SRC/browsish_chrome_host.cc" "$SRC/chrome/browser/browsish/browsish_chrome_host.cc"
copy_if_changed "$CAP_SRC/browsish_extensions_host.h" "$SRC/chrome/browser/browsish/browsish_extensions_host.h"
copy_if_changed "$CAP_SRC/browsish_extensions_host.cc" "$SRC/chrome/browser/browsish/browsish_extensions_host.cc"
copy_if_changed "$CAP_SRC/browsish_session_seeder.h" "$SRC/chrome/browser/browsish/browsish_session_seeder.h"
copy_if_changed "$CAP_SRC/browsish_session_seeder.cc" "$SRC/chrome/browser/browsish/browsish_session_seeder.cc"
copy_if_changed "$CAP_SRC/browsish_site_lock.h" "$SRC/chrome/browser/browsish/browsish_site_lock.h"
copy_if_changed "$CAP_SRC/browsish_site_lock.cc" "$SRC/chrome/browser/browsish/browsish_site_lock.cc"
copy_if_changed "$CAP_SRC/chrome_browser_main_extra_parts_browsish.h" "$SRC/chrome/browser/browsish/chrome_browser_main_extra_parts_browsish.h"
copy_if_changed "$CAP_SRC/chrome_browser_main_extra_parts_browsish.cc" "$SRC/chrome/browser/browsish/chrome_browser_main_extra_parts_browsish.cc"
copy_if_changed "$CAP_SRC/browsish_cursor_hook.h" "$SRC/content/public/browser/browsish_cursor_hook.h"

# Apply numbered Chromium patches in order.
shopt -s nullglob
patches=("$PATCH_DIR"/*.patch)
if [ "${#patches[@]}" -eq 0 ]; then
  echo "error: no patch files found in $PATCH_DIR" >&2
  exit 1
fi

for patch in "${patches[@]}"; do
  name="$(basename "$patch")"
  if git -C "$SRC" apply --reverse --check --whitespace=nowarn "$patch" 2>/dev/null; then
    echo "already applied: $name"
  elif git -C "$SRC" apply --check --whitespace=nowarn "$patch" 2>/dev/null; then
    git -C "$SRC" apply --whitespace=nowarn "$patch"
    echo "applied: $name"
  else
    echo "error: patch $name failed to apply cleanly to $SRC" >&2
    echo "hint: if upgrading from older patches, reset upstream files first: git -C \"$SRC\" checkout -- ." >&2
    git -C "$SRC" apply --check --whitespace=nowarn "$patch"
    exit 1
  fi
done

echo "==> browsish Chromium patches applied cleanly."
