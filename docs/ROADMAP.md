# browsish Roadmap

## Hosted launch qualification

The [first-session guide and client matrix](FIRST_SESSION.md) describe the proposed pilot. Cloudflare Containers is the first proposed placement. Hotbed and dedicated Linux Firecracker runners need separate qualification. The milestones below track engineering work. A checked box does not certify a hosted configuration.

- [ ] Identify the candidate build and placement, then follow the guide with a fresh synthetic account on each proposed client.
- [ ] Verify first input, foreground return, reconnect, saved profile recovery after sleep, trial exhaustion, share termination for connected and returning guests, and report delivery.

## Milestone 1 — Protocol, Daemon & 120fps CanvasKit Client *(Done)*
- [x] Architecture & BVS v1 protocol spec
- [x] `bvs-proto`: canonical Rust binary encoder/decoder + zstd frame compression + round-trip unit tests
- [x] `bvs-producer-synth`: interactive synthetic producer (`browsish://demo`, `browsish://stress`, `browsish://torture`)
- [x] `browsish-server`: Axum binary WebSocket server, BLAKE3 asset store, per-client resource dedup
- [x] `client/`: Vite + TypeScript + CanvasKit Wasm WebGL2 inside `OffscreenCanvas` Render Worker, `createImageBitmap` native image decoding, `SkPicture` retained layers, 120fps optimistic local scroll, bidirectional FIFO network simulator, live performance HUD

## Milestone 2 — Automated Offline Visual Fidelity & W3C WPT Harness *(Done)*
- [x] `browsish-fidelity`: 100% offline visual fidelity CLI comparing Browsish CanvasKit output against same-session Chromium reference screenshots (`SSIM`, `MAE`, `PSNR`, `>12px%`, `>32px%`, 3-panel amplified diff heatmaps, `report.json`)
- [x] Curated offline HTML/CSS torture fixtures (`tests/fidelity/fixtures/`) + official W3C Web Platform Tests (WPT) reftest manifest (`tests/fidelity/wpt-suite.txt`, including Acid2) with DNS locked to `127.0.0.1`
- [x] Full Skia shader & compositing parity: all 29 blend modes, `kDifference` clips, `EvenOdd` & `Inverse` path fill types, linear/radial/conical/sweep gradients with `TileMode` + `localMatrix`, `ImageShader` & `PictureShader` tiling, `SkColorFilter`, `SkPathEffect` dashes, inline `SkBlurImageFilter`, `cc::EffectNode` opacity/blend/blur/`backdrop-filter`, and `ExternalTexture` `<canvas>` compositing (`0.9973` mean SSIM across 18 offline targets; Acid2 `0.9997`)

## Milestone 3 — Surgical Chromium Patch (`browsish-chromium`) *(Done)*
- [x] Reproducible Chromium M159 `headless_shell` build + minimal `//cc` & `VideoFrameSubmitter` patch (`chromium/apply_patch.sh`)
- [x] Hook `cc::DisplayItemList` via `BvsSkCanvas` (`SkNoDrawCanvas`) → BVS `DefineDisplayList`
- [x] Hook `SkTypeface` + `SkTextBlob` → dynamic font subsetting, content dedup, `.ttc` face extraction, and variable font instancing via `subsetter`
- [x] Hook `cc::LayerTreeImpl` + `cc::ScrollTree` + `cc::EffectTree` → BVS `SceneFrame` over local Unix socket
- [x] Skip remote software tile rasterization & always extract pre-decode `cc::PaintImage` bytes
- [x] OOPIF iframe compositing support (`embed_token` multi-process vector `OopifComposer`, `0.9952` SSIM cross-origin)

## Milestone 4 — Daily-Driver Polish, Media & Remote Deployment *(In Progress)*
- [x] Interaction polish: live hover cursors (`pointer`, `text`), clipboard sync (`Cmd+C`/`Cmd+V`), macOS/Linux shortcuts, accurate back/forward & title state
- [x] Multi-tab sessions with cross-device reconnect and delta resource sync while the browser runs
- [x] Accessibility tree (`AXTree`) propagation over BVS to a semantic client DOM overlay (roles, names, bounds, focus, live regions for VoiceOver/NVDA)
- [x] `<video>` and `<canvas>` / WebGL `ExternalTexture` pipeline (`cc::TextureLayerImpl` & `VideoFrameSubmitter` → `UpdateExternalTexture` / WebCodecs `VideoDecoder` → CanvasKit WebGL texture) + WebCodecs Opus/PCM WebAudio player
- [x] WebTransport (HTTP/3 QUIC) server (`wtransport` + self-signed 14-day ECDSA / CA PEM + zero-HoL-blocking uni media streams) & client (`BvsAutoTransport` with automatic WebSocket fallback), plus Linux build & systemd WAN deployment tooling (`chromium/build_linux.sh`, `deploy/browsish-server.service`, `docs/DEPLOY.md`)
- [ ] Qualify the packaged Chromium build (`./chromium/build_single_binary.sh --chrome`) on each proposed hosted placement
- [x] Native Rust desktop client MVP for macOS (`crates/browsish-desktop`: `skia-safe` Metal + native AppKit chrome + remote WebSocket/capability-URL support) sharing `bvs-proto`
