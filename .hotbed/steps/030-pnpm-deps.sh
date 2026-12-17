#!/usr/bin/env bash
# hotbed: every-pull
set -euo pipefail

COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --frozen-lockfile
COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm --filter browsish-client run build
