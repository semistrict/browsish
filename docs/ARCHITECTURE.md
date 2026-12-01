# browsish Architecture

`browsish` is a remote browser where **execution and session state stay remote** (JS, networking, cookies, live tabs, WebSockets) while **rendering happens locally** via vector draw-command streaming (**Chromium + Skia → BVS → CanvasKit Wasm**).

## Design Principles

1. **Keep the Chromium C++ patch tiny and dumb.** Zero HTTP, WebTransport, auth, compression, or session logic inside Chromium. Chromium emits raw BVS records over a local Unix socket / shared-memory ring buffer into `browsish-server`.
2. **Retained scene, not stateless frames.** Static display lists, fonts, and compressed images are sent once and referenced by content-addressed IDs. Per-frame updates carry only dirty display lists and a tiny compositor scene tree.
3. **Zero-RTT local scrolling.** The compositor scene tree includes `ScrollNode` bounds and offsets so the client composites cached `SkPicture` layers at 120fps with optimistic client-side scroll prediction and server reconciliation (`ack_input_seq`).
4. **Never stream decoded pixels for normal content.**
   - **Text:** Ship raw SFNT font bytes (`SkTypeface::openStream()`) + variable axes once, then `DrawGlyphs` with HarfBuzz-shaped glyph IDs and exact `(x, y)` positions.
   - **Images:** Intercept `cc::PaintImage` before decode and ship original compressed bytes (`webp`/`jpeg`/`png`/`avif`) once by BLAKE3 hash; decode locally in CanvasKit.
   - **Video / WebGL:** Only `<video>` and WebGL/WebGPU surfaces use a compressed media side-channel (WebCodecs `VideoDecoder` → GPU texture composited via `ExternalTexture` quads in exact z-order).
5. **Swappable producers around one canonical protocol.** `bvs-proto` decouples the server and local renderer from how draw commands are captured:
   - M1: `bvs-producer-synth` (interactive test & 120fps stress scenes)
   - M2: `bvs-producer-cdp` (stock Chromium via CDP `LayerTree`)
   - M3+: `browsish-chromium` (surgical `cc::PaintOpBuffer` + `viz::CompositorFrame` capture)

## System Topology

```text
Remote Host (Linux / hotbed)                        Local Browser (any OS/device)
────────────────────────────                        ─────────────────────────────
[Producer: synth | cdp | patched Chromium]
        │ (in-proc / Unix socket / shm)
        ▼
[browsish-server (Rust)]                            [client (TS + CanvasKit Wasm)]
 • Session & tab lifecycle                          • WebGL2 / WebGPU Skia surface
 • BLAKE3 asset store + per-client cache set        • FontMgr / Typeface cache
 • zstd frame compression                           • Encoded Image → SkImage cache
 • WebSocket / WebTransport (QUIC)  ═══ BVS v1 ═══▶ • Retained DisplayList → SkPicture
 • Input routing & ack tracking     ◀══ Input  ═══  • 120fps APZ scroll predictor
```

## Chromium Interception Seam (Milestone 3)

Inside Chromium, rendering already crosses an IPC boundary via OOP-R (Out-of-Process Rasterization):

1. **Display lists (`cc::DisplayItemList` / `cc::PaintOpBuffer`):** Intercepted before tile rasterization (`cc/paint/`). Server-side Skia rasterization is bypassed for normal content layers.
2. **Fonts (`SkTextBlob` / `SkTypeface`):** Extract raw SFNT bytes via `SkTypeface::openStream()` + variation position (`SkFontArguments::VariationPosition`), emit `DefineFont` once, and serialize shaped glyph IDs + positions as `DrawGlyphs`.
3. **Images (`cc::PaintImage`):** Extract original encoded `SkData` before decode, hash with BLAKE3, emit `DefineImage` once, and emit `DrawImageRect(image_id, src, dst)`.
4. **Compositor aggregation (`viz::Display` / `viz::CompositorFrame`):** Serialize the aggregated `RenderPass` / `DrawQuad` / `SharedQuadState` tree (automatically unifying out-of-process cross-origin iframes) alongside `ScrollNode` bounds into `SceneFrame`.
5. **Dynamic surfaces (`YUVVideoDrawQuad` / `TextureDrawQuad`):** Routed to an encoder feeding `ExternalTexture(surface_id, dst_rect)` quads, decoded locally via WebCodecs `VideoDecoder`.
