#!/usr/bin/env bash
set -euo pipefail

# Chrome for Testing, for end-to-end tests that drive the web client in a headless browser
# (tests/e2e/test_flight_recorder.mjs): `chrome` on PATH.
v=159.0.8154.59
[ "$(uname -s)" = "Linux" ] || exit 0

dir="${XDG_DATA_HOME:?}/chrome-for-testing"
bin="$dir/chrome/linux-$v/chrome-linux64/chrome"
if [ ! -x "$bin" ]; then
  npx -y @puppeteer/browsers@3.3.1 install "chrome@$v" --path "$dir" >/dev/null
fi
mkdir -p "${HOTBED_BIN:?}"
ln -sf "$bin" "$HOTBED_BIN/chrome"
chrome --version
