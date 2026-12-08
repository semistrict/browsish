#!/usr/bin/env bash
# hotbed: every-pull
set -euo pipefail

cargo fetch --locked
# browsish-desktop is the macOS app (and browsish-fidelity renders through it): on Linux its Skia
# needs a from-source build (ninja, no prebuilt binaries for its features), so bases build the rest.
cargo build --workspace --exclude browsish-desktop --exclude browsish-fidelity --tests --locked
