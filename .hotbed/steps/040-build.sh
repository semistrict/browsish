#!/usr/bin/env bash
# hotbed: every-pull
set -euo pipefail

cargo fetch --locked
cargo build --workspace --tests --locked
