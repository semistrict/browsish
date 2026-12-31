# Run Browsish browsers on a Hotbed fleet or a dedicated Linux node

The Cloudflare Worker still authenticates users, enforces sharing and quotas, schedules sleep
and checkpoints, and stores encrypted profiles in R2. Selected browser instances run in
Firecracker guests on the operator's node. Deployments still use Cloudflare Containers for the
one-time runtime import and warm-up. Unselected instances stay on Cloudflare.

In both modes each VM starts from the small Browsish boot image and mounts the deployed
runtime from R2 using the existing `browsish-runtime` script. Build a new boot image when
changing that script, `browsish-volume`, the guest agent, the pinned cladefs binaries or the
boot Dockerfile. No build session, repo checkout or Git credentials belong in the VM.

## Placement and outage recovery

Cloudflare Containers are the default for new placements. An exact instance selection
(or the wildcard) opts browsers into the configured direct node or Hotbed fleet. The
runtime importer always uses Cloudflare. Removing an instance from the selection leaves
its recorded VM in place until it stops. Drain VMs before removing or changing endpoints.

A failed start response can mean the VM is already running. Retry against the recorded
boot ID after connectivity returns. A timeout or 503 does not authorize a second start
or automatic fallback to Cloudflare. A successful stop or a 410 with the matching
runner or sandbox state header set to `gone` clears that placement. A subsequent cold
start can then use the current selection.

Run `node --test deploy/cloudflare/test-{runner,idle-policy}.mjs` with Node 24 and
workspace dependencies installed to check placement recovery and idle policy locally.
The tests simulate controller responses. Before approving a hosted placement, use a
disposable profile in isolated staging to reconnect, observe an actual idle stop, wake
and clean up. Confirm only one browser survives a controller outage. On Firecracker,
check DNS and navigate to a fresh test hostname both with the desktop exit active and
after stopping it. The namespace test in `test-dns.sh` checks routing and cleanup only.

## Hotbed fleet

Use a Hotbed controller and Linux amd64 workers with the sandbox API enabled. Hotbed selects an
eligible node on each cold boot. Browsish keeps only the controller address and a unique ID for
the lifetime of that VM. An expired or lost VM gets a new ID and a higher profile placement
token on the next start. A controller outage leaves the placement intact. Do not migrate a live
browser by replaying its start environment. Sleep it and wake it to request fresh placement.

1. Build the guest archive from the repository root with Go 1.27 and Docker. This exports
   `/init` and the boot tools without installing a service on the build host.

   ```sh
   deploy/runner/build.sh --guest "$HOME/browsish-boot-v1.tar"
   ```

2. Register the same archive on every eligible worker before starting it. Install it as
   `sandboxes/browsish-boot-v1.tar` beneath that node's `machined --images` directory. Check
   its SHA-256 against the build output and use a fresh alias for each new archive. Reserve
   2 vCPUs, 4096 MiB RAM and 20 GiB sparse disk per VM. Use the worker's managed kernel
   matching its machined protocol. A system-wide cladefs kernel can be older. Check the active
   path and digest with `hotbed worker kernel --json` where available. Only include trusted production
   machines in the eligible pool. The browser guest receives the profile storage credentials.
3. Authorize a service key for this image in Hotbed's `SANDBOX_CLIENTS`. In a private file
   outside the checkout, configure Browsish with the HTTPS controller origin, the alias without
   `.tar`, the 64-character lowercase hex key and one test instance ID. For example, with the
   service key in a protected file containing one line, run

   ```sh
   umask 077
   mkdir -p ~/.config/browsish
   jq -Rn '{backend:"hotbed", origin:"https://hotbed.example.com", image:"browsish-boot-v1",
     token:input, instances:["example-instance-id"]}' < "$SANDBOX_KEY_FILE" \
     > ~/.config/browsish/runner.json
   ```

4. Follow [Deploy and verify](#deploy-and-verify). The Worker uses the controller's
   `/v1/sandboxes/{id}` routes for create, renew, exec, stop and HTTP/WebSocket traffic.
   It requests public egress and ports 4747, 4748 and 4749. Hotbed's create acknowledgement
   means the guest has started its entrypoint. Browsish waits for the profile mount and
   Chromium health check before reporting readiness. The five-minute lease is renewed on
   the browser's regular alarm, normally every two minutes.

## Dedicated node

Without a `backend` field the Worker uses the original direct runner. This uses Hotbed's guest
kernel and the same machined and Firecracker binaries, with a separate machined service, local
disk store, cgroups and VM UIDs. There is no connection to the Hotbed controller in this mode.

### Install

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

### Connect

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

## Deploy and verify

With the production Cloudflare login and account settings described in
[DEPLOY.md](../../docs/DEPLOY.md), from a clean checkout of origin/main run

```sh
scripts/ship.sh cloudflare --runner ~/.config/browsish/runner.json
```

This writes the JSON as the Worker's `BROWSISH_RUNNER` secret. Subsequent ships keep it.
Start with one disposable test browser. Sleep it first if already running. On wake check
`runner: "hotbed"` for fleet placement or `runner: "self-hosted"` for a direct node, and
`ready: true` in its status. Verify a page loads, input and CDP work, and a cookie and local
storage survive sleep and wake with [test-profile-volume.mjs](../cloudflare/test-profile-volume.mjs).

Add IDs to the list or set `instances` to the string `"*"` for every browser. Ship with
the file again. Lack of capacity, an unreachable runner or a runtime still being imported
fails the selected boot without starting a paid browser. Existing VMs finish on their current
host. For rollback ship with `instances: []`, sleep every running self-hosted browser, then
wake on Cloudflare. Drain before switching backends, changing the origin, rotating keys or
removing the secret.

### Test without moving an existing browser

Choose a fresh instance ID consisting of `check-` and 24 random lowercase hex digits. Put it
in `instances` and set `check.instanceId` to the same value in the private runner JSON. After
shipping, signed-in Browsish admins can open `/admin/runner`. It redirects to a normal short
link for that one shared test profile. Treat it as disposable and keep personal data out of it.
Omitting `check` disables the entry point. Remove it before draining that ID.

For an automated deployment test, optionally set `check.automation` to an object containing
`sha256` (lowercase hex SHA-256 of a separate random 64-character hex string, no newline)
and `expiresAt` (a near-term Unix timestamp in milliseconds). POST to the same path with the
string as a Bearer credential to receive a JSON `url` for the profile test. Keep the credential
and returned link private. The request cannot select a profile. Expiry ends link issuance for
automation. Regular link expiry and device grants apply to links already issued.

## Operations and trust

The Worker saves a random ID for each VM in the browser's Durable Object before starting it.
Only authenticated requests may act on that ID. Guest commands travel over host-only vsock.
The three forwarded ports carry the browser, MCP and desktop bridge traffic. The direct runner
reaps exited guests and stops a VM after 15 minutes without renewal. A normal
sleep waits for profile upload before destruction. A failed host can lose recent unsynced
writes. The next boot takes the profile with a higher placement token.

Treat the node and tunnel as production infrastructure. The node processes cleartext browser
data, and the guest needs the same R2 credentials and master key as a Cloudflare boot. The
runner token authorizes guest commands. Keep it out of logs and source control. The VM network
allows globally routable destinations through machined. Direct browsing uses the node's public
IP. The guest kernel needs nftables with IPv4 NAT. Direct browser traffic and system services
use the VM gateway for DNS. For Chromium traffic routed through Tailscale or WireGuard, the
guest sends DNS to 1.1.1.1 through the selected tunnel. The desktop exit daemon handles its
own DNS forwarding. Some kernels need the image's userspace WireGuard fallback and machined
may restrict UDP.

Run `sudo deploy/runner/test-dns.sh` on Linux with nftables, iproute2, util-linux and Python 3
to check DNS routing in an isolated network namespace. When testing a live browser with an
exit node, verify the page title and body. Chromium can report the requested URL and finish
loading even when it displays a DNS error.

On a dedicated node inspect `systemctl status browsish-runner browsish-vm` and
`journalctl -u browsish-runner -u browsish-vm`. Restarting browsish-vm terminates guests.
Drain first. A runner restart interrupts open sockets and rediscovers live VMs.
