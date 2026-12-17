#!/usr/bin/env bash
# hotbed: every-pull
set -euo pipefail

[ "$(uname -s)" = "Linux" ] || exit 0
COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm --filter @loopin/extension exec playwright-core install --with-deps chromium
