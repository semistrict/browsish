#!/usr/bin/env bash
# Measures booting browsish's runtime from a cladefs version instead of the container image.
#
#   runtime-spike import URL CAPACITY_BYTES
#       Fetch a rootfs tarball (`docker export | gzip`) from URL, import it as an XFS disk cell
#       with a version, wait until R2 has it, and print `TENANT/CELL VERSION`.
#   runtime-spike boot TENANT/CELL VERSION [prefetch|files|local]
#       Fork the version into an ephemeral cell, loop-mount it at /runtime, chroot into it, run
#       browsish's entrypoint (fresh tmpfs profile) and wait for /healthz. With `prefetch`, read
#       the whole image in the background from the moment it is mounted; with `files`, Chrome's
#       bundle in parallel slices; with `local`, Chrome's bundle in full before Chrome starts, so
#       the time from `local` to `healthz` is Chrome's own startup. Prints one `name value` line
#       per measurement: cladefsd's counters at healthz, and again (all of them) once the boot's
#       recording window has closed, with the boot prediction's prefetch passes from its log.
#
# The boot's environment carries the bucket (CLADEFS_BUCKET_URL, AWS_*, CLADEFS_MASTER_KEY,
# CLADEFSD_TOKEN), as profile_volume.ts passes it to browsish-volume. RUNTIME_SPIKE_LOG=1 also
# prints cladefsd's whole log, at CLADEFSD_LOG's level (by default, debug for the boot evidence
# and for every bucket request).
set -euo pipefail

TENANT="${BROWSISH_VOLUME_TENANT:-2}"
RUN=/run/cladefs
CONFIG="$RUN/cladefs.toml"
LOG="$RUN/cladefsd.log"
FUSE_MOUNT="$RUN/disks"
ROOT=/runtime
# The boot evidence (recording and prediction) is written up when this long after the fork opens.
RECORDING_WINDOW_MS=15000

die() { echo "runtime-spike: $*" >&2; exit 1; }
ctl() { cladefsctl --config "$CONFIG" "$@"; }
now_ms() { date +%s%3N; }
T0="$(now_ms)"
mark() { echo "$1 $(( $(now_ms) - T0 ))ms"; }

start_daemon() {
  : "${CLADEFS_BUCKET_URL:?}" "${CLADEFSD_TOKEN:?}"
  mkdir -p /var/lib/cladefs/disk0 /var/lib/cladefs/ephemeral "$FUSE_MOUNT"
  # browsish-volume's configuration, with a journal for ephemeral cells.
  cat > "$CONFIG" <<EOF
[daemon]
vm_socket = "$RUN/vms.sock"
control_socket = "$RUN/control.sock"
drain_secs = 120

[bucket]
url = "$CLADEFS_BUCKET_URL"
defer_warm = true

[memory]
bytes = "512MiB"

[disk]
headroom = "1GiB"
cache_cap = "8GiB"
ephemeral_journal = "/var/lib/cladefs/ephemeral"

[[disks]]
path = "/var/lib/cladefs/disk0"

[fuse]
mountpoint = "$FUSE_MOUNT"
fsync = "local"

# From a config file cladefsd takes its log level from here only, not CLADEFS_LOG_LEVEL
# (cladefs board 16969).
[telemetry]
log_level = "${CLADEFSD_LOG:-info,cladefs_core::evidence=debug,bucket_cell::object_bucket=debug}"
EOF
  AWS_REGION="${AWS_REGION:-auto}" nohup cladefsd --config "$CONFIG" </dev/null >>"$LOG" 2>&1 &
  for _ in $(seq 1 1500); do
    if [ -S "$RUN/control.sock" ] && ctl disks >/dev/null 2>&1; then return 0; fi
    sleep 0.02
  done
  tail -n 50 "$LOG" >&2
  die "cladefsd did not become ready"
}

# What cladefsd read and prefetched so far (its counters whose names say reads, including the
# boot prediction's hits and misses), and the bytes the bucket actually sent; with `all`, every
# bucket and cache counter.
fetched() {
  ctl stats --leave-out histograms --leave-out guests --leave-out vms 2>/dev/null \
    | grep -iE 'cladefsd\.counters\.[a-z_]*(get|fetch|read|download)[a-z_]*' | sed 's/^/stat /' || true
  if [ "${1:-}" = all ]; then
    ctl counters 2>/dev/null | sed 's/^/counter /' || true
  else
    ctl counters 2>/dev/null | grep -E 'downloaded_bytes' | sed 's/^/counter /' || true
  fi
}

# Once the boot's recording window has closed (so predicted_unread is counted): every counter,
# and each prefetch pass's summary from cladefsd's log.
after_window() {
  local opened_ms="$1" left_ms
  left_ms=$(( opened_ms + RECORDING_WINDOW_MS + 1000 - ($(now_ms) - T0) ))
  if [ "$left_ms" -gt 0 ]; then sleep "$(( left_ms / 1000 )).$(printf %03d $(( left_ms % 1000 )))"; fi
  mark window_closed
  fetched all
  grep -E 'units predicted' "$LOG" | sed 's/^/log /' || true
  if [ "${RUNTIME_SPIKE_LOG:-}" = 1 ]; then
    echo "--- cladefsd.log"
    cat "$LOG"
  fi
}

# Reads Chrome's bundle through the filesystem (into its page cache): the binary in parallel
# slices, and its data files and libraries.
read_chrome_files() {
  local chrome="$ROOT/opt/browsish/chrome" slices=8 size mib i f pids=()
  size="$(stat -c %s "$chrome")" mib=$(( (size >> 20) / slices + 1 ))
  for i in $(seq 0 $((slices - 1))); do
    dd if="$chrome" of=/dev/null bs=1M skip=$((i * mib)) count="$mib" status=none &
    pids+=($!)
  done
  for f in "$ROOT"/opt/browsish/*.pak "$ROOT"/opt/browsish/*.dat "$ROOT"/opt/browsish/*.so \
    "$ROOT"/opt/browsish/*.bin; do
    if [ -f "$f" ]; then cat "$f" >/dev/null & pids+=($!); fi
  done
  # Only these readers: the shell's other background job is cladefsd itself.
  wait "${pids[@]}"
}

cmd_import() {
  local url="${1:?import URL CAPACITY_BYTES}" capacity="${2:?import URL CAPACITY_BYTES}"
  start_daemon
  mark daemon
  curl -fsS -o /var/lib/cladefs/rootfs.tar.gz "$url"
  mark download
  local made
  made="$(ctl import --fs xfs --version --tenant "$TENANT" "$capacity" /var/lib/cladefs/rootfs.tar.gz)"
  mark import
  ctl sync "${made% *}"
  mark sync
  echo "made $made"
}

cmd_boot() {
  local cell="${1:?boot TENANT/CELL VERSION [prefetch|files|local]}" version="${2:?boot TENANT/CELL VERSION [prefetch|files|local]}"
  local prefetch="${3:-}"
  start_daemon
  mark daemon
  local fork
  fork="$(ctl fork-version --ephemeral --tenant "$TENANT" "$cell" "$version")"
  mark fork
  echo "fork $fork"
  local image="$FUSE_MOUNT/$fork/volume.img"
  [ -f "$image" ] || die "no $image"
  mkdir -p "$ROOT"
  mount -t xfs -o loop,noatime "$image" "$ROOT"
  mark mount
  local opened_ms=$(( $(now_ms) - T0 ))
  case "$prefetch" in
    files) (read_chrome_files; echo "prefetch_done $(( $(now_ms) - T0 ))ms" > /run/prefetch_done) & ;;
    local) read_chrome_files; mark local ;;
  esac
  if [ "$prefetch" = prefetch ]; then
    (
      p0="$(now_ms)"
      dd if="$image" of=/dev/null bs=4M iflag=direct status=none
      echo "prefetch_done $(( $(now_ms) - T0 ))ms (took $(( $(now_ms) - p0 ))ms)" > /run/prefetch_done
    ) &
  fi
  for d in proc sys dev run tmp data; do mkdir -p "$ROOT/$d"; done
  mount -t proc proc "$ROOT/proc"
  mount --rbind /sys "$ROOT/sys"
  mount --rbind /dev "$ROOT/dev"
  mount -t tmpfs tmpfs "$ROOT/run"
  mount -t tmpfs tmpfs "$ROOT/tmp"
  mount -t tmpfs tmpfs "$ROOT/data"
  cp /etc/resolv.conf "$ROOT/etc/resolv.conf"
  mark binds
  env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    BROWSISH_NO_SANDBOX=1 \
    nohup chroot "$ROOT" /usr/local/bin/browsish-entrypoint </dev/null >/run/entrypoint.log 2>&1 &
  local code
  for _ in $(seq 1 6000); do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 1 http://127.0.0.1:4747/healthz || true)"
    if [ "$code" = 200 ]; then
      mark healthz
      fetched
      if [ -n "$prefetch" ]; then
        for _ in $(seq 1 1200); do [ -f /run/prefetch_done ] && break; sleep 0.1; done
        cat /run/prefetch_done 2>/dev/null || echo "prefetch_done not within 120s"
      fi
      after_window "$opened_ms"
      return 0
    fi
    sleep 0.05
  done
  tail -n 40 /run/entrypoint.log >&2
  die "healthz never answered"
}

case "${1:-}" in
  import) shift; cmd_import "$@" ;;
  boot) shift; cmd_boot "$@" ;;
  *) die "usage: runtime-spike import URL CAPACITY_BYTES | boot TENANT/CELL VERSION [prefetch|files|local]" ;;
esac
