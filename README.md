# browsish

A remote browser where **rendering happens locally** via vector draw-command streaming (Chromium + Skia → CanvasKit Wasm).

Instead of streaming compressed video pixels (H.264/VP9), `browsish` keeps JS, networking, auth, and tabs alive remotely while streaming retained vector display lists, fonts, compressed images, and compositor scene trees to a thin local GPU renderer.

## Architecture

- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — End-to-end architecture and the Chromium `cc::PaintOpBuffer` / `viz::CompositorFrame` capture seam.
- **[docs/PROTOCOL.md](docs/PROTOCOL.md)** — BVS (Browsish Vector Stream) v1 binary wire format.
- **[docs/ROADMAP.md](docs/ROADMAP.md)** — Multi-month milestone plan (M1 synthetic → M2 CDP bridge → M3 Chromium patch → M4 WebCodecs/WebTransport).

## Workspace Layout

- `crates/bvs-proto` — Canonical BVS binary protocol encoder/decoder and shared types.
- `crates/bvs-producer-synth` — Interactive synthetic BVS producer (typography, vector paths, gradients, scrollable layers, 60fps animation) for validating the renderer and protocol.
- `crates/browsish-server` — Rust session daemon (asset dedup, per-client cache tracking, WebSocket transport, input routing).
- `client/` — TypeScript + CanvasKit (Skia Wasm + WebGL2) web client with 120fps optimistic local scroll.

## Quickstart

```sh
# 1. Build the client
cd client && pnpm install && pnpm build

# 2. Run the server (serves the client + /ws BVS stream)
cargo run -p browsish-server -- --client-dir client/dist --listen 127.0.0.1:4747
```
