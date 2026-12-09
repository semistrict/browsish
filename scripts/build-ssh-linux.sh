#!/usr/bin/env bash
set -euo pipefail

# Build the linux/amd64 `browsish-ssh` binary for the Cloudflare Container image
# into gitignored `deploy/cloudflare/bin/browsish-ssh`.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="$ROOT/deploy/cloudflare/bin"
OUT_BIN="$OUT_DIR/browsish-ssh"
mkdir -p "$OUT_DIR"

echo "==> Building browsish-ssh (linux/amd64) via Docker rust:1-slim-trixie..."
docker run --rm --platform linux/amd64 \
  -v "$ROOT:/work:ro" \
  -v browsish-ssh-cargo-cache:/usr/local/cargo/registry \
  -v browsish-ssh-target-cache:/tmp/target \
  -v "$OUT_DIR:/out" \
  -w /tmp/build \
  rust:1-slim-trixie \
  bash -c '
    set -euo pipefail
    rm -rf /tmp/build/*
    mkdir -p /tmp/build/crates
    cp -a /work/crates/bvs-proto /tmp/build/crates/bvs-proto
    cp -a /work/crates/browsish-ssh /tmp/build/crates/browsish-ssh
    cat > /tmp/build/Cargo.toml <<EOF
[workspace]
resolver = "3"
members = ["crates/bvs-proto", "crates/browsish-ssh"]

[workspace.package]
version = "0.1.0"
edition = "2024"
rust-version = "1.85"
license = "BSD-3-Clause"

[workspace.dependencies]
bvs-proto = { path = "crates/bvs-proto" }
base64 = "0.22"
blake3 = "1.8"
clap = { version = "4.5", features = ["derive", "env"] }
futures-util = "0.3"
serde = { version = "1.0", features = ["derive"] }
serde_json = "1.0"
sha2 = "0.10"
thiserror = "2.0"
tokio = { version = "1.45", features = ["full"] }
tokio-tungstenite = "0.29"
tracing = "0.1"
tracing-subscriber = { version = "0.3", features = ["env-filter"] }
url = "2.5"
zstd = "0.13"

[profile.release]
lto = "thin"
codegen-units = 1
strip = "symbols"
EOF
    CARGO_TARGET_DIR=/tmp/target cargo build --release -p browsish-ssh --bin browsish-ssh
    cp /tmp/target/release/browsish-ssh /out/browsish-ssh
    chmod +x /out/browsish-ssh
  '

ls -lh "$OUT_BIN"
file "$OUT_BIN"
