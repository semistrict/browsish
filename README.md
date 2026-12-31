# browsish

A remote Chromium browser that **renders locally in vectors** instead of streaming compressed video, together with **Loopin** — the end-to-end encrypted browser agent protocol, Chrome extension, CLI, local/hosted MCP bridge, and cross-platform desktop browser (`npx @semistrict/loopin browser`).

`browsish` runs full Chromium remotely (running page scripts and tabs while awake and saving the profile across sleep) and intercepts compositor display lists, subsetted fonts, encoded images, and scene trees before rasterization — streaming them over **BVS (Browsish Vector Stream)** to a thin local CanvasKit (Skia Wasm + WebGL2) client with a 120 fps target for local scroll and pinch-zoom.

**Trying hosted Browsish?** Start with [Your first session](docs/FIRST_SESSION.md) for sign-in, trial time, sharing and the proposed client support matrix. The features below describe repository capabilities. Hosted launch qualification is still pending.

## Engineering highlights

- **Crisp vector rendering at native DPR** — text, paths, gradients, shadows, and transforms rasterize on the client GPU at native Retina/HiDPI resolution.
- **Zero-RTT local scroll & touch momentum** — Worker-thread `OffscreenCanvas` compositor with phase-locked inertial flings, pinch-zoom, and pinned `position: fixed` / `sticky` headers.
- **Full Chrome runtime** — patched `//chrome --headless=new` with persistent profiles, tabs, extensions, downloads, prompts/permissions/notifications, OOPIF compositing, WebCodecs VP8 video, and Opus audio.
- **Extension development** — load an unpacked extension (local folder or zip upload), reload after a rebuild, click its toolbar action for real (activeTab), and drive and inspect popups, side panels, service worker logs and badges over HTTP or MCP. See [docs/EXTENSIONS.md](docs/EXTENSIONS.md).
- **Loopin browser agent, CLI, extension & desktop browser** — post-quantum E2EE CLI (`@semistrict/loopin`), local stdio and hosted MCP servers, public Chrome Web Store MV3 extension, and cross-platform lightweight native-webview browser (`npx @semistrict/loopin browser`). See [docs/LOOPIN.md](docs/LOOPIN.md).
- **Deployment options** — standalone single binary or Cloudflare Containers (`deploy/cloudflare/`) with signed read/write & read-only capability URLs, snapshots, and iOS Home Screen PWA + Web Push.

## Repository Layout

### Browsish (Rust, Chromium & Cloudflare Containers)

- [`chromium/`](chromium/) — Chromium C++ compositor/browser hooks (`browsish_capture/`), unified Chromium patches (`patches/*.patch` applied by `apply_patch.sh`), and single-binary build scripts.
- [`crates/bvs-proto`](crates/bvs-proto/) — BVS v1 binary wire protocol encoder/decoder and shared types.
- [`crates/bvs-producer-chromium`](crates/bvs-producer-chromium/) — Chromium BVS producer (font subsetting, OOPIF compositor, accessibility tree, display-list pacing).
- [`crates/bvs-producer-synth`](crates/bvs-producer-synth/) — Interactive synthetic BVS producer for testing without Chromium.
- [`crates/browsish-server`](crates/browsish-server/) — Rust session server (WebSocket + WebTransport HTTP/3, tab pool, Chrome control API).
- [`crates/browsish-desktop`](crates/browsish-desktop/) — Native macOS desktop client (`skia-safe` Metal GPU renderer + native AppKit chrome) sharing `bvs-proto`.
- [`client/`](client/) — TypeScript + CanvasKit WebGL2 web client (`browsish-client`, desktop & mobile).
- [`deploy/cloudflare/`](deploy/cloudflare/) — Cloudflare Worker + Containers deployment (`browsish-cloudflare`, `browsish-cladefs-gc`, `browsish-cladefs-probe`) with capability-URL auth and snapshot persistence.

### Loopin (PNPM Workspace Packages & Apps)

- [`packages/protocol/`](packages/protocol/) — `@loopin/protocol` — shared Playwright-MCP command, PQ E2EE crypto, relay, WS, manifest, and auth schemas.
- [`packages/browser-agent/`](packages/browser-agent/) — `@loopin/browser-agent` — host-independent browser agent core, page runtime, and popup/handoff UI.
- [`packages/mcp-tools/`](packages/mcp-tools/) — `@loopin/mcp-tools` — declarative command catalog, MCP tools, result formatting, and agent skills shared by the hosted and CLI MCP servers.
- [`apps/backend/`](apps/backend/) — `@loopin/backend` — Cloudflare Worker MCP server + E2EE relay + per-user SQLite `UserDO` (`loopin.semistrict.com`).
- [`apps/cli/`](apps/cli/) — `@semistrict/loopin` — open-source post-quantum E2EE CLI (`loopin`) and local stdio MCP bridge (`loopin mcp`).
- [`apps/extension/`](apps/extension/) — `@loopin/extension` — public Chrome MV3 extension hosting `@loopin/browser-agent` (`activeTab` and optional site access).
- [`apps/desktop/`](apps/desktop/) + [`crates/loopin-host/`](crates/loopin-host/) — `@loopin/desktop` — cross-platform lightweight native-webview Loopin browser (`WKWebView` / `WebView2` / `WebKitGTK`) launched via `npx @semistrict/loopin browser`.
- [`apps/e2e/`](apps/e2e/) — `@loopin/e2e` — full-stack MCP → Worker → Chrome extension end-to-end tests.
- [`skills/`](skills/) — agent skills to install with `npx skills add semistrict/browsish --skill loopin`.

## Quickstart

### PNPM workspace (TypeScript packages, web client, Workers, Loopin)

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test
```

### Synthetic mode (no Chromium build required)

```sh
pnpm install --frozen-lockfile
pnpm --filter browsish-client build
cargo run -p browsish-server -- --synthetic --client-dir client/dist --listen 127.0.0.1:4747
```

Open `http://127.0.0.1:4747`, or launch the native macOS Metal desktop client (defaults to `https://browsish.semistrict.com` with Bouncer sign-in):

```sh
cargo run -p browsish-desktop
# or point at a signed capability link or local server:
cargo run -p browsish-desktop -- http://127.0.0.1:4747
```

### Full Chromium single binary

```sh
./chromium/sync.sh
./chromium/build_single_binary.sh --chrome
```

`chromium/VERSION` pins the Chromium version. To update it, change the version there, run `chromium/sync.sh`, and fix the patches that `chromium/apply_patch.sh` reports.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/PROTOCOL.md](docs/PROTOCOL.md), [docs/DEPLOY.md](docs/DEPLOY.md), [docs/EXTENSIONS.md](docs/EXTENSIONS.md), and [docs/LOOPIN.md](docs/LOOPIN.md) for architecture, wire format, deployment, extension development, and Loopin CLI/extension/Mac app usage.

> **Security note:** `browsish` is experimental. `browsish-server` is intended to bind to `127.0.0.1` behind an authenticated reverse proxy (or the Cloudflare Worker capability-token gateway in `deploy/cloudflare/`). Do not expose `browsish-server` directly on a public interface without authentication.

## License

BSD 3-Clause License (matching Chromium). See [LICENSE](LICENSE).
