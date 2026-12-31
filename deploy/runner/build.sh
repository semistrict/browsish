#!/usr/bin/env bash
set -euo pipefail
# --guest exports just the operator-approved image for Hotbed fleet nodes.
guest=""
if [[ $# == 2 && $1 == --guest ]]; then
  guest="$(realpath -m "$2")"
elif (( $# )); then
  echo "usage: $0 [--guest OUTPUT.tar]" >&2
  exit 2
fi
cd "$(dirname "$0")"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
CGO_ENABLED=0 go build -trimpath -o "$out/init" ./guest
docker build -t browsish-local-boot -f ../cloudflare/Dockerfile.boot ../cloudflare
cid=$(docker create browsish-local-boot)
trap 'docker rm "$cid" >/dev/null; rm -rf "$out"' EXIT
chmod 755 "$out/init"
docker cp "$out/init" "$cid:/init"
docker export "$cid" > "$out/boot.tar"
if [[ -n $guest ]]; then
  install -m600 "$out/boot.tar" "$guest"
  sha256sum "$guest"
  exit 0
fi
go build -trimpath -o "$out/runner" .
sudo install -d -m700 /var/lib/browsish-runner
sudo install -m600 "$out/boot.tar" /var/lib/browsish-runner/
sudo install -m755 "$out/runner" /usr/local/bin/browsish-runner
