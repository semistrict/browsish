#!/usr/bin/env bash
# Builds a pre-baked GCE browser VM image containing Docker, Node 22, `browsish-vm-agent`,
# and the `browsish-chrome` container image already pulled into local Docker storage so
# both warm standby VMs and on-demand cold boots launch with zero image pull latency.
#
# Usage:
#   GCP_PROJECT=... GCP_ZONE=us-central1-a BROWSISH_CHROME_IMAGE=us-central1-docker.pkg.dev/.../browsish-chrome:sha \
#     ./deploy/gcp/vm/build-image.sh [--family browsish-browser] [--network browsish-vpc] [--subnet browsish-subnet]
set -euo pipefail

: "${GCP_PROJECT:?set GCP_PROJECT}"
: "${GCP_ZONE:?set GCP_ZONE}"
: "${BROWSISH_CHROME_IMAGE:?set BROWSISH_CHROME_IMAGE}"

IMAGE_FAMILY="browsish-browser"
NETWORK="default"
SUBNET=""
MACHINE_TYPE="e2-standard-4"
DISK_SIZE_GB="30"
SERVICE_ACCOUNT=""

while (($#)); do
  case "$1" in
    --family) IMAGE_FAMILY="${2:?}"; shift ;;
    --network) NETWORK="${2:?}"; shift ;;
    --subnet) SUBNET="${2:?}"; shift ;;
    --machine-type) MACHINE_TYPE="${2:?}"; shift ;;
    --service-account) SERVICE_ACCOUNT="${2:?}"; shift ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
  shift
done

STAMP="$(date -u +%Y%m%d-%H%M%S)"
IMAGE_NAME="${IMAGE_FAMILY}-${STAMP}"
BUILDER_VM="browsish-img-builder-${STAMP}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

cleanup() {
  gcloud compute instances delete "$BUILDER_VM" \
    --project="$GCP_PROJECT" --zone="$GCP_ZONE" --quiet >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "==> Creating temporary GCE image builder VM: $BUILDER_VM"
CREATE_ARGS=(
  compute instances create "$BUILDER_VM"
  --project="$GCP_PROJECT"
  --zone="$GCP_ZONE"
  --machine-type="$MACHINE_TYPE"
  --image-family=debian-13
  --image-project=debian-cloud
  --boot-disk-size="${DISK_SIZE_GB}GB"
  --boot-disk-type=pd-balanced
  --scopes=cloud-platform
  --network="$NETWORK"
  --tags=browsish-img-builder
  --no-address
)
if [[ -n "$SUBNET" ]]; then
  CREATE_ARGS+=(--subnet="$SUBNET")
fi
if [[ -n "$SERVICE_ACCOUNT" ]]; then
  CREATE_ARGS+=(--service-account="$SERVICE_ACCOUNT")
fi
gcloud "${CREATE_ARGS[@]}"

echo "==> Waiting for IAP SSH on $BUILDER_VM"
for _ in $(seq 1 40); do
  if gcloud compute ssh "$BUILDER_VM" --project="$GCP_PROJECT" --zone="$GCP_ZONE" --tunnel-through-iap --command="true" >/dev/null 2>&1; then
    break
  fi
  sleep 4
done

echo "==> Uploading browsish-vm-agent files"
gcloud compute scp \
  "$SCRIPT_DIR/browsish-vm-agent.mjs" \
  "$SCRIPT_DIR/browsish-vm-agent.service" \
  "$BUILDER_VM:/tmp/" \
  --project="$GCP_PROJECT" --zone="$GCP_ZONE" --tunnel-through-iap

echo "==> Installing Docker, Node 22, kernel tools, agent, and pre-pulling $BROWSISH_CHROME_IMAGE"
REGISTRY="${BROWSISH_CHROME_IMAGE%%/*}"
gcloud compute ssh "$BUILDER_VM" --project="$GCP_PROJECT" --zone="$GCP_ZONE" --tunnel-through-iap --command="sudo bash -euo pipefail -s" <<EOF
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends \
  ca-certificates curl gnupg iptables xfsprogs fuse3 wireguard-tools

# Docker CE
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/debian/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
chmod a+r /etc/apt/keyrings/docker.gpg
CODENAME="\$(. /etc/os-release && echo "\$VERSION_CODENAME")"
echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/debian \${CODENAME} stable" \
  > /etc/apt/sources.list.d/docker.list

# Node 22
curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg
echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" \
  > /etc/apt/sources.list.d/nodesource.list

apt-get update
apt-get install -y --no-install-recommends docker-ce docker-ce-cli containerd.io nodejs
rm -rf /var/lib/apt/lists/*

# Raise vm.max_map_count for cladefsd memory-mapped extent windows
printf 'vm.max_map_count = 1048576\n' > /etc/sysctl.d/99-browsish.conf
sysctl --system >/dev/null 2>&1 || true

systemctl enable docker
systemctl start docker

# Install VM control agent
mkdir -p /opt/browsish-vm-agent
install -m 0755 /tmp/browsish-vm-agent.mjs /opt/browsish-vm-agent/browsish-vm-agent.mjs
install -m 0644 /tmp/browsish-vm-agent.service /etc/systemd/system/browsish-vm-agent.service
rm -f /tmp/browsish-vm-agent.mjs /tmp/browsish-vm-agent.service

# Pre-pull browsish-chrome image into local Docker cache
if [[ "${REGISTRY}" == *-docker.pkg.dev ]]; then
  gcloud auth configure-docker "${REGISTRY}" --quiet
fi
docker pull --platform linux/amd64 "${BROWSISH_CHROME_IMAGE}"
docker system prune -f >/dev/null 2>&1 || true
EOF

echo "==> Stopping builder VM and cutting GCE image: $IMAGE_NAME (family: $IMAGE_FAMILY)"
gcloud compute instances stop "$BUILDER_VM" --project="$GCP_PROJECT" --zone="$GCP_ZONE"
gcloud compute images create "$IMAGE_NAME" \
  --project="$GCP_PROJECT" \
  --source-disk="$BUILDER_VM" \
  --source-disk-zone="$GCP_ZONE" \
  --family="$IMAGE_FAMILY" \
  --description="Browsish pre-baked browser VM image (${BROWSISH_CHROME_IMAGE})"

echo "==> Built GCE image: projects/${GCP_PROJECT}/global/images/${IMAGE_NAME}"
