#!/usr/bin/env bash
set -euo pipefail

# Build the linux/amd64 `browsish-exitd` binary for the Cloudflare Container image
# into gitignored `deploy/cloudflare/bin/browsish-exitd`.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="$ROOT/deploy/cloudflare/bin"
OUT_BIN="$OUT_DIR/browsish-exitd"
mkdir -p "$OUT_DIR"

echo "==> Building browsish-exitd (linux/amd64) via Docker rust:1-slim-trixie..."
docker run --rm --platform linux/amd64 \
  -v "$ROOT:/work:ro" \
  -v browsish-exitd-cargo-cache:/usr/local/cargo/registry \
  -v browsish-exitd-target-cache:/tmp/target \
  -v "$OUT_DIR:/out" \
  -w /tmp/build \
  rust:1-slim-trixie \
  bash -c '
    set -euo pipefail
    rm -rf /tmp/build/*
    mkdir -p /tmp/build/crates
    cp -a /work/crates/bvs-proto /tmp/build/crates/bvs-proto
    cp -a /work/crates/browsish-exitd /tmp/build/crates/browsish-exitd
    cat > /tmp/build/Cargo.toml <<EOF
[workspace]
resolver = "3"
members = ["crates/bvs-proto", "crates/browsish-exitd"]

[workspace.package]
version = "0.1.0"
edition = "2024"
rust-version = "1.85"
license = "BSD-3-Clause"

[workspace.dependencies]
bvs-proto = { path = "crates/bvs-proto" }
axum = { version = "0.8", features = ["ws"] }
blake3 = "1.8"
clap = { version = "4.5", features = ["derive"] }
futures-util = "0.3"
serde_json = "1.0"
thiserror = "2.0"
tokio = { version = "1.45", features = ["full"] }
tokio-tungstenite = "0.29"
tracing = "0.1"
tracing-subscriber = { version = "0.3", features = ["env-filter"] }
zstd = "0.13"

[profile.release]
lto = "thin"
codegen-units = 1
strip = "symbols"
EOF
    CARGO_TARGET_DIR=/tmp/target cargo build --release -p browsish-exitd --bin browsish-exitd --bin browsish-nm-bridge
    cp /tmp/target/release/browsish-exitd /out/browsish-exitd
    cp /tmp/target/release/browsish-nm-bridge /out/browsish-nm-bridge
    chmod +x /out/browsish-exitd /out/browsish-nm-bridge
  '

ls -lh "$OUT_BIN" "$OUT_DIR/browsish-nm-bridge"
file "$OUT_BIN" "$OUT_DIR/browsish-nm-bridge"
