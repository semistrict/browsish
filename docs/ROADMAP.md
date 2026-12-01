# browsish Roadmap

## Milestone 1 — Protocol, Daemon & 120fps CanvasKit Client *(Current)*
- [x] Architecture & BVS v1 protocol spec
- [ ] `bvs-proto`: canonical Rust binary encoder/decoder + round-trip unit tests
- [ ] `bvs-producer-synth`: interactive synthetic producer (real SFNT font streaming, gradients, vector paths, rounded clips, clickable interactive state, deep scrollable feed, animated badge)
- [ ] `browsish-server`: Axum binary WebSocket server, BLAKE3 asset store, per-client resource dedup, producer trait
- [ ] `client/`: Vite + TypeScript + CanvasKit Wasm GPU renderer, `SkPicture` retained layers, optimistic 120fps local scroll prediction, thin browser chrome, live performance HUD

## Milestone 2 — Stock Chromium CDP Bridge
- [ ] `bvs-producer-cdp`: drive stock headless Chromium over CDP (`LayerTree`, `Page`, `Input`, `Target`)
- [ ] Translate `LayerTree.snapshotCommandLog` + captured fonts/images into BVS v1
- [ ] Full keyboard/IME, pointer, wheel, navigation, and cursor forwarding on real websites
- [ ] Identify and fix real-world CanvasKit rendering/blend-mode/font-fallback edge cases

## Milestone 3 — Surgical Chromium Patch (`browsish-chromium`)
- [ ] Reproducible Chromium build + minimal patch series on hotbed Linux builders
- [ ] Hook `cc::DisplayItemList` / `cc::PaintOpBuffer` → BVS `DefineDisplayList` (skip server raster)
- [ ] Hook `SkTypeface` + `SkTextBlob` → BVS `DefineFont` + `DrawGlyphs`
- [ ] Hook `cc::PaintImage` before decode → BVS `DefineImage` (original compressed bytes)
- [ ] Hook `viz::CompositorFrame` + `ScrollTree` → BVS `SceneFrame` (including OOPIFs)
- [ ] Local Unix socket / shared-memory ring buffer between Chromium and `browsish-server`

## Milestone 4 — Media, Transport & Daily-Driver Polish
- [ ] `<video>` and WebGL/WebGPU `ExternalTexture` pipeline (hardware encode → WebCodecs `VideoDecoder` → CanvasKit WebGL texture)
- [ ] WebTransport (HTTP/3 QUIC) + zstd streaming compression + stream prioritization
- [ ] Multi-tab persistent sessions (seamless cross-device reconnect with delta resource sync)
- [ ] Opus audio streaming, clipboard sync, file upload/download, IME positioning, find-in-page
- [ ] Optional native Rust desktop client (`skia-safe` + `winit` + `wgpu`) sharing `bvs-proto`
