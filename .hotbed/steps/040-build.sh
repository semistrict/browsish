#!/usr/bin/env bash
# hotbed: every-pull
set -euo pipefail

cargo fetch --locked

mem_bytes="${HOTBED_MEMORY_BYTES:-}"
if [ -z "$mem_bytes" ] && [ -r /proc/meminfo ]; then
  mem_kb=$(awk '/^MemTotal:/{print $2}' /proc/meminfo 2>/dev/null || echo 0)
  mem_bytes=$((mem_kb * 1024))
fi
if [ -n "$mem_bytes" ] && [ "$mem_bytes" -gt 0 ]; then
  jobs=$(( mem_bytes / (2 * 1024 * 1024 * 1024) ))
  [ "$jobs" -lt 1 ] && jobs=1
  [ "$jobs" -gt 8 ] && jobs=8
else
  jobs=4
fi

CARGO_BUILD_JOBS="$jobs" cargo build --workspace --tests --locked
