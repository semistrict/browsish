# Run Browsish browsers on a Linux node

The Cloudflare Worker still authenticates users, enforces sharing and quotas, schedules sleep
and checkpoints, and stores encrypted profiles in R2. Selected browser instances run in
Firecracker guests on the operator's node. Deployments still use Cloudflare Containers for the
one-time runtime import and warm-up. Unselected instances stay on Cloudflare.

This uses Hotbed's guest kernel and the same machined and Firecracker binaries, with a separate
machined service, local disk store, cgroups and VM UIDs. No build session, repo checkout,
Git credentials, or connection to the Hotbed controller is involved. Each VM starts from the
small Browsish boot image and mounts the deployed runtime from R2 using the existing
`browsish-runtime` script. Keep the node's boot image in sync when changing that script,
`browsish-volume`, the pinned cladefs binaries or the boot Dockerfile.

## Install

Use a trusted Linux amd64 host with KVM, systemd, Docker, Go 1.27, jq, Python 3 and the
matching Hotbed installation of `/usr/local/bin/machined`, `/usr/local/bin/firecracker` and the
guest kernel. Reserve VM UIDs starting at 500000 separately from other services. Guest kernels
need virtio-extent, vsock, FUSE, loop and XFS. Allow room for each 2-vCPU, 4 GiB guest, its
20 GiB sparse disk and the host's workload. The default limit is one concurrent guest.
To change it, override the runner unit's ExecStart with the desired `-limit` and restart it.

From the repository root, run as a Docker user with sudo access.

```sh
deploy/runner/install.sh
sudo python3 deploy/runner/smoke.py
```

The installer uses `hotbed worker kernel --json` (override the CLI with `HOTBED`). For older
CLIs supply both `KERNEL` and `KERNEL_SHA256` for a matching managed vmlinux. The installer
checks the private copy against the digest. It preserves existing keys. Run the smoke check
with a free slot. It uses a guest-local bucket, verifies cladefs and HTTP, then removes the VM.

## Connect

1. Create a named Cloudflare Tunnel with a dedicated HTTPS hostname pointing to
   `http://127.0.0.1:4751` on the node. Enable WebSockets and bypass caching for the whole
   hostname. Use a hostname that does not match a Browsish Worker route. Keep the origin
   loopback-only. Never expose the machined socket, guest ports or Docker socket.
2. On the node, prepare a private JSON file. Use the actual instance ID from the browser's
   `_browsish/status`, not a share link or dashboard slug. Replace the example origin and ID.

   ```sh
   umask 077
   mkdir -p ~/.config/browsish
   sudo cat /etc/browsish-runner/token | jq -Rn \
     '{origin:"https://runner.example.com", token:input, instances:["example-instance-id"]}' \
     > ~/.config/browsish/runner.json
   ```

3. With the production Cloudflare login and account settings described in
   [DEPLOY.md](../../docs/DEPLOY.md), from a clean checkout of origin/main run

   ```sh
   scripts/ship.sh cloudflare --runner ~/.config/browsish/runner.json
   ```

   This writes the JSON as the Worker's `BROWSISH_RUNNER` secret. Subsequent ships keep it.
   Start with one disposable test browser. Sleep it first if already running. On wake check
   `runner: "self-hosted"` and `ready: true` in its status. Verify a page loads, input and CDP
   work, and a cookie and local storage survive sleep and wake with
   [test-profile-volume.mjs](../cloudflare/test-profile-volume.mjs).
4. Add IDs to the list or set `instances` to the string `"*"` for every browser. Ship with
   the file again. A full or unreachable node, or a runtime still being imported, fails the
   selected boot without starting a paid browser. Existing VMs finish on their current host.
   For rollback ship with `instances: []`, sleep every running self-hosted browser, then wake
   on Cloudflare. Drain before changing the origin, rotating keys or removing the secret.

## Operations and trust

The Worker saves a random ID for each VM in the browser's Durable Object before starting it.
Only authenticated requests may act on that ID. Guest commands travel over host-only vsock.
The three forwarded ports carry the browser, MCP and desktop bridge traffic. The node reaps
exited guests and stops a VM if the Worker stops renewing its lease for 15 minutes. A normal
sleep waits for profile upload before destruction. A failed host can lose recent unsynced
writes. The next boot takes the profile with a higher placement token.

Treat the node and tunnel as production infrastructure. The node processes cleartext browser
data, and the guest needs the same R2 credentials and master key as a Cloudflare boot. The
runner token authorizes guest commands. Keep it out of logs and source control. The VM network
allows globally routable destinations through machined. Direct browsing uses the node's public
IP. Verify exit-node behavior separately before relying on it. Some kernels need the image's
userspace WireGuard fallback and machined may restrict UDP.

Inspect `systemctl status browsish-runner browsish-vm` and
`journalctl -u browsish-runner -u browsish-vm`. Restarting browsish-vm terminates guests.
Drain first. A runner restart interrupts open sockets and rediscovers live VMs.
