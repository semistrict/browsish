#!/usr/bin/env bash
set -euo pipefail

# Install Node.js 26 and the pnpm that package.json pins into workspace-local XDG_DATA_HOME / HOTBED_BIN.
v=26.15.1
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
for tool in node npm npx; do
  ln -sf "$dir/bin/$tool" "$HOTBED_BIN/$tool"
done
# From npm: Node.js no longer comes with corepack.
"$dir/bin/npm" install --global --prefix "$dir" "$(node -p 'require("./package.json").packageManager')"
ln -sf "$dir/bin/pnpm" "$HOTBED_BIN/pnpm"
node --version
pnpm --version
