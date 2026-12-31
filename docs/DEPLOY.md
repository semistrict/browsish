# Deploying Browsish on Linux & WAN (WebTransport HTTP/3 + WebSocket)

## 1. Build Linux `browsish-chromium` + Server + Client

```bash
# Build patched Chromium headless_shell for Linux (x86_64 or arm64)
chmod +x chromium/build_linux.sh
./chromium/build_linux.sh

# Build release server + static CanvasKit web client
cargo build --release -p browsish-server
pnpm --dir client install --frozen-lockfile
pnpm --dir client run build
```

## 2. Launch with WebTransport (HTTP/3 QUIC) + WebSocket Fallback

> **Security note:** `browsish-server` does not enforce built-in authentication on its HTTP/WS/WebTransport listeners. Bind to `127.0.0.1` and place an authenticated reverse proxy (or the Cloudflare Worker capability-token layer below) in front of it before exposing it to any untrusted network.

### Local / Tailscale / LAN (Zero-Config Self-Signed 14-Day ECDSA Cert)
```bash
./target/release/browsish-server \
  --listen 0.0.0.0:4747 \
  --wt-listen 0.0.0.0:4748 \
  --wt-san my-host.tailnet.ts.net \
  --client-dir ./client/dist \
  --chromium-bin ./vendor/chromium/src/out/BrowsishLinux/headless_shell \
  --start-url https://news.ycombinator.com
```
- The server automatically generates an ephemeral 14-day ECDSA certificate and publishes its SHA-256 fingerprint at `GET /api/wt-info`.
- Modern Chromium/Firefox clients automatically connect over **WebTransport (HTTP/3 QUIC)** with zero-head-of-line-blocking unidirectional streams for `<canvas>`/`<video>` textures and audio, and transparently fall back to **WebSocket (`/ws`)** if UDP/QUIC is blocked (or when `?transport=ws` is set).

### Public WAN with CA-Signed TLS Certificate (Let's Encrypt / Caddy)
```bash
./target/release/browsish-server \
  --listen 127.0.0.1:4747 \
  --wt-listen 0.0.0.0:4748 \
  --wt-cert /etc/letsencrypt/live/browsish.example.com/fullchain.pem \
  --wt-key /etc/letsencrypt/live/browsish.example.com/privkey.pem \
  --client-dir ./client/dist \
  --chromium-bin ./vendor/chromium/src/out/BrowsishLinux/headless_shell
```
- Put Caddy/Nginx in front of `127.0.0.1:4747` for HTTPS + WSS on TCP `443`.
- Open **UDP `4748`** in your firewall for direct HTTP/3 QUIC WebTransport traffic.

## 3. Systemd Unit
Install [browsish-server.service](../deploy/browsish-server.service):
```bash
sudo cp deploy/browsish-server.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now browsish-server
```

## 4. Cloudflare Containers (`deploy/cloudflare/`)

To run selected browsers on a Hotbed fleet or a dedicated Linux KVM node while keeping the
Cloudflare Worker, dashboard and R2 profiles, see [the self-hosted runner](../deploy/runner/README.md).

`deploy/cloudflare/` deploys the Linux `browsish-chrome` runtime bundle on Cloudflare Containers using the `durable_object` scheduling policy, OpenID Connect login via [bouncer.semistrict.com](https://bouncer.semistrict.com), HS256 JWT capability URLs, one SQLite Durable Object (`BrowsishContainer`) per browser profile instance, one SQLite Durable Object (`BrowsishUser`) per authenticated user, cladefs profile volume persistence in R2, account-wide Tailscale exit nodes, iOS Home Screen PWA & Web Push, and automatic idle shutdown.

- **Idle shutdown (`src/idle_policy.ts`):** a running browser goes to sleep (profile saved to R2, container stopped) when either holds, checked on every 2-minute alarm:
  - nobody is connected and nothing has happened for 10 minutes;
  - nobody has used it for 30 minutes (no key, click, scroll, navigation, CDP or MCP command, and no tab playing audio), even with viewers connected. Their connections close with `4011 browsish:asleep`; the page shows "went to sleep" and wakes the browser on a click. A tab left open in the background no longer holds a container all day.
  - A browser put to sleep this way, or with `POST /_browsish/sleep`, stays asleep until woken on purpose: its page opened or reloaded, Wake (`POST /_browsish/boot`), the dashboard, or an agent. What a page sends on its own (viewer and events sockets reconnecting, settings reads) gets `4011` or `503 asleep` instead of starting it, so tabs opened before clients understood `4011` cannot keep waking it.
  - The web client also disconnects a tab hidden for 2 minutes, and the macOS app disconnects its views after 2 minutes out of the foreground. The app's exit-node tunnel and device bridge connect only while its view is connected; they never wake or hold a browser (the Worker answers them `503 asleep` while it sleeps).
  - Containers run a custom size, 4 vCPU / 6 GiB / 20 GB (`INSTANCE` in `src/index.ts`): CPU is billed as used, memory as provisioned, and browsers use about 1 GiB (4.1 GiB at most seen as of December 2026).

- **Bouncer Login & Instance Dashboard (`/`):**
  - Visiting `/` signs users in with passwordless email magic-link OIDC + PKCE S256 via `https://bouncer.semistrict.com` (zero app registration, Post-Quantum ML-DSA-65 JWKS verification, rotating refresh token sealed inside the session cookie). Sign-in routes, sessions, `bouncer.json`, the MCP resource metadata and `/mcp` bearer checks all come from the `@bouncer/client` web layer (`handleRequest`, `getSession`, `verifyBearerRequest`).
  - Signed-in users get an isolated per-user browser dashboard at `/` to create, open, share (read-only), sleep, and remove their own browser instances.
  - Access policy is configured via deploy-time environment variables (open login by default). The Worker seals it to Bouncer inside `/.well-known/bouncer.json`, so only Bouncer can read it (admins included):
    - `BOUNCER_WAITLIST` — `"false"` (default, open login) or `"true"` for invite-only waitlist
    - `BOUNCER_ADMINS` — comma-separated admin email addresses (admins bypass the waitlist and manage approvals in Bouncer)
    - Skipping the waitlist without an admin's approval is not configured here: it is managed in Bouncer's global waitlist bypass (emails and email domains, shared by every app), which Bouncer's superadmin keeps in Bouncer's console.
    - `BOUNCER_WAITLIST_MODE` — `"bouncer"` (default, hosted Bouncer waitlist screen) or `"app"` (renders browsish's built-in waitlist status page)
    - `BOUNCER_ISSUER` — defaults to `https://bouncer.semistrict.com`
  - Origin key (required): the `BOUNCER_ORIGIN_SEED` secret (`bqs_...`) is this deployment's ML-DSA-65 identity. Its public key is published in `/.well-known/bouncer.json`, it signs the RFC 7523 client assertion on every Bouncer token request (code exchange, refresh), and the session cookie is sealed under keys derived from it (rotating it signs everyone out). Generate one with `pnpm run origin-key` and keep it in `secrets.json` (production) or `.dev.vars` (local); never commit it. While it is unset, sign-in and the dashboard fail but signed instance URLs keep working.
- **Profile volumes (cladefs):** every browser instance stores `/data` on an XFS filesystem backed by a [cladefs](https://github.com/semistrict/cladefs) disk cell in R2 (`container/browsish-volume`, `src/profile_volume.ts`).
  - The container runs `cladefsd` against the `cladefs/` prefix of the R2 bucket over R2's S3 API. `cladefsd` shows the cell through FUSE as `volume.img`, which is loop-mounted at `/data`.
  - Commits upload to R2 within about a second. Checkpoints (every alarm) and idle stops wait until everything is in R2. So the container image stays disposable: every start boots the latest image, which takes the cell over where the last container left it.
  - Before the volume is unmounted, `browsish-ctl quiesce` stops Chrome: SIGTERM to the browser process, which writes the cookies to disk before it exits (`chromium/patches/0018-save-cookies-at-exit.patch`; Chrome itself leaves them to the network service, up to 30 s late), then up to 3 s for the helper processes to finish by themselves. `tests/e2e/test_profile_saved.mjs` checks it.
  - Each boot takes the cell with a placement token greater than every earlier boot's, kept in the Durable Object. A container that was cut off can never write the cell again.
  - Chrome's HTTP and code caches stay off the volume, on the container's own disk (`--disk-cache-dir`, `container/entrypoint.sh`): on it, every cache write would upload to R2 and a boot would read them back from R2. A new container starts with them empty. (Caches written to the volume before this stay there, unread.)
  - Each cold boot's log line (`Cold boot ready in …`) gives the profile's size and, after `launch=`, what cladefsd fetched from R2 and read while Chrome started (`gets`, `downloaded`, `reads`, `read`, and `prefetches`, parts fetched ahead by boot evidence). The counters are cladefsd's, across the runtime and the profile alike.
  - 25 s after each cold boot, the Durable Object keeps cladefsd's log in the profile bucket at `diagnostics/<instance>/boot-cladefsd.log`, replacing the last boot's: its counters, then a debug line for every GET from R2 (with its byte range) and for what boot evidence predicted. The first time, it also keeps `diagnostics/<instance>/profile-survey.txt`: the cell's stat and the profile's largest directories.
  - Secrets: `CLADEFS_AWS_ACCESS_KEY_ID` / `CLADEFS_AWS_SECRET_ACCESS_KEY` (an R2 API token scoped to the bucket: the token's ID, and the SHA-256 of its value) and `CLADEFS_MASTER_KEY` (64 hex digits, `openssl rand -hex 32`), which wraps every cell's keys. R2 never holds it, so losing it loses every volume.
  - `CLOUDFLARE_ACCOUNT_ID` must be set at deploy, for the bucket's S3 endpoint.
  - `deploy/cloudflare/cladefs-probe/` is a separate Worker that checks the hosted container (kernel, FUSE, loop + XFS) and runs a volume round trip across two containers (`GET /roundtrip`). It also measures booting the runtime from a cladefs version instead of the container image (`GET /runtime/import?url=` imports a `docker export | gzip` tarball once; `GET /runtime/boot[?prefetch=prefetch|files|local][&log=1]` forks it into a fresh container, mounts it, runs the entrypoint in it and times each step to `/healthz`, where `local` first reads Chrome's files in full so the time to `/healthz` is Chrome's own, then prints cladefsd's counters again once the boot's 15 s recording window has closed (`log=1` appends cladefsd's debug log); `cladefs-probe/runtime-spike.sh`) and times container starts on fresh placements per image size (`GET /start?image=tiny|probe|browsish&n=N`, `browsish` when deployed with `PROBE_BROWSISH_IMAGE_REF`).
- **The runtime as a cladefs version (`container/browsish-runtime`, `src/runtime.ts`):** browsers boot a small image (`Dockerfile.boot`, about 40 MB: static busybox and bash, cladefs and two scripts) that forks the full image's files from R2 instead of the host pulling the 1.9 GB image (about 17 s on a host without it).
  - After a deploy, one Durable Object (`~runtime-importer`, run by its alarm) imports the new full image once: its root filesystem as an XFS cell of cladefs tenant 3, with a version. It then boots that version twice, as a browser would, and only then records it in R2 (`runtimes/<sha256 of the image ref>.json`). The first boot records what a boot reads (cladefs's boot evidence), which later boots prefetch. `GET /_browsish/runtime` reports progress (and starts the import if needed); `scripts/ship.sh` waits on it.
  - A boot forks the version into an ephemeral cell, mounts it at `/runtime` and binds its `/usr`, `/etc`, `/opt`, `/home`, `/root` and `/var/cache` over the boot image's root before running the usual entrypoint. The Worker's commands share that mount namespace, so they run the runtime's tools; `/data`, `/run`, `/tmp` and `/var/lib/cladefs` stay the boot image's, and one `cladefsd` holds both the runtime fork and the profile volume.
  - Until a version is recorded, and whenever a boot of it fails, browsers boot the full image as before. `active_image_ref` stays the full image's ref either way, so switching never restarts a running browser.
  - Old runtime versions are not deleted yet.
- **Mint signed instance URLs offline (requires `SHARED_SECRET` locally — never sent over HTTP):**
  ```bash
  export BROWSISH_URL=https://browsish.example.com
  ./deploy/cloudflare/mint.mjs          # random instance ID
  ./deploy/cloudflare/mint.mjs demo     # named instance ID
  ./deploy/cloudflare/mint.mjs --open   # mint & open in browser
  ```
- **Signed shareable capability URLs:**
  - Read/Write and Read-Only HS256 JWT links under `/i/<jwt>/` (edge-enforced: read-only sessions block mutating HTTP routes and allow only `ClientHello` and download-rate reports over WebSocket).
  - **Short links and tokens** (`src/short_token.ts`): the Worker mints links as `/i/<12 base62 characters>/`, an ID naming a record in the link registry (`src/link_registry.ts`: `BrowsishLinks` Durable Objects, sharded by the ID's first character, a browser's links in the shard its instance ID hashes to; re-minting while a link has half its window left returns the same link; unopened links are forgotten a day after their window). Device grants and access tokens are 12-character tokens too, kept hashed in the browser's Durable Object. Agents copy these out of the guide, and they copy long strings badly. Guessing is held back by the `LOOKUP_LIMITER` rate limit (`src/lookup_guard.ts`): every lookup of a link or token the Worker has not cached costs one of 100 per minute per IPv4 address or IPv6 /64, and past that the answer is 429. `mint.mjs` still mints signed JWT links offline (no registry to write to); both kinds open the same way.
  - **Links expire unless opened** (`src/capability_link.ts`): a link opens on a new device only within 10 minutes of being minted. Opening it in time makes that client a device of the link (`src/device_grants.ts`), OAuth style: an access token that every request carries (HttpOnly `browsish_access` cookie scoped to `/i/<id>`, or `?access_token=`; one hour, revoked with its device) and a device grant, a refresh token (`browsish_grant` cookie) that buys a new access token and a new grant at `POST /i/<jwt>/token`. Each grant works once: a replaced grant gets the same replacement for 60 s (requests in flight) and a new one until its replacement is used (a lost response); presented after that it revokes the device. Grants in a request body (agents) never set cookies, a `?device_grant=` start URL is redeemed only on a direct launch (`Sec-Fetch-Site`), and the token endpoint refuses other origins, so a device cannot be planted in someone else's browser. A grant unused for 30 days expires, so a device keeps the link exactly as long as it keeps using it. Grant state lives in the browser's Durable Object (`device_grants` table). Page loads refresh an expired access token, and the injected page snippet refreshes before it runs out. Anywhere else the link shows "This link has expired". A browser's signed-in owner can always open its links. A Home Screen web app gets a grant of its own in the manifest's `start_url` (`?device_grant=`), redeemed on first launch: iOS copies Safari's cookies into the app at install, and two holders of one grant would revoke each other. The macOS app mirrors its web view's access cookies, never the grant, onto its own connections to that link (`crates/browsish-desktop/src/link_access.rs`). The Worker strips the link's credentials before forwarding to the container. Links minted before expiry existed (no `exp`, and legacy v1 tokens) open until 2026-12-22, then only on the devices that opened them by then; the never-expiring grants from before refresh tokens work until the same date, and a page load trades one in for a device grant.
  - **Links fetched by anything but a web browser** (curl, scripts, agents' fetch tools: a page load without `Sec-Fetch-Mode: navigate`) answer with a plain-text guide (`src/agent_guide.ts`) instead of the web app: what to save to keep access (the link, its device grant and access token) and how the grant works as a refresh token (single use, rotate at `token`, reuse revokes, 30 days idle expiry), how to wake the browser, its CDP endpoint for agent-browser (`wss://…/i/<token>/api/cdp?access_token=…`), and the HTTP API. Read-only and tab links say they offer no control. A request the link does not open gets the same in brief, with the refresh command. Chat apps' link-preview fetchers get a preview card, never become devices and never boot the browser.
  - **Shared links reach one tab** (tab links: mode `tr`/`trw` with claim `t: "<boot id>.<tab id>"`, so a Worker from before tab links refuses them). The viewer sees only that tab, at the browser's own size (crates/browsish-server/src/tab_link.rs), and the Worker lets through only its page, built assets, `/ws`, `/media-stream` and Share (`tabLinkReaches` in `src/capability_link.ts`); the container also refuses `/api/*` for it. The tab list, other tabs, extensions, notifications, prompts and file uploads, downloads, DevTools, the exit node, the browser's controls and Home Screen install stay out of reach. While watched, the tab keeps rendering in the background (Chrome counts it as captured).
  - **Read/write tab links drive web pages only**: they navigate to http(s) and about:blank, their input is dropped while the tab shows a chrome://, file:// or other browser page, and tabs the page opens while one watches it stay in the background. The tab still runs in the owner's profile, so an unlocked link's visitor can reach any site the owner is signed in to by navigating.
  - **Share locks tab links to their tab's exact host by default** (claim `s`, the `site` column of the link registry): the normalized exact host (`www.` normalized, so `docs.google.com` stays on `docs.google.com` and cannot reach `mail.google.com`; `site_of` in `tab_link.rs`; `/api/tabs` reports each tab's `site`). The Worker passes it to the container as `x-browsish-site`. While a locked read/write tab-link viewer is attached, Chrome's browser-process `BrowsishSiteLock` (`content::NavigationThrottle`, `CanCreateWindow`, and `OpenURLFromTab`) cancels off-site main-frame navigations, HTTP redirects, `about:blank`/`data:` commits, and popups/new tabs before they commit, while owner-initiated browser navigations can still move the tab off-site. While the tab shows a page of another host, locked viewers get `PageWithheld` and nothing of that page (frames, resources, title, URL, media, accessibility tree: the per-subscriber `PageScope` in `session_sink.rs`), their input is dropped, and Back/Forward only cross into history entries admitted by the lock; when the tab returns they get only what the returning page draws, never resources earlier pages left in the session. Unticking "lock to site" (`?site=any` on `_browsish/share-links`) shares unlocked; a locked tab link's Share mints its own lock again. A tab not on a website (about:blank, chrome://) cannot be shared locked, and a browser image from before site locks refuses to mint locked links or serve them (`isUpForTabLink`).
  - Tabs do not survive the browser stopping, so a tab link never starts, wakes or upgrades the browser, and the Durable Object forwards it only to the running browser start its key names; otherwise it shows "This tab has closed". Dialogs and file pickers in a shared tab are answered by the browser's own viewers.
- **Toolbar share & switcher controls:** The Worker injects **share read** and **share write** copy buttons, each minting a fresh link to the current tab per click (`GET /i/<token>/_browsish/share-links`), directly into the `browsish` toolbar (read-only sessions only see a **view only** badge + **share read**), plus a one-click **browsers** switcher popover (desktop toolbar & mobile bottom bar) to start a new browser or jump into any tracked browser when signed in.

A first deployment:

```bash
# 1. Build the Linux Chrome bundle and the container's other binaries into deploy/cloudflare/bin/
./chromium/build_single_binary.sh --chrome
cp -a target/release/browsish-chrome deploy/cloudflare/bin/browsish-chrome
./scripts/build-exitd-linux.sh   # browsish-exitd, browsish-nm-bridge

# 2. Provide secrets in deploy/cloudflare/secrets.json (gitignored):
#    { "SHARED_SECRET": "<generated-secret>", "BOUNCER_ORIGIN_SEED": "<bqs_... from pnpm run origin-key>",
#      "CLADEFS_AWS_ACCESS_KEY_ID": "...", "CLADEFS_AWS_SECRET_ACCESS_KEY": "...", "CLADEFS_MASTER_KEY": "..." }
# 3. Deploy with the Cloudflare CLI:
cd deploy/cloudflare
npm ci
CLOUDFLARE_ACCOUNT_ID=<your-account-id> \
  BROWSISH_DOMAIN=browsish.example.com \
  BOUNCER_WAITLIST=false \
  BOUNCER_ADMINS=you@example.com \
  npx cf deploy --secrets-file secrets.json
```

**Shipping updates: `scripts/ship.sh`.** Nothing deploys on push. Push to `main`, then run
`scripts/ship.sh` from a checkout of `origin/main`. It deploys `browsish` (Worker and both container
images), `browsish-cladefs-gc` and `browsish-cladefs-probe` after their typechecks and tests, and
publishes the notarized macOS app as the latest GitHub release when the app changed
(`scripts/ship.sh --help`). Every `browsish` setting is carried over from the version the live
deployment serves, and every Worker keeps its secrets. The images are rebuilt from the commit, with
one exception: the Chrome bundle, too big to build on a laptop, is the live image's bundle with
the commit's web client staged over it, unless `--chrome DIR` gives one built from the commit. The
container serves the web client from `/opt/browsish/client-dist` when it exists
(`container/entrypoint.sh`) instead of the copy built into the bundle, so client changes ship
without a Chrome rebuild. `CLOUDFLARE_ACCOUNT_ID` and the notarization login (`APPLE_NOTARY_KEY` and
its ids, or `NOTARY_KEYCHAIN_PROFILE`) come from the environment or `~/.config/browsish/ship.env`.

Problem reports (docs/RECORDING.md) live in the same R2 bucket and expire after 7 days through
lifecycle rules on the `reports/` and `reports-index/` prefixes (`cf r2 buckets lifecycle`; an
update replaces every rule, so keep the existing ones).

**Privacy.** `/privacy` is the privacy policy (`src/privacy_page.ts`). It states what the code
does with people's data, so a change that collects, keeps, shows or shares data differently
changes the policy (and its date) in the same commit. Two settings fill it in, both from the
environment at deploy like `BOUNCER_ADMINS`: `PRIVACY_OPERATOR`, who runs
the deployment, and `PRIVACY_EMAIL`, the address for privacy requests. Mail to that address
reaches the Worker's `email()` handler (`src/privacy_mail.ts`) through an Email Routing rule on
the zone (`cf email-routing rules create`, action `worker`), which forwards it to
`PRIVACY_FORWARD_TO`, a destination address verified in Email Routing, and bounces it when it
cannot.

**Session handoff.** The Loopin extension hands a browser session over through
`/api/handoff/pubkey` and `/api/handoff/session` (`src/handoff.ts`), which answer CORS only for
the published Loopin extension's origin. `HANDOFF_CORS_ORIGINS`, a comma-separated list of origins
(such as a development build's `chrome-extension://…`), replaces that origin; every deploy sets it
from the environment.

**Built-in Loopin.** `GET /api/loopin` reads the state of the Loopin inside the browser and
`POST /api/loopin` (`{"enabled": boolean}`) turns it on or off, for the browser's signed-in owner
only. While it is on, either also renews its session from the request's own sign-in, for the
deployment's `LOOPIN_ORIGIN` (default `https://loopin.semistrict.com`; `none` turns the panel off).
That Loopin has to list this origin as a trusted client, and sign-ins from before it did have to be
repeated once.

Authentication & dashboard endpoints:
- `GET /.well-known/bouncer.json` — this origin's ML-DSA-65 public key and its policy sealed to Bouncer (ML-KEM-768 + AES-256-GCM)
- `GET /` — Bouncer sign-in screen, waitlist status screen, or per-user instance dashboard
- `GET /auth/login?return_to=<path>` — starts PKCE S256 OIDC authorization against Bouncer
- `GET /auth/callback` — redeems the code with PKCE + a signed client assertion, verifies the ML-DSA-65 `id_token`, sets the sealed `__Host-bouncer_session` cookie and lands on `return_to` (a failed sign-in lands on the login page `/` with `?bouncer_error=<code>&return_to=<url>`)
- `POST /auth/device/start`, `POST /auth/device/poll` — device-code sign-in (the SDK's `deviceLogin`, which needs `nativeClients` in the sealed policy). The macOS app's login page uses it: it opens the code's Bouncer approval page in the user's default browser (already signed in to Bouncer there) through the native bridge's `openExternal`, and polls from the app's web view, whose approving poll sets the session cookie in the app's own cookie jar. It names `browsish://signed-in` as the `return_uri` (declared in the policy's `deviceReturnUris`), so Bouncer's approval card offers a "Return to Browsish" button, which the app's registered `browsish` URL scheme answers by coming to the front. Polls that set a cookie must come from this origin's own pages.
- `GET|POST /auth/logout` — revokes the refresh token, clears the session cookie, and signs out of Bouncer via its `/oauth/logout`
- `GET /auth/session` — the signed-in user as JSON (`401 { user: null }` when signed out)
- `GET /api/instances`, `POST /api/instances`, `PATCH /api/instances/:slug`, `POST /api/instances/:slug/open`, `POST /api/instances/:slug/sleep`, `DELETE /api/instances/:slug` — per-user browser management

MCP server endpoints (OAuth 2.1 + real `@playwright/mcp` tools):
- `GET /.well-known/oauth-protected-resource`, `GET /.well-known/oauth-protected-resource/mcp` — RFC 9728 Protected Resource Metadata advertising `https://bouncer.semistrict.com` (Bouncer applies the policy sealed in this origin's `bouncer.json` to DCR, CIMD, and static `client_credentials` agent clients)
- `POST /mcp` (Streamable HTTP) — authenticated with Bouncer ML-DSA-65 JWT access tokens (`typ: "at+jwt"`), sharing the same per-user pairwise `sub` as web sign-in. Exposes:
  - Per-user instance management tools (`browsish_list_instances`, `browsish_create_instance`, `browsish_select_instance`, `browsish_get_instance_status`, `browsish_rename_instance`, `browsish_snapshot_instance`, `browsish_sleep_instance`, `browsish_delete_instance`)
  - R2 video capture & signed download URL tools (`browsish_start_video_recording`, `browsish_stop_video_recording`, `browsish_list_recordings`, `browsish_get_recording_url`, `browsish_delete_recording`, served with HTTP Range support at `/api/recordings/download/<token>`)
  - Account-wide Tailscale tools (`browsish_tailscale_status`, `browsish_tailscale_configure`, `browsish_tailscale_disconnect`)
  - All real `@playwright/mcp` `core` + `vision` browser tools (including inline PNG/JPEG/WebP screenshots via `browser_take_screenshot`).
  - Extension development tools (`browsish_extension_*`, `browsish_prompts`, `browsish_prompt_resolve`, `browsish_notifications`, `browsish_notification_action`): load/reload unpacked extensions, real toolbar clicks, popup/side panel/options selection for the browser tools, commands, context menus, site access, service worker control and logs. See [EXTENSIONS.md](EXTENSIONS.md); the same tools run locally via `container/mcp/stdio.mjs`.

Per-instance control endpoints (under `/i/<token>/`):
- `GET /_browsish/status` — active container state, connected clients, idle timers (`idleMs`, and `inputIdleMs` since the last input), stored snapshot
- `POST /_browsish/snapshot` (`rw` only) — capture an immediate live checkpoint snapshot
- `POST /_browsish/sleep` (`rw` only) — cleanly quiesce Chromium, snapshot, and stop the container immediately
- `GET /_browsish/tailscale/status`, `POST /_browsish/tailscale/connect`, `POST /_browsish/tailscale/exit-node`, `GET /_browsish/tailscale/ip`, `POST /_browsish/tailscale/disconnect` (`rw` only) — attach the browser container to a Tailscale tailnet and route browsing through a residential exit node. `tailscaled` runs in kernel networking mode (a `tailscale0` device): policy rules on Chrome's user send only Chrome's traffic (TCP, QUIC, DNS, WebRTC) through the exit node, so sites see a Linux kernel's TCP/IP stack, while cladefs' R2 traffic and the Worker's connections keep the container's own route (`container/browsish-ctl`)
- `GET /api/isp-egress`, `POST /api/isp-egress`, `GET /api/isp-egress/ip` — operator-managed built-in WireGuard ISP egress (`ISP_EGRESS_POOL` optional Worker secret). When set, every browser automatically brings up `wg0` on boot (kernel WireGuard when available, falling back to `wireguard-go` over `/dev/net/tun`) and routes Chrome (`uid 1000`) through table 54 (`pref 5300`, below Desktop Exit Node `5050` and Tailscale `5210–5270`) only after verifying the WireGuard handshake completes, so an unreachable gateway fails safely back to direct egress.

### Built-in ISP WireGuard Egress (`ISP_EGRESS_POOL`)

To give every signed-in user a sticky ISP IP with zero per-user Tailscale setup, store an optional `ISP_EGRESS_POOL` secret on the `browsish` Worker (never commit keys to the repo). It accepts:

1. A **Dynamic WireGuard Hub** JSON array (recommended for production — supports up to 65,533 concurrent Browsish containers per Linux ISP VPS, minting a unique client X25519 keypair and `/32` tunnel IP per container without ever transmitting private keys):
   ```bash
   # Provision any Ubuntu/Debian ISP/residential Linux VPS in one command:
   tar -C deploy/wg-hub -cf - . | ssh root@<vps-ip> 'mkdir -p /tmp/wg-hub && tar -C /tmp/wg-hub -xf - && bash /tmp/wg-hub/install.sh'
   ```
   `install.sh` installs kernel WireGuard (`wg0`), `browsish-wg-hub` (`deploy/wg-hub/browsish-wg-hub.py`), and Caddy automatic HTTPS, and prints the ready-to-upload `ISP_EGRESS_POOL` JSON:
   ```json
   [
     {
       "id": "us-ny-isp",
       "label": "US East · New York (ISP)",
       "region": "New York, US",
       "publicIp": "203.0.113.10",
       "hubUrl": "https://198-51-100-42.sslip.io",
       "hubToken": "<bearer-token>",
       "endpoint": "198.51.100.42:51820",
       "peerPublicKey": "<server-base64-public-key>"
     }
   ]
   ```
2. A static WireGuard JSON array (`{ id, label, privateKey, address, peerPublicKey, endpoint }`) or raw WireGuard `.conf` file for single-container testing.

Upload it to the deployed Worker (takes effect on the next container boot or live via the Egress panel):

```bash
cd deploy/cloudflare
PAYLOAD="$(cat /path/to/isp-egress-pool.json)" # or wg0.conf
pnpm exec cf workers secrets update ISP_EGRESS_POOL --worker browsish --type secret_text --text "$PAYLOAD"
```

## 5. Google Cloud (`deploy/gcp/`)

`deploy/gcp/` provides a full Google Cloud deployment (**Cloud Run** control plane + **Cloud SQL for PostgreSQL** + **Cloud Storage (GCS)** with cladefs S3 Interoperability + **GCE** per-browser VM pool with configurable warm standby) sharing `@browsish/control-plane` with Cloudflare. See [docs/DEPLOY_GCP.md](DEPLOY_GCP.md) and [`scripts/ship-gcp.sh`](../scripts/ship-gcp.sh).

### Packaged session gate

The Cloudflare stage runs Rust and Worker checks separately, then builds the staged
Linux image and runs `scripts/test-release-session.sh IMAGE_ID` before deploying any
Worker. To repeat the session check, use the local image ID with that command from
the same checkout. Docker needs access to the checkout for read-only test mounts.
The test runs two fresh Browsish profiles on container loopback with networking
disabled. A missing image, failed assertion, timeout or absent success record blocks
shipping. The local report in `target/release-session/<HEAD>.json` identifies the
checkout and image separately. Frame time includes viewer startup through the first
observed fixture pixel. Input time ends at the first observed remote DOM change,
with up to 150 ms between polls. These are smoke diagnostics, not latency targets.
