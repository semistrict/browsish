#!/usr/bin/env bash
# hotbed: every-pull
set -euo pipefail

# Extension and vault tests launch the container's standalone MCP server.
cd deploy/cloudflare/container/mcp
pnpm install --ignore-workspace --lockfile=false --ignore-scripts
