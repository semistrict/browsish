#!/usr/bin/env bash
# GCE VM startup script for Browsish browser VMs.
# Reads the per-deployment agent token and default image from GCE instance metadata,
# hardens host networking so Chrome (uid 1000) cannot reach the GCE metadata server
# or the VM control agent on port 4751, and starts `browsish-vm-agent.service`.
set -euo pipefail

meta() {
  curl -fsS -H "Metadata-Flavor: Google" \
    "http://metadata.google.internal/computeMetadata/v1/instance/attributes/$1" 2>/dev/null || true
}

VM_AGENT_TOKEN="$(meta browsish-agent-token)"
BROWSISH_CHROME_IMAGE="$(meta browsish-chrome-image)"
VM_AGENT_PORT="${VM_AGENT_PORT:-4751}"

if [[ -z "$VM_AGENT_TOKEN" ]]; then
  echo "browsish startup: missing browsish-agent-token metadata attribute" >&2
  exit 1
fi

# Ensure required kernel modules are loaded for cladefs (FUSE + loop + XFS) and TUN/WireGuard.
modprobe fuse 2>/dev/null || true
modprobe loop 2>/dev/null || true
modprobe xfs 2>/dev/null || true
modprobe tun 2>/dev/null || true
modprobe wireguard 2>/dev/null || true

# Defense in depth: block Chrome's UID (1000) from talking to GCE metadata server
# (169.254.169.254) or the local VM control agent (TCP 4751).
if command -v iptables >/dev/null 2>&1; then
  iptables -C OUTPUT -m owner --uid-owner 1000 -d 169.254.169.254/32 -j REJECT 2>/dev/null || \
    iptables -I OUTPUT 1 -m owner --uid-owner 1000 -d 169.254.169.254/32 -j REJECT
  iptables -C OUTPUT -m owner --uid-owner 1000 -p tcp --dport "$VM_AGENT_PORT" -j REJECT 2>/dev/null || \
    iptables -I OUTPUT 1 -m owner --uid-owner 1000 -p tcp --dport "$VM_AGENT_PORT" -j REJECT
fi

# Authenticate Docker to Artifact Registry via VM service account (pull-only).
if [[ -n "$BROWSISH_CHROME_IMAGE" ]]; then
  REGISTRY="${BROWSISH_CHROME_IMAGE%%/*}"
  if [[ "$REGISTRY" == *-docker.pkg.dev ]]; then
    gcloud auth configure-docker "$REGISTRY" --quiet >/dev/null 2>&1 || true
  fi
fi

mkdir -p /run/browsish-agent
chmod 0700 /run/browsish-agent
cat > /run/browsish-agent/env <<EOF
VM_AGENT_TOKEN=${VM_AGENT_TOKEN}
VM_AGENT_PORT=${VM_AGENT_PORT}
BROWSISH_CHROME_IMAGE=${BROWSISH_CHROME_IMAGE}
EOF
chmod 0600 /run/browsish-agent/env

systemctl daemon-reload
systemctl enable --now browsish-vm-agent.service
