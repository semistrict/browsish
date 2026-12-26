#!/usr/bin/env bash
set -euo pipefail

# Copies Browsish C++ sources from chromium/browsish_capture/ into the Chromium
# checkout and applies all unified diffs in chromium/patches/*.patch.
#
# Idempotent: unchanged files are not rewritten (preserving Ninja mtimes), and patches
# that changed since they were last applied need no reset of the checkout.

# shellcheck source=chromium/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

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
for f in bvs_writer.h bvs_writer.cc bvs_fonts.h bvs_fonts.cc bvs_sk_canvas.h bvs_sk_canvas.cc \
  scene_capturer.h scene_capturer.cc text_caret.h text_caret.cc; do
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
copy_if_changed "$CAP_SRC/browsish_inspector_session.h" "$SRC/chrome/browser/browsish/browsish_inspector_session.h"
copy_if_changed "$CAP_SRC/browsish_inspector_session.cc" "$SRC/chrome/browser/browsish/browsish_inspector_session.cc"
copy_if_changed "$CAP_SRC/browsish_vault_extensions.h" "$SRC/chrome/browser/browsish/browsish_vault_extensions.h"
copy_if_changed "$CAP_SRC/browsish_vault_extensions.cc" "$SRC/chrome/browser/browsish/browsish_vault_extensions.cc"
copy_if_changed "$CAP_SRC/chrome_browser_main_extra_parts_browsish.h" "$SRC/chrome/browser/browsish/chrome_browser_main_extra_parts_browsish.h"
copy_if_changed "$CAP_SRC/chrome_browser_main_extra_parts_browsish.cc" "$SRC/chrome/browser/browsish/chrome_browser_main_extra_parts_browsish.cc"
copy_if_changed "$CAP_SRC/browsish_cursor_hook.h" "$SRC/content/public/browser/browsish_cursor_hook.h"

copy_if_changed "$CAP_SRC/browsish_text_caret.h" "$SRC/third_party/blink/renderer/core/editing/browsish_text_caret.h"
copy_if_changed "$CAP_SRC/browsish_text_caret.cc" "$SRC/third_party/blink/renderer/core/editing/browsish_text_caret.cc"

# Work out what every patched file should hold, from the pristine sources in Chromium's HEAD, in an
# index of only those files. What an earlier version of the patches left in the tree does not matter.
shopt -s nullglob
patches=("$PATCH_DIR"/*.patch)
if [ "${#patches[@]}" -eq 0 ]; then
  echo "error: no patch files found in $PATCH_DIR" >&2
  exit 1
fi

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
patched_files="$scratch/patched"
sed -n 's|^diff --git a/.* b/||p' "${patches[@]}" | sort -u >"$patched_files"

patched_git() {
  GIT_INDEX_FILE="$scratch/index" git -C "$SRC" "$@"
}
xargs git -C "$SRC" ls-tree HEAD -- <"$patched_files" | patched_git update-index --index-info
for patch in "${patches[@]}"; do
  patched_git apply --cached --whitespace=nowarn "$patch" || {
    echo "error: patch $(basename "$patch") does not apply to Chromium's HEAD in $SRC" >&2
    exit 1
  }
done

# Files an earlier version patched and this one does not go back to how Chromium has them. A tree
# patched before this list was kept is asked for its changes instead, which takes longer.
applied_list="$CHROOT/browsish_patched_files"
if [ -f "$applied_list" ]; then
  cp "$applied_list" "$scratch/applied"
else
  git -C "$SRC" diff --name-only | sort -u >"$scratch/applied"
fi
comm -13 "$patched_files" "$scratch/applied" | while IFS= read -r file; do
  git -C "$SRC" checkout HEAD -- "$file"
  echo "restored: $file"
done

while IFS= read -r file; do
  patched_git cat-file blob ":$file" >"$scratch/file"
  if ! cmp -s "$scratch/file" "$SRC/$file"; then
    copy_if_changed "$scratch/file" "$SRC/$file"
    echo "patched: $file"
  fi
done <"$patched_files"
cp "$patched_files" "$applied_list"

echo "==> browsish Chromium patches applied cleanly."
