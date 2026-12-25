#!/usr/bin/env bash
set -euo pipefail

# Build the linux/amd64 `browsish-exitd` binary for the Cloudflare Container image
# into gitignored `deploy/cloudflare/bin/browsish-exitd`.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="$ROOT/deploy/cloudflare/bin"
OUT_BIN="$OUT_DIR/browsish-exitd"
mkdir -p "$OUT_DIR"

echo "==> Building browsish-exitd (linux/amd64) via Docker..."
# The workspace as it is: its locked dependencies, and the Rust that rust-toolchain.toml pins, which
# rustup installs into the volume the first time.
docker run --rm --platform linux/amd64 \
  -v "$ROOT:/work:ro" \
  -v browsish-exitd-rustup:/usr/local/rustup \
  -v browsish-exitd-cargo-cache:/usr/local/cargo/registry \
  -v browsish-exitd-target-cache:/tmp/target \
  -v "$OUT_DIR:/out" \
  -w /work \
  -e CARGO_TARGET_DIR=/tmp/target \
  -e CARGO_PROFILE_RELEASE_STRIP=symbols \
  rust:1-slim-trixie \
  bash -c '
    set -euo pipefail
    cargo build --release --locked -p browsish-exitd --bin browsish-exitd --bin browsish-nm-bridge
    install -m 0755 /tmp/target/release/browsish-exitd /tmp/target/release/browsish-nm-bridge /out/
  '

ls -lh "$OUT_BIN" "$OUT_DIR/browsish-nm-bridge"
file "$OUT_BIN" "$OUT_DIR/browsish-nm-bridge"
