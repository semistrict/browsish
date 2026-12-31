#!/usr/bin/env bash
# Run with sudo on Linux. All routes, devices and packets live in a fresh
# network namespace with no connection to the host or the Internet.
set -euo pipefail
cd "$(dirname "$0")"
# The real exitd cleanup also reads a PID file and stops processes by name.
exec unshare --net --pid --fork --mount-proc -- bash -euo pipefail <<'NET'
mount -t tmpfs tmpfs /run
ip link set lo up
for dev in eth0 tailscale0 wg0; do
  ip link add "$dev" type dummy
  ip link set "$dev" up
done
ip addr add 10.0.2.2/30 dev eth0
ip addr add 100.64.0.2/32 dev tailscale0
ip addr add 192.0.2.2/32 dev wg0
ip route add default dev eth0
ip rule add pref 4990 not uidrange 1000-1000 lookup main
# Run twice to catch duplicated rules on a restart.
for _ in 1 2; do ../cloudflare/container/browsish-vm-dns; done
# The desktop tunnel can stop at any time, including after a fresh boot.
# Check that its cleanup ran and left both DNS routes and guards intact.
ip rule add pref 4970 ipproto tcp sport 4747 lookup main
../cloudflare/container/browsish-ctl exitd-stop
[[ -z $(ip rule show pref 4970) ]]
[[ $(ip rule show | grep -c 'fwmark 0xb5') == 4 ]]
nft 'add table ip verify'
nft 'add chain ip verify sent { type filter hook postrouting priority 200; }'

# Observe the final destination AND interface. DNAT alone can make the kernel
# select main on the second lookup, losing the UID that chose the tunnel.
expect_route() {
  local uid=$1 proto=$2 port=$3 iface=$4 dest=$5
  nft flush chain ip verify sent
  nft add rule ip verify sent oifname "$iface" ip daddr "$dest" "$proto" dport "$port" counter
  setpriv --reuid="$uid" --regid="$uid" --clear-groups -- python3 - "$proto" "$port" <<'PY'
import socket, sys
target = ('10.0.2.1', int(sys.argv[2]))
if sys.argv[1] == 'udp':
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.sendto(b'query', target)
        s.sendto(b'another', target)
else:
    with socket.socket() as s:
        s.setblocking(False)
        s.connect_ex(target)
PY
  local count=1
  if [[ $proto == udp ]]; then count=2; fi
  if ! grep -q "packets $count " <<<"$(nft list chain ip verify sent)"; then
    nft list chain ip verify sent
    echo "Expected uid $uid $proto/$port to reach $dest via $iface" >&2
    exit 1
  fi
}

expect_route 1000 udp 53 eth0 10.0.2.1
for dev in tailscale0 wg0; do
  if [[ $dev == tailscale0 ]]; then
    ip rule add pref 5270 lookup 52
    ip route add default dev tailscale0 table 52
  else
    ip rule add pref 5300 uidrange 1000-1000 lookup 54
    ip route add default dev wg0 table 54
  fi
  expect_route 1000 udp 53 "$dev" 1.1.1.1
  expect_route 1000 tcp 53 "$dev" 1.1.1.1
  expect_route 0 udp 53 eth0 10.0.2.1
  expect_route 1000 udp 5353 "$dev" 10.0.2.1
  ip link del "$dev"
  expect_route 1000 udp 53 eth0 10.0.2.1
done
echo "Guest DNS routing passed"
NET
