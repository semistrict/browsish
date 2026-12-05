#!/usr/bin/env bash
set -euo pipefail

# Prebuilt cargo-nextest (MIT/Apache-2.0) so `cargo nextest run` works in every workspace.
if ! command -v cargo-nextest >/dev/null 2>&1; then
  case "$(uname -m)" in
    x86_64) target=linux ;;
    aarch64) target=linux-arm ;;
    *)
      echo "unsupported arch $(uname -m)" >&2
      exit 1
      ;;
  esac
  curl -fsSL "https://get.nexte.st/latest/$target" | tar zxf - -C "$HOTBED_BIN"
fi
cargo nextest --version
