#!/usr/bin/env bash
# hotbed: every-pull
set -euo pipefail

cargo fetch --locked
# The shared native core and both Apple clients depend on Skia Metal. Fidelity
# pulls it in through desktop. Keep all other workspace test targets warm on Linux.
cargo build --workspace --tests --locked \
    --exclude browsish-native-core \
    --exclude browsish-ios \
    --exclude browsish-desktop \
    --exclude browsish-fidelity
