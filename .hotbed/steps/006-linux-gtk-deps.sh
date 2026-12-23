#!/usr/bin/env bash
set -euo pipefail

# Native GTK3 / WebKitGTK development libraries required to compile `loopin-host` on Linux.
if [ "$(uname -s)" = "Linux" ] && ! pkg-config --exists gtk+-3.0 webkit2gtk-4.1 2>/dev/null; then
  sudo apt-get update -qq
  sudo apt-get install -y --no-install-recommends \
    pkg-config \
    libgtk-3-dev \
    libwebkit2gtk-4.1-dev \
    libsoup-3.0-dev \
    libxdo-dev
fi
