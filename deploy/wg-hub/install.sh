#!/usr/bin/env bash
# One-command idempotent installer + hardener for a Browsish ISP WireGuard Hub on Ubuntu/Debian.
#
# Sets up:
#   1. Kernel WireGuard (`wg0` on UDP 51820, subnet 10.99.0.0/16 = 65,533 concurrent browsers)
#      with IPv4 forwarding, FwMark policy routing, MASQUERADE onto the detected egress interface
#      (automatically supports both standard VPSes and dual-IP residential VPSes like Infrawire's
#      `tun0` / `IFW_RPROXY_PRE` setup), and TCP MSS clamping.
#   2. Strict UFW firewall (default deny incoming & routed, rate-limited SSH, 80/443/51820 only,
#      RFC1918/CGNAT/link-local isolation between browsers on `wg0`), SSH key-only hardening when
#      authorized_keys is present, kernel sysctl hardening, and unattended security upgrades.
#   3. `browsish-wg-hub.service` on 127.0.0.1:8443 for dynamic per-container peer minting.
#   4. Caddy automatic Let's Encrypt HTTPS on :443 (defaults to `<mgmt-ip-dashed>.sslip.io`
#      or a custom `--domain`, so Cloudflare Workers can reach it over real TLS).
#   5. Prints the exact `ISP_EGRESS_POOL` JSON and `cf workers secrets update` command.
#
# Usage:
#   sudo bash install.sh [--domain wg-ny1.example.com] [--id us-ny-isp] \
#                        [--label "US East · New York (ISP)"] [--region "New York, US"]

set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run as root (sudo bash install.sh ...)" >&2
  exit 1
fi

DOMAIN=""
HUB_ID="us-ny-isp"
HUB_LABEL="US East · New York (ISP)"
HUB_REGION="New York, US"
WG_PORT="51820"
WG_SUBNET="10.99.0.0/16"
HUB_LOCAL_PORT="8443"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) DOMAIN="$2"; shift 2 ;;
    --id) HUB_ID="$2"; shift 2 ;;
    --label) HUB_LABEL="$2"; shift 2 ;;
    --region) HUB_REGION="$2"; shift 2 ;;
    --port) WG_PORT="$2"; shift 2 ;;
    --subnet) WG_SUBNET="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,22p' "$0"
      exit 0
      ;;
    *) echo "Unknown flag: $1" >&2; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DAEMON_SRC="${SCRIPT_DIR}/browsish-wg-hub.py"
if [[ ! -f "$DAEMON_SRC" ]]; then
  echo "Expected ${DAEMON_SRC} next to install.sh" >&2
  exit 1
fi

echo "==> Installing WireGuard, iptables, UFW, unattended-upgrades, python3, and Caddy..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq wireguard-tools iptables ufw unattended-upgrades python3 curl ca-certificates openssl gnupg debian-keyring debian-archive-keyring apt-transport-https

if ! command -v caddy >/dev/null 2>&1; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  apt-get update -qq
  apt-get install -y -qq caddy
fi

echo "==> Detecting network interfaces and IPs..."
DEFAULT_IFACE="$(ip -4 route show default | awk '{for(i=1;i<=NF;i++) if($i=="dev"){print $(i+1); exit}}')"
if [[ -z "$DEFAULT_IFACE" ]]; then
  echo "Could not determine default IPv4 interface" >&2
  exit 1
fi

# Detect dual-IP residential tunnel interface (e.g. Infrawire tun2socks on table 100 -> tun0).
EGRESS_IFACE="$DEFAULT_IFACE"
HAS_RESIDENTIAL_TUN=0
if ip link show tun0 >/dev/null 2>&1 && ip -4 route show table 100 2>/dev/null | grep -q 'dev tun0'; then
  EGRESS_IFACE="tun0"
  HAS_RESIDENTIAL_TUN=1
fi

# Inbound management IPv4 on the primary interface (for WireGuard UDP & Caddy HTTPS).
MGMT_IP="$(ip -4 -o addr show dev "$DEFAULT_IFACE" scope global | awk '{split($4,a,"/"); print a[1]; exit}')"
# Outbound public IPv4 as seen by websites (on dual-IP residential VPSes this is the ISP IP).
EGRESS_IP="$(curl -4 -fsS --max-time 8 https://api.ipify.org || echo "$MGMT_IP")"
if [[ -z "$MGMT_IP" ]]; then
  MGMT_IP="$EGRESS_IP"
fi

if [[ -z "$DOMAIN" ]]; then
  DOMAIN="${MGMT_IP//./-}.sslip.io"
fi

echo "    Primary interface : ${DEFAULT_IFACE}"
echo "    Egress interface  : ${EGRESS_IFACE} (residential_tun=${HAS_RESIDENTIAL_TUN})"
echo "    Inbound mgmt IP   : ${MGMT_IP}"
echo "    Outbound ISP IP   : ${EGRESS_IP}"
echo "    Hub HTTPS domain  : ${DOMAIN}"

echo "==> Enabling IPv4 forwarding and kernel hardening..."
cat >/etc/sysctl.d/99-browsish-wg-hub.conf <<'SYSCTL'
net.ipv4.ip_forward = 1
net.ipv4.conf.all.rp_filter = 0
net.ipv4.conf.default.rp_filter = 0
net.ipv4.tcp_syncookies = 1
net.ipv4.conf.all.accept_redirects = 0
net.ipv4.conf.default.accept_redirects = 0
net.ipv4.conf.all.send_redirects = 0
net.ipv4.conf.default.send_redirects = 0
net.ipv4.conf.all.accept_source_route = 0
net.ipv4.conf.default.accept_source_route = 0
SYSCTL

# Ensure UFW's own sysctl.conf does not disable IPv4 forwarding on reboot.
if [[ -f /etc/ufw/sysctl.conf ]]; then
  sed -i -E 's|^#?net/ipv4/ip_forward=.*|net/ipv4/ip_forward=1|' /etc/ufw/sysctl.conf
fi
sysctl --system >/dev/null

echo "==> Generating persistent server keys and bearer token..."
install -d -m 0700 /etc/browsish-wg-hub /var/lib/browsish-wg-hub
if [[ ! -f /etc/browsish-wg-hub/server.key ]]; then
  umask 077
  wg genkey > /etc/browsish-wg-hub/server.key
  chmod 0600 /etc/browsish-wg-hub/server.key
fi
wg pubkey < /etc/browsish-wg-hub/server.key > /etc/browsish-wg-hub/server.pub
chmod 0644 /etc/browsish-wg-hub/server.pub

if [[ ! -f /etc/browsish-wg-hub/token ]]; then
  umask 077
  openssl rand -hex 32 > /etc/browsish-wg-hub/token
  chmod 0600 /etc/browsish-wg-hub/token
fi

SERVER_PRIV="$(cat /etc/browsish-wg-hub/server.key)"
SERVER_PUB="$(cat /etc/browsish-wg-hub/server.pub)"
API_TOKEN="$(cat /etc/browsish-wg-hub/token)"
WG_SERVER_ADDR="$(WG_SUBNET="$WG_SUBNET" python3 -c 'import ipaddress, os; n = ipaddress.IPv4Network(os.environ["WG_SUBNET"], strict=False); print(f"{n.network_address + 1}/{n.prefixlen}")')"

echo "==> Writing /etc/wireguard/wg0.conf and routing hooks..."
install -d -m 0700 /etc/wireguard /usr/local/libexec/browsish-wg-hub

cat >/usr/local/libexec/browsish-wg-hub/wg0-up.sh <<UPHOOK
#!/usr/bin/env bash
set -euo pipefail
IFACE="\${1:-wg0}"
SUBNET="${WG_SUBNET}"
EGRESS_IF="${EGRESS_IFACE}"

# Keep WireGuard outer UDP packets (fwmark 0xca6c) and return traffic to WG clients on main.
while ip -4 rule del pref 95 2>/dev/null; do :; done
while ip -4 rule del pref 96 2>/dev/null; do :; done
ip -4 rule add pref 95 to "\$SUBNET" lookup main
ip -4 rule add pref 96 fwmark 0xca6c lookup main

# Bypass provider inbound-connmark chains (e.g. Infrawire IFW_RPROXY_PRE) for packets arriving
# from WireGuard clients so they route out table 100 / tun0 instead of leaking out eth0.
iptables -t mangle -D PREROUTING -i "\$IFACE" -j ACCEPT 2>/dev/null || true
iptables -t mangle -I PREROUTING 1 -i "\$IFACE" -j ACCEPT

# NAT WireGuard clients out the active egress interface + clamp TCP MSS for MTU 1280.
iptables -t nat -C POSTROUTING -s "\$SUBNET" -o "\$EGRESS_IF" -j MASQUERADE 2>/dev/null \
  || iptables -t nat -A POSTROUTING -s "\$SUBNET" -o "\$EGRESS_IF" -j MASQUERADE
iptables -t mangle -C FORWARD -i "\$IFACE" -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu 2>/dev/null \
  || iptables -t mangle -A FORWARD -i "\$IFACE" -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu
iptables -t mangle -C FORWARD -o "\$IFACE" -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu 2>/dev/null \
  || iptables -t mangle -A FORWARD -o "\$IFACE" -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu
UPHOOK
chmod 0755 /usr/local/libexec/browsish-wg-hub/wg0-up.sh

cat >/usr/local/libexec/browsish-wg-hub/wg0-down.sh <<DOWNHOOK
#!/usr/bin/env bash
set -u
IFACE="\${1:-wg0}"
SUBNET="${WG_SUBNET}"
EGRESS_IF="${EGRESS_IFACE}"

while ip -4 rule del pref 95 2>/dev/null; do :; done
while ip -4 rule del pref 96 2>/dev/null; do :; done
iptables -t mangle -D PREROUTING -i "\$IFACE" -j ACCEPT 2>/dev/null || true
iptables -t nat -D POSTROUTING -s "\$SUBNET" -o "\$EGRESS_IF" -j MASQUERADE 2>/dev/null || true
iptables -t mangle -D FORWARD -i "\$IFACE" -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu 2>/dev/null || true
iptables -t mangle -D FORWARD -o "\$IFACE" -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu 2>/dev/null || true
exit 0
DOWNHOOK
chmod 0755 /usr/local/libexec/browsish-wg-hub/wg0-down.sh

cat >/etc/wireguard/wg0.conf <<WGCONF
[Interface]
Address = ${WG_SERVER_ADDR}
ListenPort = ${WG_PORT}
PrivateKey = ${SERVER_PRIV}
FwMark = 0xca6c
SaveConfig = false
PostUp = /usr/local/libexec/browsish-wg-hub/wg0-up.sh %i
PostDown = /usr/local/libexec/browsish-wg-hub/wg0-down.sh %i
WGCONF
chmod 0600 /etc/wireguard/wg0.conf

# Order wg-quick@wg0 after Infrawire's residential tunnel service when present.
install -d -m 0755 /etc/systemd/system/wg-quick@wg0.service.d
cat >/etc/systemd/system/wg-quick@wg0.service.d/browsish.conf <<'DROPIN'
[Unit]
After=network-online.target ifw-residential-proxy.service
Wants=network-online.target
DROPIN

echo "==> Configuring strict UFW firewall..."
ufw --force reset >/dev/null
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw default deny routed >/dev/null

# Inbound services only: rate-limited SSH, Caddy HTTP/HTTPS, WireGuard UDP.
ufw deny in on wg0 comment 'Block WG clients from VPS host services' >/dev/null
ufw limit 22/tcp comment 'SSH (rate limited)' >/dev/null
ufw allow 80/tcp comment 'Caddy ACME HTTP-01' >/dev/null
ufw allow 443/tcp comment 'Browsish WG Hub HTTPS' >/dev/null
ufw allow "${WG_PORT}/udp" comment 'Browsish WireGuard' >/dev/null

# Isolate browser containers on wg0: deny lateral/RFC1918/metadata routing before allowing internet egress.
ufw route deny in on wg0 to 10.0.0.0/8 comment 'Block RFC1918 & peer-to-peer' >/dev/null
ufw route deny in on wg0 to 172.16.0.0/12 comment 'Block RFC1918' >/dev/null
ufw route deny in on wg0 to 192.168.0.0/16 comment 'Block RFC1918' >/dev/null
ufw route deny in on wg0 to 169.254.0.0/16 comment 'Block link-local & cloud metadata' >/dev/null
ufw route deny in on wg0 to 100.64.0.0/10 comment 'Block CGNAT' >/dev/null
ufw route deny in on wg0 to 127.0.0.0/8 comment 'Block loopback' >/dev/null
ufw route allow in on wg0 out on "${EGRESS_IFACE}" comment "WG clients -> ${EGRESS_IFACE}" >/dev/null

ufw --force enable >/dev/null
ufw status numbered

if [[ -s /root/.ssh/authorized_keys ]] && grep -qE '^(ssh-|ecdsa-)' /root/.ssh/authorized_keys; then
  echo "==> Hardening SSH (key-only authentication)..."
  install -d -m 0755 /etc/ssh/sshd_config.d
  cat >/etc/ssh/sshd_config.d/99-browsish-hardening.conf <<'SSHCONF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
PubkeyAuthentication yes
X11Forwarding no
MaxAuthTries 4
SSHCONF
  if sshd -t; then
    systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
    echo "    SSH password authentication disabled (key-only)."
  else
    rm -f /etc/ssh/sshd_config.d/99-browsish-hardening.conf
    echo "    Warning: sshd -t failed; reverted SSH hardening file." >&2
  fi
else
  echo "    Skipping SSH password disable (no key found in /root/.ssh/authorized_keys)."
fi

systemctl enable unattended-upgrades >/dev/null 2>&1 || true

systemctl daemon-reload
systemctl enable wg-quick@wg0 >/dev/null
systemctl restart wg-quick@wg0

echo "==> Installing browsish-wg-hub daemon and systemd unit..."
install -m 0755 "$DAEMON_SRC" /usr/local/bin/browsish-wg-hub

cat >/etc/browsish-wg-hub/env <<ENVFILE
HUB_BIND_HOST=127.0.0.1
HUB_BIND_PORT=${HUB_LOCAL_PORT}
HUB_WG_IFACE=wg0
HUB_SUBNET=${WG_SUBNET}
HUB_ENDPOINT=${MGMT_IP}:${WG_PORT}
HUB_PUBLIC_IP=${EGRESS_IP}
HUB_ALLOWED_IPS=0.0.0.0/0
HUB_MTU=1280
HUB_KEEPALIVE=25
HUB_PEER_TTL_SECONDS=86400
HUB_API_TOKEN_FILE=/etc/browsish-wg-hub/token
HUB_SERVER_PUBKEY_FILE=/etc/browsish-wg-hub/server.pub
HUB_STATE_FILE=/var/lib/browsish-wg-hub/peers.json
ENVFILE
chmod 0600 /etc/browsish-wg-hub/env

cat >/etc/systemd/system/browsish-wg-hub.service <<'UNIT'
[Unit]
Description=Browsish Dynamic WireGuard Peer Hub
After=network-online.target wg-quick@wg0.service
Wants=network-online.target wg-quick@wg0.service

[Service]
Type=simple
EnvironmentFile=/etc/browsish-wg-hub/env
ExecStart=/usr/bin/python3 /usr/local/bin/browsish-wg-hub
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable browsish-wg-hub >/dev/null
systemctl restart browsish-wg-hub

echo "==> Configuring Caddy automatic HTTPS on https://${DOMAIN}..."
cat >/etc/caddy/Caddyfile <<CADDY
${DOMAIN} {
    reverse_proxy 127.0.0.1:${HUB_LOCAL_PORT}
}
CADDY

systemctl enable caddy >/dev/null
systemctl restart caddy

echo "==> Verifying local hub health..."
sleep 1
curl -fsS "http://127.0.0.1:${HUB_LOCAL_PORT}/healthz"
echo ""

echo "==> Verifying HTTPS hub health (waiting up to 25s for Let's Encrypt cert)..."
HTTPS_OK=0
for _ in $(seq 1 12); do
  if curl -fsS --max-time 5 "https://${DOMAIN}/healthz" >/dev/null 2>&1; then
    HTTPS_OK=1
    break
  fi
  sleep 2
done

POOL_JSON="$(HUB_ID="$HUB_ID" HUB_LABEL="$HUB_LABEL" HUB_REGION="$HUB_REGION" \
  EGRESS_IP="$EGRESS_IP" DOMAIN="$DOMAIN" API_TOKEN="$API_TOKEN" \
  MGMT_IP="$MGMT_IP" WG_PORT="$WG_PORT" SERVER_PUB="$SERVER_PUB" \
  python3 - <<'PY'
import json, os
print(json.dumps([{
    "id": os.environ["HUB_ID"],
    "label": os.environ["HUB_LABEL"],
    "region": os.environ["HUB_REGION"],
    "publicIp": os.environ["EGRESS_IP"],
    "hubUrl": "https://" + os.environ["DOMAIN"],
    "hubToken": os.environ["API_TOKEN"],
    "endpoint": os.environ["MGMT_IP"] + ":" + os.environ["WG_PORT"],
    "peerPublicKey": os.environ["SERVER_PUB"],
    "allowedIps": ["0.0.0.0/0"],
    "mtu": 1280,
    "persistentKeepalive": 25,
}], indent=2))
PY
)"

cat >/etc/browsish-wg-hub/pool-entry.json <<POOL
${POOL_JSON}
POOL
chmod 0600 /etc/browsish-wg-hub/pool-entry.json

echo ""
echo "======================================================================"
if [[ "$HTTPS_OK" == "1" ]]; then
  echo "Browsish WireGuard Hub is LIVE at https://${DOMAIN}/healthz"
else
  echo "Hub daemon is running; HTTPS cert on https://${DOMAIN} is still issuing (check: journalctl -u caddy -n 30)"
fi
echo "======================================================================"
echo ""
echo "ISP_EGRESS_POOL JSON (saved to /etc/browsish-wg-hub/pool-entry.json):"
echo ""
echo "$POOL_JSON"
echo ""
echo "Upload to your Cloudflare Worker from deploy/cloudflare/:"
echo "  PAYLOAD='<json above>'"
echo "  pnpm exec cf workers secrets update ISP_EGRESS_POOL --worker browsish --type secret_text --text \"\$PAYLOAD\""
echo ""
