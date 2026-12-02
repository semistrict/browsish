#!/usr/bin/env bash
set -euo pipefail

PROFILE_DIR="${BROWSISH_PROFILE_DIR:-/data/profile}"
RUN_DIR="/run/browsish"
PID_FILE="$RUN_DIR/browsish.pid"
QUIESCE_FILE="$RUN_DIR/quiesced"
PORT="${BROWSISH_PORT:-4747}"

mkdir -p "$PROFILE_DIR" "$RUN_DIR"
# Always clear quiesce marker on container boot (e.g. when restored from an idle snapshot).
rm -f "$QUIESCE_FILE" "$PID_FILE"

CHILD_PID=""
SHUTTING_DOWN=0

stop_child() {
  if [ -n "$CHILD_PID" ] && kill -0 "$CHILD_PID" 2>/dev/null; then
    kill -TERM "$CHILD_PID" 2>/dev/null || true
    for _ in $(seq 1 80); do
      if ! kill -0 "$CHILD_PID" 2>/dev/null; then
        break
      fi
      sleep 0.1
    done
    if kill -0 "$CHILD_PID" 2>/dev/null; then
      kill -KILL "$CHILD_PID" 2>/dev/null || true
    fi
    wait "$CHILD_PID" 2>/dev/null || true
  fi
  CHILD_PID=""
  rm -f "$PID_FILE"
}

on_term() {
  SHUTTING_DOWN=1
  stop_child
  sync || true
  exit 0
}

trap on_term TERM INT

while [ "$SHUTTING_DOWN" -eq 0 ]; do
  if [ -f "$QUIESCE_FILE" ]; then
    sleep 0.5
    continue
  fi

  # Remove stale Chromium singleton locks left behind by live snapshots or ungraceful stops.
  rm -f \
    "$PROFILE_DIR/SingletonLock" \
    "$PROFILE_DIR/SingletonSocket" \
    "$PROFILE_DIR/SingletonCookie"

  START_ARGS=()
  if [ -n "${BROWSISH_START_URL:-}" ]; then
    START_ARGS=(--start-url "$BROWSISH_START_URL")
  fi

  /usr/local/bin/browsish \
    --listen "0.0.0.0:${PORT}" \
    --user-data-dir "$PROFILE_DIR" \
    "${START_ARGS[@]}" \
    --hide-scrollbars \
    --disable-smooth-scrolling \
    --no-sandbox &
  CHILD_PID=$!
  printf '%s\n' "$CHILD_PID" > "$PID_FILE"

  # Wait until browsish exits (either crash or quiesce).
  set +e
  wait "$CHILD_PID"
  RC=$?
  set -e
  CHILD_PID=""
  rm -f "$PID_FILE"

  if [ "$SHUTTING_DOWN" -eq 1 ]; then
    break
  fi
  if [ -f "$QUIESCE_FILE" ]; then
    continue
  fi

  echo "browsish exited with code $RC; restarting in 1s..." >&2
  sleep 1
done
