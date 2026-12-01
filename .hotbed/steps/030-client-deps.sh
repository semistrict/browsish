#!/usr/bin/env bash
# hotbed: every-pull
set -euo pipefail

if [ -f client/package.json ]; then
  cd client
  COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --frozen-lockfile || COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install
  COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm run build
fi
