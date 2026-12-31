#!/usr/bin/env bash
set -euo pipefail

PROFILE_DIR="${BROWSISH_PROFILE_DIR:-/data/profile}"
# Chrome's HTTP and code caches, on the container's own disk: on the profile volume (where Chrome
# puts them by default, next to the profile), every cache write would upload to R2, and the boot
# would read them back from R2. A new container starts with them empty.
CACHE_DIR="${BROWSISH_CACHE_DIR:-/var/lib/browsish-cache}"
TS_DIR="${BROWSISH_TAILSCALE_DIR:-/data/tailscale}"
TS_PROXY_MARKER="$TS_DIR/proxy_enabled"
RUN_DIR="/run/browsish"
PID_FILE="$RUN_DIR/browsish.pid"
QUIESCE_FILE="$RUN_DIR/quiesced"
MIGRATION_READY_FILE="$RUN_DIR/migration_ready"
PORT="${BROWSISH_PORT:-4747}"
EXITD_PORT="${BROWSISH_EXIT_NODE_PORT:-4749}"
EXITD_PID_FILE="$RUN_DIR/exitd.pid"

mkdir -p "$PROFILE_DIR" "$TS_DIR" "$RUN_DIR" "$CACHE_DIR" /run/tailscale /run/wireguard /home/browsish/.config /home/browsish/.cache
chown -R browsish:browsish "$PROFILE_DIR" "$CACHE_DIR" /home/browsish
# Always clear quiesce marker on container boot (e.g. when restored from an idle snapshot).
rm -f "$QUIESCE_FILE" "$PID_FILE"

# With a cladefs profile volume, attach an existing formatted cell directly here so Chrome launches
# without a Worker exec/migration_ready round-trip; on first boot (no BROWSISH_VOLUME_CELL yet),
# start cladefsd now and let the Worker create/format/attach before signaling migration_ready.
# The daemon keeps the bucket's credentials and master key; nothing started from here on (Chrome
# above all) gets them.
if [ "${BROWSISH_VOLUME:-}" = "cladefs" ]; then
  if [ -n "${BROWSISH_VOLUME_CELL:-}" ]; then
    ATTACH_TIMING="$(/usr/local/bin/browsish-volume attach "$BROWSISH_VOLUME_CELL" "${BROWSISH_VOLUME_CAPACITY:?}")"
    echo "Profile volume attached: $ATTACH_TIMING" >&2
  else
    /usr/local/bin/browsish-volume daemon
  fi
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_ENDPOINT AWS_REGION CLADEFS_MASTER_KEY \
    CLADEFS_BUCKET_URL CLADEFSD_TOKEN BROWSISH_VOLUME_CELL BROWSISH_VOLUME_CAPACITY \
    GOOGLE_SERVICE_ACCOUNT_KEY GOOGLE_APPLICATION_CREDENTIALS GOOGLE_SERVICE_ACCOUNT
fi

# Wait until the Worker finishes creating/formatting/attaching the profile volume at /data and
# signals migration_ready. Without the volume at /data, Chrome would start an empty profile on
# the image's disk (the Worker destroys a container whose start fails).
if [ "${BROWSISH_WAIT_FOR_MIGRATION:-0}" = "1" ]; then
  until [ -f "$MIGRATION_READY_FILE" ]; do
    sleep 0.02
  done
  rm -f "$MIGRATION_READY_FILE"
fi

# Only Firecracker boots use machined's guest-local DNS gateway.
if [ "${BROWSISH_MICROVM:-}" = "1" ]; then
  /usr/local/bin/browsish-vm-dns
fi

# Built-in ISP WireGuard egress (zero user setup when ISP_EGRESS_POOL is configured on the Worker).
# Runs before Chrome launches; if the handshake fails, wg-up cleans up and leaves Chrome on direct
# egress. Unset BROWSISH_WG_CONFIG immediately so Chrome never inherits the private key.
if [ -n "${BROWSISH_WG_CONFIG:-}" ] && command -v wg >/dev/null 2>&1; then
  if printf '%s\n' "$BROWSISH_WG_CONFIG" | /usr/local/bin/browsish-ctl wg-up >/dev/null; then
    echo "Built-in ISP WireGuard egress connected on boot" >&2
  else
    echo "warning: Built-in ISP WireGuard egress failed on boot; continuing with direct egress" >&2
  fi
fi
unset BROWSISH_WG_CONFIG

# Auto-attach account-wide Tailscale before first Chrome launch if configured via env.
# Always run ts-boot-connect when BROWSISH_TS_AUTHKEY is present (even if /data/tailscale has
# persisted state from an earlier boot): ephemeral nodes expire while a container sleeps, so
# ts-boot-connect verifies the session is actually healthy and re-authenticates cleanly before
# exposing Chrome to table 52.
if [ -n "${BROWSISH_TS_AUTHKEY:-}" ] && command -v tailscaled >/dev/null 2>&1; then
  if printf '%s\n' "$BROWSISH_TS_AUTHKEY" | /usr/local/bin/browsish-ctl ts-boot-connect \
    "${BROWSISH_TS_HOSTNAME:-browsish}" "${BROWSISH_TS_EXIT_NODE:-}"; then
    echo "Tailscale account auto-connected on boot" >&2
  else
    echo "warning: Tailscale boot auto-connect failed; continuing with direct egress" >&2
  fi
fi
unset BROWSISH_TS_AUTHKEY BROWSISH_TS_HOSTNAME BROWSISH_TS_EXIT_NODE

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
  /usr/local/bin/browsish-ctl mcp-stop 2>/dev/null || true
  stop_child
  /usr/local/bin/browsish-ctl exitd-stop 2>/dev/null || true
  /usr/local/bin/browsish-ctl ts-stop-daemon 2>/dev/null || true
  /usr/local/bin/browsish-ctl wg-down >/dev/null 2>&1 || true
  sync || true
  # Stopped without the Worker detaching the volume first (the host stopping the container), or
  # after a detach whose upload failed: unmount it and upload what is left, so the next
  # container loses nothing. R2 may refuse for a moment: try again while the host lets us.
  if /usr/local/bin/browsish-volume pending; then
    for attempt in 1 2 3 4 5; do
      if /usr/local/bin/browsish-volume detach; then
        break
      fi
      echo "warning: profile volume detach failed (attempt $attempt)" >&2
      sleep 2
    done
  fi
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

  EXT_LIST=()
  if [ -f /opt/browsish/webauthn-ext/manifest.json ]; then
    EXT_LIST+=(/opt/browsish/webauthn-ext)
  fi
  if [ -f /opt/browsish-loopin-ext/manifest.json ]; then
    EXT_LIST+=(/opt/browsish-loopin-ext)
  fi
  EXT_ARGS=()
  if [ "${#EXT_LIST[@]}" -gt 0 ]; then
    EXT_JOINED="$(IFS=,; echo "${EXT_LIST[*]}")"
    EXT_ARGS=(--load-extension="$EXT_JOINED")
  fi

  # With the tailnet enabled, Chrome's traffic follows its routes (an exit node, if one is
  # chosen) by policy routing on Chrome's user (browsish-ctl ts-ensure); Chrome itself
  # connects directly, with no proxy flags.
  if [ -f "$TS_PROXY_MARKER" ] && command -v tailscaled >/dev/null 2>&1; then
    if ! /usr/local/bin/browsish-ctl ts-ensure; then
      echo "warning: tailscaled failed to start; launching Chrome with direct egress" >&2
    fi
  fi

  # Start the local desktop exit-node TUN daemon (runs as root so it can manage exit0
  # and table 53 policy routes for Chrome uid 1000 while keeping its own port 4749 on main).
  if [ -x /usr/local/bin/browsish-exitd ]; then
    EXITD_ALIVE=0
    if [ -f "$EXITD_PID_FILE" ]; then
      EPID="$(cat "$EXITD_PID_FILE" 2>/dev/null || true)"
      if [ -n "$EPID" ] && kill -0 "$EPID" 2>/dev/null; then
        EXITD_ALIVE=1
      fi
    fi
    if [ "$EXITD_ALIVE" -eq 0 ]; then
      CHROME_UID="$(id -u browsish)"
      nohup /usr/local/bin/browsish-exitd \
        --listen "0.0.0.0:${EXITD_PORT}" \
        --tun exit0 \
        --chrome-uid "$CHROME_UID" \
        </dev/null >"$RUN_DIR/exitd.log" 2>&1 &
      printf '%s\n' "$!" > "$EXITD_PID_FILE"
    fi
  fi

  # XFS persists uid/gid natively on the cladefs volume and Chrome runs as browsish:browsish,
  # so avoid a recursive chown -R walk across a cold FUSE mount before launch.
  chown browsish:browsish "$PROFILE_DIR" /home/browsish

  DEVTOOLS_ENV=()
  if [ -f /opt/browsish/devtools-frontend/devtools_app.html ]; then
    DEVTOOLS_ENV=(BROWSISH_DEVTOOLS_DIR=/opt/browsish/devtools-frontend)
  fi

  setpriv --reuid=browsish --regid=browsish --init-groups -- \
    env HOME=/home/browsish \
        XDG_CONFIG_HOME=/home/browsish/.config \
        XDG_CACHE_HOME=/home/browsish/.cache \
        LANG="${LANG:-en_US.UTF-8}" \
        TZ="${TZ:-America/New_York}" \
        BROWSISH_ENABLE_RASTER="${BROWSISH_ENABLE_RASTER:-1}" \
        "${DEVTOOLS_ENV[@]}" \
    /usr/local/bin/browsish \
      --listen "0.0.0.0:${PORT}" \
      --user-data-dir "$PROFILE_DIR" \
      --disk-cache-dir="$CACHE_DIR" \
      --remote-debugging-port=9222 \
      --remote-debugging-address=127.0.0.1 \
      --enable-unsafe-swiftshader \
      --blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2 \
      "${CLIENT_ARGS[@]}" \
      "${EXT_ARGS[@]}" \
      "${START_ARGS[@]}" \
      --hide-scrollbars \
      --disable-smooth-scrolling \
      --disable-lcd-text \
      --enable-prefer-compositing-to-lcd-text \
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
