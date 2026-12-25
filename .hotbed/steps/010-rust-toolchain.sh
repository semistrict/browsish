#!/usr/bin/env bash
# hotbed: every-pull
set -euo pipefail

# Install the exact Rust toolchain pinned in rust-toolchain.toml (1.101.0 + rustfmt + clippy).
if [ -f rust-toolchain.toml ]; then
  rustup toolchain install
fi
rustc --version
cargo --version
