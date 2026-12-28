#!/usr/bin/env bash
# Ships Browsish to Google Cloud (Cloud Run + Cloud SQL PostgreSQL + GCS + GCE browser VM pool).
#
# Usage:
#   GCP_PROJECT=my-proj GCP_REGION=us-central1 scripts/ship-gcp.sh [options]
#
# Options:
#   --chrome DIR            Build & push a new browsish-chrome image from a Chrome bundle directory
#                           (output of chromium/build_single_binary.sh --chrome) and bake a GCE VM image.
#   --chrome-image URI      Use an existing browsish-chrome image URI in Artifact Registry.
#   --bake-vm-image         Rebuild the pre-baked GCE browser VM image family even without --chrome.
#   --skip-terraform        Build/push control-plane image and update Cloud Run directly via gcloud.
#   --skip-tests            Skip typecheck/unit test gate before building.
#   -h, --help              Show this help.
#
# Configuration may come from the environment or $BROWSISH_GCP_ENV
# (default ~/.config/browsish/gcp.env, KEY=value lines outside any git checkout):
#   GCP_PROJECT, GCP_REGION (default us-central1), GCP_ZONE (default <region>-a),
#   GCP_NAME_PREFIX (default browsish), TF_BIN (auto-detects tofu or terraform).
set -euo pipefail

say() { printf '\n==> %s\n' "$*"; }
die() { echo "ship-gcp.sh: $*" >&2; exit 1; }

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

gcp_env="${BROWSISH_GCP_ENV:-$HOME/.config/browsish/gcp.env}"
# shellcheck source=/dev/null
if [[ -f $gcp_env ]]; then set -a; . "$gcp_env"; set +a; fi

chrome_dir=""
chrome_image="${BROWSISH_CHROME_IMAGE:-}"
bake_vm_image=0
skip_terraform=0
skip_tests=0

while (($#)); do
  case "$1" in
    --chrome) chrome_dir="$(cd "${2:?--chrome DIR}" && pwd)"; bake_vm_image=1; shift ;;
    --chrome-image) chrome_image="${2:?--chrome-image URI}"; shift ;;
    --bake-vm-image) bake_vm_image=1 ;;
    --skip-terraform) skip_terraform=1 ;;
    --skip-tests) skip_tests=1 ;;
    -h | --help) sed -n '2,/^set -euo/{/^set -euo/d; s/^# \{0,1\}//; p;}' "$0"; exit 0 ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
  shift
done

: "${GCP_PROJECT:?set GCP_PROJECT (env or $gcp_env)}"
GCP_REGION="${GCP_REGION:-us-central1}"
GCP_ZONE="${GCP_ZONE:-${GCP_REGION}-a}"
NAME_PREFIX="${GCP_NAME_PREFIX:-browsish}"

TF_BIN="${TF_BIN:-}"
if [[ -z $TF_BIN ]]; then
  if command -v tofu >/dev/null 2>&1; then
    TF_BIN="tofu"
  elif command -v terraform >/dev/null 2>&1; then
    TF_BIN="terraform"
  fi
fi

sha="$(git rev-parse --short=12 HEAD)"
registry="${GCP_REGION}-docker.pkg.dev/${GCP_PROJECT}/${NAME_PREFIX}"
cp_image="${registry}/control-plane:${sha}"
if [[ -z $chrome_image ]]; then
  chrome_image="${registry}/browsish-chrome:${sha}"
fi

if (( !skip_tests )); then
  say "Running typechecks and tests (@browsish/control-plane + browsish-gcp)"
  pnpm install --frozen-lockfile --silent
  pnpm --filter @browsish/control-plane run typecheck
  pnpm --filter browsish-gcp run typecheck
  pnpm --filter browsish-gcp run test
fi

tf_dir="$root/deploy/gcp/terraform"
ensure_tf_auth() {
  if [[ -z ${GOOGLE_OAUTH_ACCESS_TOKEN:-} && -z ${GOOGLE_APPLICATION_CREDENTIALS:-} ]]; then
    if ! gcloud auth application-default print-access-token >/dev/null 2>&1; then
      export GOOGLE_OAUTH_ACCESS_TOKEN="$(gcloud auth print-access-token)"
    fi
  fi
}

say "Configuring Docker authentication for ${GCP_REGION}-docker.pkg.dev"
gcloud auth configure-docker "${GCP_REGION}-docker.pkg.dev" --quiet

# Ensure Artifact Registry repository exists (managed by Terraform when enabled).
if (( !skip_terraform )); then
  [[ -n $TF_BIN ]] || die "neither 'tofu' nor 'terraform' found in PATH (or pass --skip-terraform)"
  [[ -f "$tf_dir/terraform.tfvars" ]] || die "missing $tf_dir/terraform.tfvars (copy from terraform.tfvars.example)"
  ensure_tf_auth
  say "Bootstrapping Artifact Registry via ${TF_BIN}"
  (
    cd "$tf_dir"
    "$TF_BIN" init
    "$TF_BIN" apply -auto-approve \
      -target=google_project_service.enabled \
      -target=google_artifact_registry_repository.browsish \
      -var="project_id=${GCP_PROJECT}" \
      -var="region=${GCP_REGION}" \
      -var="zone=${GCP_ZONE}" \
      -var="name_prefix=${NAME_PREFIX}" \
      -var="control_plane_image=${cp_image}" \
      -var="browser_chrome_image=${chrome_image}"
  )
elif ! gcloud artifacts repositories describe "$NAME_PREFIX" \
  --project="$GCP_PROJECT" --location="$GCP_REGION" >/dev/null 2>&1; then
  say "Creating Artifact Registry repository ${NAME_PREFIX} in ${GCP_REGION}"
  gcloud services enable artifactregistry.googleapis.com --project="$GCP_PROJECT"
  gcloud artifacts repositories create "$NAME_PREFIX" \
    --project="$GCP_PROJECT" \
    --location="$GCP_REGION" \
    --repository-format=docker \
    --description="Browsish control-plane and browsish-chrome container images"
fi

if [[ -n $chrome_dir ]]; then
  say "Staging Chrome bundle and building browsish-chrome image (${chrome_image})"
  cf_dir="$root/deploy/cloudflare"
  bin_dir="$cf_dir/bin"
  mkdir -p "$bin_dir"
  if [[ "$chrome_dir" != "$bin_dir/browsish-chrome" ]]; then
    rm -rf "$bin_dir/browsish-chrome"
    cp -a "$chrome_dir" "$bin_dir/browsish-chrome"
  fi
  rm -rf "$bin_dir/browsish-chrome/client-dist" "$bin_dir/browsish-chrome/webauthn-ext"
  touch -r "$bin_dir/browsish-chrome/chrome" "$bin_dir/browsish-chrome"
  pnpm --filter browsish-client run build
  rm -rf "$bin_dir/client-dist"
  cp -a client/dist "$bin_dir/client-dist"
  pnpm --filter @loopin/extension run build:browsish
  rm -rf "$bin_dir/loopin-ext"
  cp -a apps/extension/dist-browsish "$bin_dir/loopin-ext"
  scripts/build-exitd-linux.sh
  docker build --platform linux/amd64 -t "$chrome_image" -f "$cf_dir/Dockerfile" "$cf_dir"
  docker push "$chrome_image"
fi

say "Building and pushing Cloud Run control-plane image (${cp_image})"
docker build --platform linux/amd64 -t "$cp_image" -f "$root/deploy/gcp/Dockerfile" "$root"
docker push "$cp_image"

if (( !skip_terraform )); then
  ensure_tf_auth
  say "Applying Terraform/OpenTofu (${TF_BIN}) in deploy/gcp/terraform"
  (
    cd "$tf_dir"
    "$TF_BIN" apply -auto-approve \
      -var="project_id=${GCP_PROJECT}" \
      -var="region=${GCP_REGION}" \
      -var="zone=${GCP_ZONE}" \
      -var="name_prefix=${NAME_PREFIX}" \
      -var="control_plane_image=${cp_image}" \
      -var="browser_chrome_image=${chrome_image}"
  )
else
  say "Updating Cloud Run service ${NAME_PREFIX} directly via gcloud"
  gcloud run services update "$NAME_PREFIX" \
    --project="$GCP_PROJECT" \
    --region="$GCP_REGION" \
    --image="$cp_image" \
    --update-env-vars="BROWSISH_CHROME_IMAGE=${chrome_image}"
fi

if (( bake_vm_image )); then
  say "Baking pre-pulled GCE browser VM image (${NAME_PREFIX}-browser)"
  vm_sa="${NAME_PREFIX}-vm@${GCP_PROJECT}.iam.gserviceaccount.com"
  GCP_PROJECT="$GCP_PROJECT" \
  GCP_ZONE="$GCP_ZONE" \
  BROWSISH_CHROME_IMAGE="$chrome_image" \
    "$root/deploy/gcp/vm/build-image.sh" \
      --family "${NAME_PREFIX}-browser" \
      --network "${NAME_PREFIX}-vpc" \
      --subnet "${NAME_PREFIX}-subnet-${GCP_REGION}" \
      --service-account "$vm_sa"
fi

service_url="$(gcloud run services describe "$NAME_PREFIX" \
  --project="$GCP_PROJECT" --region="$GCP_REGION" --format='value(status.url)')"

say "Verifying Cloud Run health at ${service_url}/_browsish/health"
curl -fsS --max-time 15 "${service_url}/_browsish/health"
echo

say "Shipped Browsish GCP (${sha}) -> ${service_url}"
