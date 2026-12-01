#!/usr/bin/env bash
set -euo pipefail

# Ensure DejaVu SFNT fonts are present on Linux workspaces for real DefineFont streaming.
if [ "$(uname -s)" = "Linux" ] && [ ! -f /usr/share/fonts/truetype/dejavu/DejaVuSans.ttf ]; then
  sudo apt-get update -qq
  sudo apt-get install -y --no-install-recommends fonts-dejavu-core
fi
