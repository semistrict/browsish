#!/usr/bin/env bash
# One-command idempotent installer for a Browsish ISP WireGuard Hub on Ubuntu/Debian.
#
# Sets up:
#   1. Kernel WireGuard (`wg0` on UDP 51820, subnet 10.99.0.0/16 = 65,533 concurrent browsers)
#      with IPv4 forwarding, MASQUERADE onto the default egress interface (works on both
#      standard VPSes and dual-IP residential VPSes like Infrawire), and TCP MSS clamping.
#   2. `browsish-wg-hub.service` on 127.0.0.1:8443 for dynamic per-container peer minting.
#   3. Caddy automatic Let's Encrypt HTTPS on :443 (defaults to `<mgmt-ip-dashed>.sslip.io`
#      or a custom `--domain`, so Cloudflare Workers can reach it over real TLS with zero DNS work).
#   4. Prints the exact `ISP_EGRESS_POOL` JSON and `cf workers secrets update` command.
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
      sed -n '2,20p' "$0"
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

echo "==> Installing WireGuard, iptables, python3, and Caddy..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq wireguard-tools iptables python3 curl ca-certificates openssl gnupg debian-keyring debian-archive-keyring apt-transport-https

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
  echo "Could not determine default IPv4 egress interface" >&2
  exit 1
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

echo "    Default interface : ${DEFAULT_IFACE}"
echo "    Inbound mgmt IP   : ${MGMT_IP}"
echo "    Outbound ISP IP   : ${EGRESS_IP}"
echo "    Hub HTTPS domain  : ${DOMAIN}"

echo "==> Enabling IPv4 forwarding..."
cat >/etc/sysctl.d/99-browsish-wg-hub.conf <<'SYSCTL'
net.ipv4.ip_forward = 1
net.ipv4.conf.all.rp_filter = 0
net.ipv4.conf.default.rp_filter = 0
SYSCTL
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

echo "==> Writing /etc/wireguard/wg0.conf..."
install -d -m 0700 /etc/wireguard
cat >/etc/wireguard/wg0.conf <<WGCONF
[Interface]
Address = ${WG_SERVER_ADDR}
ListenPort = ${WG_PORT}
PrivateKey = ${SERVER_PRIV}
SaveConfig = false
PostUp = iptables -t nat -A POSTROUTING -s ${WG_SUBNET} -o ${DEFAULT_IFACE} -j MASQUERADE; iptables -A FORWARD -i %i -j ACCEPT; iptables -A FORWARD -o %i -m state --state RELATED,ESTABLISHED -j ACCEPT; iptables -t mangle -A FORWARD -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu
PostDown = iptables -t nat -D POSTROUTING -s ${WG_SUBNET} -o ${DEFAULT_IFACE} -j MASQUERADE; iptables -D FORWARD -i %i -j ACCEPT; iptables -D FORWARD -o %i -m state --state RELATED,ESTABLISHED -j ACCEPT; iptables -t mangle -D FORWARD -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu
WGCONF
chmod 0600 /etc/wireguard/wg0.conf

if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  echo "==> Opening UFW ports 22/tcp, 80/tcp, 443/tcp, ${WG_PORT}/udp..."
  ufw allow 22/tcp >/dev/null
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
  ufw allow "${WG_PORT}/udp" >/dev/null
fi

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

echo "==> Verifying HTTPS hub health (waiting up to 20s for Let's Encrypt cert)..."
HTTPS_OK=0
for _ in $(seq 1 10); do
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
