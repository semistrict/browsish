#!/usr/bin/env bash
# Builds dist-sea/loopin: the CLI as one standalone executable (a Node.js single executable
# application, embedding the Node that runs this script), for Loopin.app to ship.
#
#   scripts/build-sea.sh        (pnpm --filter @semistrict/loopin build:sea)
#
# Needs Node 25.5+ (`node --build-sea`). On macOS the binary is ad-hoc signed, as the app's
# nested code must be before the app itself is signed.
set -euo pipefail

cli_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$cli_dir"

node --help | grep -q -- "--build-sea" || {
  echo "error: $(node --version) cannot build single executables; Node 25.5+ is required (node --build-sea)" >&2
  exit 1
}

vite build --config vite.sea.config.ts --logLevel warn
node --build-sea sea-config.json >/dev/null
binary="$cli_dir/dist-sea/loopin"
if [[ "$(uname -s)" == "Darwin" ]]; then
  codesign --force --sign - --timestamp=none "$binary"
fi

# Smoke test: the binary runs the CLI, and the guide agents read is whole.
"$binary" --version >/dev/null
"$binary" skill | tail -n 1 | grep -q '^\[loopin:skill\] end of guide' || {
  echo "error: $binary skill did not print the whole guide" >&2
  exit 1
}
echo "$binary"
