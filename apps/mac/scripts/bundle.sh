#!/usr/bin/env bash
# Builds Loopin.app into apps/mac/build/ and ad-hoc signs it.
#
#   scripts/bundle.sh [debug|release]      (default: release)
#
# Web assets: the bundle's Contents/Resources/web/ is copied from
# $LOOPIN_WEB_DIR, else apps/mac/web/dist/ (`pnpm --filter @loopin/mac build`;
# `pnpm --filter @loopin/mac bundle` runs both). The directory must contain
# agent.html and popup.html at its root; everything else in it (ES modules,
# CSS, icons, page-runtime.js) is copied alongside and served from
# loopin://app/ with relative URLs.
#
# Agent tools (installed from the app's Loopin menu, see AgentToolsInstaller.swift): the `loopin`
# CLI as a standalone binary in Contents/Helpers/ (apps/cli `build:sea`, needs Node 25.5+), and
# the repository's skills/ in Contents/Resources/skills/.
set -euo pipefail

configuration="${1:-release}"
case "$configuration" in debug|release) ;; *) echo "usage: $0 [debug|release]" >&2; exit 64 ;; esac

mac_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
repo_dir="$(cd "$mac_dir/../.." && pwd)"
build_dir="$mac_dir/build"
app="$build_dir/Loopin.app"

web_dir="${LOOPIN_WEB_DIR:-$mac_dir/web/dist}"
for page in agent.html popup.html page-runtime.js; do
  [[ -f "$web_dir/$page" ]] || {
    echo "error: $web_dir/$page is missing; build the web assets with: pnpm --filter @loopin/mac build" >&2
    exit 1
  }
done

cli_binary="$(pnpm --dir "$repo_dir" --silent --filter @semistrict/loopin build:sea | tail -n 1)"
[[ -x "$cli_binary" ]] || { echo "error: the loopin CLI binary was not built" >&2; exit 1; }

swift build --package-path "$mac_dir" -c "$configuration"
binary="$(swift build --package-path "$mac_dir" -c "$configuration" --show-bin-path)/LoopinBrowser"

rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Helpers" "$app/Contents/Resources"
cp "$binary" "$app/Contents/MacOS/Loopin"
cp "$cli_binary" "$app/Contents/Helpers/loopin"
rsync -a --delete --exclude '.DS_Store' "$repo_dir/skills/" "$app/Contents/Resources/skills/"
cp "$mac_dir/Resources/Info.plist" "$app/Contents/Info.plist"
printf 'APPL????' > "$app/Contents/PkgInfo"
rsync -a --delete --exclude '.DS_Store' "$web_dir/" "$app/Contents/Resources/web/"

# App icon from the extension's artwork (read-only input).
icon_source="$repo_dir/apps/extension/assets/icon-512.png"
if [[ -f "$icon_source" ]]; then
  iconset="$build_dir/AppIcon.iconset"
  rm -rf "$iconset" && mkdir -p "$iconset"
  for size in 16 32 128 256 512; do
    sips -z "$size" "$size" "$icon_source" --out "$iconset/icon_${size}x${size}.png" >/dev/null
    double=$((size * 2))
    if (( double <= 512 )); then
      sips -z "$double" "$double" "$icon_source" --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null
    fi
  done
  cp "$icon_source" "$iconset/icon_512x512@2x.png"
  iconutil -c icns "$iconset" -o "$app/Contents/Resources/AppIcon.icns"
  rm -rf "$iconset"
fi

# Nested code first: the CLI (signed when built, re-signed here in place), then the app.
codesign --force --sign - --timestamp=none "$app/Contents/Helpers/loopin"
codesign --force --sign - --timestamp=none "$app"
codesign --verify --strict "$app"
"$app/Contents/Helpers/loopin" --version >/dev/null
echo "$app"
