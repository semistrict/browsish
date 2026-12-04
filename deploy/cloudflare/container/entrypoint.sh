#!/usr/bin/env bash
set -euo pipefail

PROFILE_DIR="${BROWSISH_PROFILE_DIR:-/data/profile}"
RUN_DIR="/run/browsish"
PID_FILE="$RUN_DIR/browsish.pid"
QUIESCE_FILE="$RUN_DIR/quiesced"
PORT="${BROWSISH_PORT:-4747}"

mkdir -p "$PROFILE_DIR" "$RUN_DIR" /home/browsish/.config /home/browsish/.cache
chown -R browsish:browsish "$PROFILE_DIR" /home/browsish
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

  SANDBOX_ARGS=()
  if [ "${BROWSISH_NO_SANDBOX:-0}" = "1" ]; then
    SANDBOX_ARGS=(--no-sandbox)
  fi

  CLIENT_ARGS=()
  if [ -f /opt/browsish/client-dist/index.html ]; then
    CLIENT_ARGS=(--client-dir /opt/browsish/client-dist)
  fi

  chown -R browsish:browsish "$PROFILE_DIR" /home/browsish

  setpriv --reuid=browsish --regid=browsish --init-groups -- \
    env HOME=/home/browsish \
        XDG_CONFIG_HOME=/home/browsish/.config \
        XDG_CACHE_HOME=/home/browsish/.cache \
    /usr/local/bin/browsish \
      --listen "0.0.0.0:${PORT}" \
      --user-data-dir "$PROFILE_DIR" \
      "${CLIENT_ARGS[@]}" \
      "${START_ARGS[@]}" \
      --hide-scrollbars \
      --disable-smooth-scrolling \
      "${SANDBOX_ARGS[@]}" &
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
