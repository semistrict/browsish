#!/usr/bin/env bash
# hotbed: every-pull
set -euo pipefail

pnpm install --frozen-lockfile
pnpm --filter browsish-client run build
