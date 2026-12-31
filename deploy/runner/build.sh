#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
CGO_ENABLED=0 go build -trimpath -o "$out/init" ./guest
go build -trimpath -o "$out/runner" .
docker build -t browsish-local-boot -f ../cloudflare/Dockerfile.boot ../cloudflare
cid=$(docker create browsish-local-boot)
trap 'docker rm "$cid" >/dev/null; rm -rf "$out"' EXIT
chmod 755 "$out/init"
docker cp "$out/init" "$cid:/init"
docker export "$cid" > "$out/boot.tar"
sudo install -d -m700 /var/lib/browsish-runner
sudo install -m600 "$out/boot.tar" /var/lib/browsish-runner/
sudo install -m755 "$out/runner" /usr/local/bin/browsish-runner
