#!/usr/bin/env bash
# Probes what a hosted Cloudflare container offers cladefs: the kernel, capabilities, O_DIRECT,
# FUSE, loop devices and XFS, then boots cladefsd against an in-memory bucket so its doctor
# reports what it refuses. Each check prints one `PASS name` / `FAIL name: why` line.
set -uo pipefail

pass() { echo "PASS $1"; }
fail() { echo "FAIL $1: $2"; }
section() { echo; echo "== $1"; }

section environment
echo "kernel: $(uname -r) $(uname -m)"
echo "id: $(id)"
echo "page size: $(getconf PAGESIZE)"
grep -E '^Cap(Eff|Bnd)' /proc/self/status
echo "filesystems: $(awk '{print $NF}' /proc/filesystems | tr '\n' ' ')"
df -h / /tmp 2>/dev/null
free -m
ls -l /dev/fuse /dev/loop-control /dev/loop* 2>&1 | head -5

section kernel
IFS=. read -r major minor _ < <(uname -r)
if (( major > 6 || (major == 6 && minor >= 5) )); then pass "kernel>=6.5 (SO_PEERPIDFD)"
else fail "kernel>=6.5 (SO_PEERPIDFD)" "$(uname -r)"; fi

section o_direct
mkdir -p /var/lib/cladefs/disk0
if dd if=/dev/zero of=/var/lib/cladefs/disk0/odirect bs=4096 count=4 oflag=direct status=none 2>/tmp/dd.err; then
  pass "O_DIRECT on /var/lib/cladefs"
else fail "O_DIRECT on /var/lib/cladefs" "$(cat /tmp/dd.err)"; fi
rm -f /var/lib/cladefs/disk0/odirect

section fuse
if [ -c /dev/fuse ] && exec 3<>/dev/fuse; then pass "open /dev/fuse"; exec 3>&-
else fail "open /dev/fuse" "missing or not openable"; fi

section loop_xfs
img=/var/lib/cladefs/loop.img
rm -f "$img"; truncate -s 512M "$img"
if mkfs.xfs -q "$img" 2>/tmp/mkfs.err; then pass "mkfs.xfs"; else fail "mkfs.xfs" "$(cat /tmp/mkfs.err)"; fi
mkdir -p /mnt/probe
if mount -o loop "$img" /mnt/probe 2>/tmp/mount.err; then
  pass "mount -o loop xfs"
  echo hello > /mnt/probe/hello && sync && pass "write on loop xfs"
  umount /mnt/probe && pass "umount"
else fail "mount -o loop xfs" "$(cat /tmp/mount.err)"; fi
rm -f "$img"

section network
# What Tailscale's kernel networking (tun) mode needs: CAP_NET_ADMIN, /dev/net/tun, a tun device,
# routes and policy rules. Browsish's exit-node egress depends on it (container/browsish-ctl).
cap=$(awk '/^CapEff/ {print $2}' /proc/self/status)
if (( (16#$cap >> 12) & 1 )); then pass "CAP_NET_ADMIN"; else fail "CAP_NET_ADMIN" "CapEff=$cap"; fi
ls -l /dev/net/tun 2>&1
if [ ! -c /dev/net/tun ]; then
  mkdir -p /dev/net && mknod /dev/net/tun c 10 200 2>/tmp/mknod.err \
    && pass "mknod /dev/net/tun" || fail "mknod /dev/net/tun" "$(cat /tmp/mknod.err)"
fi
if [ -c /dev/net/tun ] && exec 4<>/dev/net/tun; then pass "open /dev/net/tun"; exec 4>&-
else fail "open /dev/net/tun" "missing or not openable"; fi
if ip tuntap add mode tun dev probetun0 2>/tmp/tun.err; then
  pass "create tun device"
  ip addr add 100.64.0.2/32 dev probetun0 2>/tmp/addr.err && ip link set probetun0 up 2>>/tmp/addr.err \
    && pass "configure tun device" || fail "configure tun device" "$(cat /tmp/addr.err)"
  ip route add 100.100.100.100/32 dev probetun0 table 52 2>/tmp/route.err \
    && pass "route in table 52" || fail "route in table 52" "$(cat /tmp/route.err)"
  ip rule add pref 5270 table 52 2>/tmp/rule.err \
    && pass "policy rule" || fail "policy rule" "$(cat /tmp/rule.err)"
  ip rule del pref 5270 2>/dev/null
  ip tuntap del mode tun dev probetun0
else fail "create tun device" "$(cat /tmp/tun.err)"; fi
ip -br link 2>&1 | head
ip route 2>&1 | head -5
cat /proc/sys/net/ipv4/ip_forward 2>/dev/null | sed 's/^/ip_forward=/'
grep -E '^(nameserver|search|options)' /etc/resolv.conf 2>&1
ip rule 2>&1 | head

section cladefsd
cladefsd --version 2>&1 | head -2
mkdir -p /run/cladefs/disks
cat > /run/cladefs/probe.toml <<'EOF'
[daemon]
vm_socket = "/run/cladefs/vms.sock"
control_socket = "/run/cladefs/control.sock"
token = 1

[bucket]
url = "memory:///probe"

[memory]
bytes = "256MiB"

[disk]
headroom = "256MiB"
cache_cap = "256MiB"

[[disks]]
path = "/var/lib/cladefs/disk0"
EOF
CLADEFS_MASTER_KEY="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')" \
  timeout 8 cladefsd --config /run/cladefs/probe.toml >/tmp/cladefsd.log 2>&1
code=$?
# timeout's 124 means the daemon was still serving when stopped: it booted.
if [ "$code" = 124 ]; then pass "cladefsd boots (memory bucket)"
else fail "cladefsd boots (memory bucket)" "exit $code"; fi
tail -n 40 /tmp/cladefsd.log
