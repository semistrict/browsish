#!/usr/bin/env bash
set -euo pipefail

# Install Node.js 24 and pnpm into workspace-local XDG_DATA_HOME / HOTBED_BIN.
v=24.22.3
case "$(uname -s)" in
  Linux)  os=linux ;;
  Darwin) os=darwin ;;
  *) echo "unsupported os: $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64)        arch=x64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) echo "unsupported arch: $(uname -m)" >&2; exit 1 ;;
esac

dir="${XDG_DATA_HOME:?}/node-v${v}-${os}-${arch}"
if [ ! -x "$dir/bin/node" ]; then
  rm -rf "$dir.part"
  mkdir -p "$dir.part"
  curl -sSfL "https://nodejs.org/dist/v${v}/node-v${v}-${os}-${arch}.tar.xz" \
    | tar -xJ -C "$dir.part" --strip-components=1
  rm -rf "$dir"
  mv "$dir.part" "$dir"
fi

mkdir -p "${HOTBED_BIN:?}"
for tool in node npm npx corepack; do
  ln -sf "$dir/bin/$tool" "$HOTBED_BIN/$tool"
done
COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack enable --install-directory "$HOTBED_BIN" pnpm
node --version
COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm --version
