# Profiling and optimizing the web renderer (iOS / WebKit & 3x Retina)

Browsish streams Skia display lists (`BVS v1`) and rasterizes them locally with CanvasKit
(Skia compiled to WebAssembly + WebGL2). On a Mac running Chrome, single-core CPU, WebGL2
bindings, and GPU throughput hide a lot of per-frame overhead. On an iPhone — especially a
3-year-old Pro model pushing **3x Retina** (`393×852` CSS = `1179×2556`, ~3M pixels/frame)
through WebKit's multi-process GPU IPC — the same code can drop frames on complex sites.

This document records the profiling techniques we use to reproduce, diagnose, and verify
client rendering performance, along with the 3x Retina / WebKit optimizations in
`client/src/renderer/` and `client/src/bvs/codec.ts`.

---

## 1. Profiling techniques

### A. Real iOS Simulator MobileSafari + native arm64 CPU sampling

iOS Simulator runs real arm64 MobileSafari processes (`WebContentExtension` and
`GPUExtension`) on macOS, so you can drive the real `client/dist` bundle at native 3x DPR
and take native C++/WASM/ANGLE/Metal call stacks with `/usr/bin/sample`:

1. **Boot an iPhone Simulator and open a local server URL:**
   ```bash
   xcrun simctl boot "iPhone 17 Pro"
   xcrun simctl bootstatus booted -b
   xcrun simctl openurl booted "http://127.0.0.1:4799/?session=takeover"
   ```
2. **Collect deterministic in-page metrics:**
   The client exposes `window.__browsishBench.reset()` and `window.__browsishBench.snapshot()`,
   reporting `mode`, `backend`, `fps`, `renderP95Ms`, `renderMaxMs`, `renderJankFrames`
   (`>33.4 ms`), `mainP95Ms`, `mainMaxMs`, `peakCompositeMs`, `peakCompileMs`,
   `peakWireDecodeMs`, and `peakImageDecodeMs`. Drive continuous scrolling by dispatching
   `WheelEvent`s on `#surface` (the same `backend.wheel()` path as touch drag) in a `rAF`
   loop and POST the snapshot back to a local collector.
3. **Sample WebKit's `WebContent` and `GPU` processes while scrolling:**
   ```bash
   SIMWC=$(ps -eo pid,pcpu,command | grep "CoreSimulator.*WebContent" | sort -k2 -rn | head -n1 | awk '{print $1}')
   SIMGPU=$(ps -eo pid,pcpu,command | grep "CoreSimulator.*WebKit.GPU" | sort -k2 -rn | head -n1 | awk '{print $1}')
   sample "$SIMWC" 3 -file /tmp/sim_wc.txt &
   sample "$SIMGPU" 3 -file /tmp/sim_gpu.txt &
   wait
   ```
   Look at the `WebCore: Worker` / main thread call graph in `sim_wc.txt` and the
   `RemoteGraphicsContextGL work queue` in `sim_gpu.txt` to separate JS/WASM time from
   WebKit IPC semaphore waits (`IPC::Semaphore::waitFor`, `sendSyncMessage`) and ANGLE/Metal
   driver time.
4. **Verify rendered pixels directly from the simulator:**
   ```bash
   xcrun simctl io booted screenshot /tmp/sim.png
   ```

**WebKit measurement gotchas:**
- Safari quantizes `performance.now()` to 1 ms without COOP/COEP headers; pair it with
  `rAF` delta distributions and native `sample` stacks.
- Terminating and cold-launching MobileSafari (`simctl terminate booted com.apple.mobilesafari`)
  triggers one-time Metal shader pipeline compilation (200–350 ms spike) on the first WebGL2
  draw. Warm one load before reading steady-state numbers.
- Avoid leaving many WebGL tabs open across back-to-back `simctl openurl` runs, as
  MobileSafari throttles background WebGL tabs.

### B. 6x CPU-throttled Chrome at 3x Retina + V8 CPU profiling

To approximate a 3-year-old iPhone CPU deterministically and get exact JS/WASM function
hotspots with sub-millisecond timing, drive headless Chrome over CDP with:

- `Emulation.setDeviceMetricsOverride({ width: 393, height: 852, deviceScaleFactor: 3, mobile: true })`
- `Emulation.setCPUThrottlingRate({ rate: 6 })`
- `Profiler.enable` → `Profiler.setSamplingInterval({ interval: 200 })` → `Profiler.start` / `Profiler.stop`

**Important:** CDP's `setCPUThrottlingRate` throttles the main renderer thread, not Web
Workers. Pass `?worker=0` when measuring throttled renderer CPU cost and capturing V8
inclusive/self-time stacks of `frame()`, `composite()`, `drawScene()`, `flushPendingDisplayLists()`,
and `decodeServerMessage()`.

### C. Workloads: why `browsish://stress` alone is not enough

- **`browsish://stress`** (2,000 uniform cards): only exercises simple `DrawRRect` +
  `DrawText` on a single layer; it rarely exposes real-site compositing bottlenecks.
- **`browsish://torture`**: sends a 7,200-op gradient/path/text `DefineDisplayList` +
  1024×1024 PNG every 300 ms while scrolling; catches wire-decode, image-decode, and
  re-compilation stalls.
- **Complex-site scene**: modern web apps combine blurred box shadows (`blurSigma`),
  linear-gradient rounded cards, clipped raster images (`ClipRRect` + `DrawImageRect`),
  multi-verb SVG paths (`DrawPath`), dense text, translucent sticky `backdropBlurSigma`
  headers, and periodic live `DefineDisplayList` repaints mid-scroll. Always profile both
  static scrolling and scrolling under periodic DisplayList repaints.

---

## 2. Architecture & optimizations for 3x Retina / WebKit

### 1. Direct main-thread WebGL2 IOSurface presentation on WebKit (`tile_cache.ts`, `main.ts`)

Native `sample` profiles of iOS 26.5 Simulator MobileSafari showed that running CanvasKit
on an `OffscreenCanvas` in a Web Worker spent **54% of active worker wall time** blocked
synchronously on cross-process IPC semaphores inside
`WebCore::OffscreenCanvas::scheduleCommitToPlaceholderCanvas()`:
- `RemoteImageBufferProxy::sinkIntoSerializedImageBuffer()` → `IPC::Semaphore::waitFor`
- `GraphicsLayerCARemoteAsyncContentsDisplayDelegate::tryCopyToLayer()` → `IPC::Semaphore::waitFor`
- `RemoteGraphicsContextGLProxyCocoa::prepareForDisplay()` → `sendSyncMessage`

On Chrome and Firefox, `OffscreenCanvas` commits lock-free to the compositor, so Worker mode
remains the default there. On WebKit (iOS/iPadOS browsers and Safari),
`shouldUseOffscreenWorker()` (`client/src/renderer/tile_cache.ts`) defaults to main-thread
WebGL2 so frames present directly to CoreAnimation via IOSurface with zero placeholder-buffer
copies and phase-locked touch input. Explicit `?worker=1` / `?worker=0` query params always
override the default for A/B testing.

### 2. 3x Retina WebGL2 GPU Tile Cache with per-frame FBO budgeting (`tile_cache.ts`, `engine.ts`)

Without tiling, every scroll frame at 3x DPR calls `canvas.drawPicture(pic)`, re-issuing
hundreds of Skia Ganesh draw calls (shadows, gradients, clips, paths, glyph runs) across
WASM → Emscripten JS → WebKit IPC → ANGLE → Metal 60 times per second.

`BrowsishRenderer` now mirrors the desktop Metal renderer's `GpuTileCache` for WebGL2:
- **512×512 physical-pixel tiles** (`GPU_TILE_PX = 512`, 1 MiB RGBA8888 each) in a bounded
  LRU cache (**48 MiB** on small/phone screens, **96 MiB** on desktop) with O(1) touch and
  per-`displayListId` invalidation on recompile, eviction, or WebGL context recreation.
- **Safety guards:** only tiles axis-aligned, unzoomed WebGL2 `DisplayList` layers without
  layer blur/backdrop-blur, with `opCount >= 12` and `!hasNonSrcOver` (ops using non-SrcOver
  blend modes must blend directly against the root framebuffer). Uses `FilterMode.Nearest`
  when pixel-aligned and `FilterMode.Linear` otherwise.
- **Per-frame FBO creation budget (`MAX_NEW_TILES_PER_FRAME = 3`, `NEW_TILE_BUDGET_MS = 4`):**
  In WebKit's IPC GPU process, each `surface.makeSurface()` triggers a synchronous
  `glCheckFramebufferStatus` round-trip. Rasterizing all ~15 visible 3x Retina tiles on a
  single cold or post-resize frame caused a 60–71 ms stall. Capping new FBO creations per
  frame and collapsing any remaining uncached rows into a single clipped `drawPicture` band
  eliminates both FBO storms and double-work with zero checkerboard or overdraw.

### 3. Dedicated off-thread `ImageBitmap` decode worker + eager GPU upload (`image_decoder.ts`, `image_decode_worker.ts`, `engine.ts`)

Native iOS Simulator sampling showed that WebKit executes `createImageBitmap()` **synchronously
on the calling thread's event loop** (`PendingImageBitmap` → `PNGReadPlugin` → `inflate`).
Additionally, `ck.MakeLazyImageFromTextureSource(bitmap)` never closes the `ImageBitmap`
and uploads lazily on draw.

- On main-thread WebGL2, `OffThreadImageDecoder` dispatches encoded image bytes to a tiny
  dedicated `image_decode_worker.ts` (transferring the `ArrayBuffer` in and the decoded
  `ImageBitmap` back zero-copy), moving PNG/JPEG/WebP/AVIF decompression onto its own OS
  thread.
- Decoded bitmaps are uploaded once via `surface.makeImageFromTextureSource(bitmap)` and
  closed immediately (`bitmap.close()`), freeing CPU/GPU bitmap memory right away.
- Async completions still go through `host.settle(...)` so `FlightRecorder` replays stay
  exact.

### 4. Lazy streaming DisplayList decode & 128-op chunked compilation (`codec.ts`, `engine.ts`)

Microbenchmarks on a 4,800-op `DefineDisplayList` showed 72% of `decodeServerMessage()` time
was the synchronous `BinReader.paintOp()` object-allocation loop (only 28% was `fzstd`
decompression), and compiling a single large DisplayList in one shot stalled 6x-throttled
frames for ~50 ms.

- **Lazy op streaming:** `decodeServerMessage(frame, { lazyDisplayLists: true })` keeps the
  decompressed `ops` byte slice (`LazyDisplayListOps`) instead of allocating thousands of
  temporary `PaintOp` objects inside `ws.onmessage`. Coalesced bursts that get superseded
  before compiling are never parsed at all.
- **Chunked incremental compilation:** `flushPendingDisplayLists` streams and records
  `COMPILE_CHUNK_OPS = 128` ops per `host.budget()` check into an active `PictureRecorder`,
  keeping the previous `SkPicture` and its GPU tiles on screen until the final chunk swaps
  cleanly. `FlightRecorder` logs the chunk count via `budget.end(chunks)` and `isSettled()`
  waits for `activeCompile === null`, keeping replays bit-exact.
- **Low-allocation Skia/WASM & codec hot paths:**
  - Dirty-tracked reusable `scratchPaint` (`applySolidScratchPaint`) — zero wrapper/closure
    allocations and skipped redundant WASM `set*` calls.
  - Bulk `Path.MakeFromVerbsPointsWeights` via a reusable verb-mapping `Uint8Array` (1 WASM
    call per path instead of 1 per verb).
  - Bulk little-endian typed-array copies in `BinReader` (`u16Array`, `u32Array`, `f32Array`)
    for glyphs, glyph positions, path points, gradient stops, and dash intervals.
  - Reusable scratch `Float32Array` buffers for `RRectXY`, 3×3 matrices, and gradient stops;
    cached blur `ImageFilter`s; nested `Map<bigint, Map<number, SkFont>>` + 1-entry fast
    font cache.

---

## 3. Measured results (before vs. after)

**iOS 26.5 Simulator MobileSafari (iPhone 17 Pro, 3x Retina `1206×2142`, default path):**

| Workload | Metric | Before | After |
|---|---|---:|---:|
| `browsish://torture` | FPS (steady) | 31–43 fps | **59–60 fps** |
| `browsish://torture` | `renderMaxMs` / `mainMaxMs` | 233 ms / 180 ms | **38 ms / 38 ms** |
| `browsish://torture` | `renderJankFrames` (>33.4 ms) | 26 | **7** |
| `browsish://torture` | `peakCompositeMs` / `peakCompileMs` | 10 ms / 19 ms | **2 ms / 6 ms** |
| Complex feed + backdrop blur | FPS / `renderP95Ms` / `renderMaxMs` | 51 fps / 20 ms / 29 ms | **60 fps / 17 ms / 23 ms** |
| Complex feed + live 450 ms repaints | FPS / `renderMaxMs` / jank | 54 fps / 27 ms / 0 | **60 fps / 21 ms / 0** |

**6x CPU-throttled Chrome (`393×852` @ 3x DPR, main-thread renderer):**

| Workload | Metric | Before | After |
|---|---|---:|---:|
| Complex feed + backdrop blur | Active JS/WASM CPU | 39.5% | **29.4%** (-26%) |
| Complex feed + backdrop blur | `peakCompileMs` / `mainMaxMs` | 54.3 ms / 83.3 ms | **10.9 ms / 50.0 ms** |
| Complex feed (no backdrop blur) | FPS / jank / `peakCompileMs` | 49 fps / 2 / 49.5 ms | **60 fps / 0 / 7.6 ms** |
| Dynamic complex feed (450 ms repaints) | FPS / jank / `renderMaxMs` | 50 fps / 6 / 83.3 ms | **60 fps / 0 / 16.8 ms** |
| Dynamic complex feed (450 ms repaints) | `peakCompileMs` / `peakWireDecodeMs` | 48.4 ms / 11.6 ms | **7.3 ms / 4.8 ms** |
