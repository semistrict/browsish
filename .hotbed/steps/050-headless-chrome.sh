#!/usr/bin/env bash
set -euo pipefail

# Chrome for Testing, for end-to-end tests that drive the web client in a headless browser
# (tests/e2e/test_flight_recorder.mjs): `chrome` on PATH.
v=159.0.8154.112
[ "$(uname -s)" = "Linux" ] || exit 0

dir="${XDG_DATA_HOME:?}/chrome-for-testing"
bin="$dir/chrome/linux-$v/chrome-linux64/chrome"
if [ ! -x "$bin" ]; then
  pnpm dlx @puppeteer/browsers@3.3.3 install "chrome@$v" --path "$dir" >/dev/null
fi
# Chrome for Testing ships its Debian runtime requirements alongside the binary.
if ldd "$bin" | grep '=> not found'; then
  sudo apt-get update -qq
  sudo apt-get satisfy -y --no-install-recommends "$(paste -sd, "${bin%/*}/deb.deps")"
fi
mkdir -p "${HOTBED_BIN:?}"
ln -sf "$bin" "$HOTBED_BIN/chrome"
chrome --version
