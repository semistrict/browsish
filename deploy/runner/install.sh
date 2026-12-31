#!/usr/bin/env bash
# Run on the Linux runner as a Docker user with sudo. Existing tokens are preserved.
set -euo pipefail
cd "$(dirname "$0")"
dir=/var/lib/browsish-runner
conf=/etc/browsish-runner
if [[ -n ${KERNEL:-} ]]; then
  sha=${KERNEL_SHA256:?set the expected kernel SHA256}
else
  info=$("${HOTBED:-hotbed}" worker kernel --json)
  KERNEL=$(jq -er .data.path <<<"$info")
  sha=$(jq -er .data.sha256 <<<"$info")
fi
[[ $sha =~ ^[0-9a-f]{64}$ ]]
./build.sh
sudo install -d -m700 "$conf" "$dir"/{bucket,disk,ephemeral}
sudo install -m600 "$KERNEL" "$dir/kernel.next"
echo "$sha  $dir/kernel.next" | sudo sha256sum -c -
sudo mv "$dir/kernel.next" "$dir/kernel"
sudo install -m600 cladefs.toml "$conf/"
sudo sh -ec 'umask 077
test -f /var/lib/browsish-runner/master.key || openssl rand 32 > /var/lib/browsish-runner/master.key
test -f /etc/browsish-runner/token || openssl rand -hex 32 > /etc/browsish-runner/token'
sudo install -m644 browsish-{vm,runner}.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable browsish-runner
sudo systemctl restart browsish-runner
