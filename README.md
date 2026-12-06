# browsish

A remote Chromium browser that **renders locally in vectors** instead of streaming compressed video.

`browsish` runs full Chromium remotely (keeping JS, cookies, auth, extensions, and tabs alive) and intercepts compositor display lists, subsetted fonts, encoded images, and scene trees before rasterization — streaming them over **BVS (Browsish Vector Stream)** to a thin local CanvasKit (Skia Wasm + WebGL2) client with 120fps local scroll and pinch-zoom.

## Highlights

- **Crisp vector rendering at native DPR** — text, paths, gradients, shadows, and transforms rasterize on the client GPU at native Retina/HiDPI resolution.
- **Zero-RTT local scroll & touch momentum** — Worker-thread `OffscreenCanvas` compositor with phase-locked inertial flings, pinch-zoom, and pinned `position: fixed` / `sticky` headers.
- **Full Chrome runtime** — patched `//chrome --headless=new` with persistent profiles, tabs, extensions, downloads, prompts/permissions/notifications, OOPIF compositing, WebCodecs VP8 video, and Opus audio.
- **Extension development** — load an unpacked extension (local folder or zip upload), reload after a rebuild, click its toolbar action for real (activeTab), and drive and inspect popups, side panels, service worker logs and badges over HTTP or MCP. See [docs/EXTENSIONS.md](docs/EXTENSIONS.md).
- **Deploy anywhere** — standalone single binary or Cloudflare Containers (`deploy/cloudflare/`) with signed read/write & read-only capability URLs, snapshots, and iOS Home Screen PWA + Web Push.

## Repository Layout

- [`chromium/`](chromium/) — Chromium C++ compositor/browser hooks (`browsish_capture/`), unified Chromium patches (`patches/*.patch` applied by `apply_patch.sh`), and single-binary build scripts.
- [`crates/bvs-proto`](crates/bvs-proto/) — BVS v1 binary wire protocol encoder/decoder and shared types.
- [`crates/bvs-producer-chromium`](crates/bvs-producer-chromium/) — Chromium BVS producer (font subsetting, OOPIF compositor, accessibility tree, display-list pacing).
- [`crates/bvs-producer-synth`](crates/bvs-producer-synth/) — Interactive synthetic BVS producer for testing without Chromium.
- [`crates/browsish-server`](crates/browsish-server/) — Rust session server (WebSocket + WebTransport HTTP/3, tab pool, Chrome control API).
- [`crates/browsish-desktop`](crates/browsish-desktop/) — Native macOS desktop client (`skia-safe` Metal GPU renderer + native AppKit chrome) sharing `bvs-proto`.
- [`client/`](client/) — TypeScript + CanvasKit WebGL2 web client (desktop & mobile).
- [`deploy/cloudflare/`](deploy/cloudflare/) — Cloudflare Worker + Containers deployment with capability-URL auth and snapshot persistence.

## Quickstart

### Synthetic mode (no Chromium build required)

```sh
cd client && pnpm install && pnpm build && cd ..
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
./chromium/setup.sh
./chromium/build_single_binary.sh --chrome
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/PROTOCOL.md](docs/PROTOCOL.md), [docs/DEPLOY.md](docs/DEPLOY.md), and [docs/EXTENSIONS.md](docs/EXTENSIONS.md) for architecture, wire format, deployment, and extension development.

> **Security note:** `browsish` is experimental. `browsish-server` is intended to bind to `127.0.0.1` behind an authenticated reverse proxy (or the Cloudflare Worker capability-token gateway in `deploy/cloudflare/`). Do not expose `browsish-server` directly on a public interface without authentication.

## License

BSD 3-Clause License (matching Chromium). See [LICENSE](LICENSE).
