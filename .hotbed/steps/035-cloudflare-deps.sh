#!/usr/bin/env bash
# hotbed: every-pull
set -euo pipefail

# The Cloudflare Workers' dependencies (deploy/cloudflare: typecheck and tests).
if [ -f deploy/cloudflare/package-lock.json ]; then
  cd deploy/cloudflare
  npm ci --no-audit --no-fund
fi
