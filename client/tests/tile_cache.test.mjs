import assert from "node:assert/strict";
import test from "node:test";

import {
  decodeDisplayListOps,
  decodeServerMessage,
  DisplayListOpStream,
} from "../src/bvs/codec.ts";
import { BVS_MAGIC, BVS_VERSION } from "../src/bvs/types.ts";
import { BandHashTracker, bandsDifferForRect } from "../src/renderer/band_hash.ts";
import {
  computeTileGrid,
  floorDiv,
  GPU_TILE_H,
  GPU_TILE_W,
  GpuTileCache,
  LayerStabilityTracker,
  MAX_VISIBLE_TILES_PER_DRAW,
  shouldUseOffscreenWorker,
  tileKey,
} from "../src/renderer/tile_cache.ts";
import { collectTransferBuffers } from "../src/transport/io_transfer.ts";

function fakeImg(id) {
  return {
    id,
    deleted: 0,
    delete() {
      this.deleted += 1;
    },
  };
}

test("floorDiv handles negative coordinates cleanly", () => {
  assert.equal(floorDiv(0, 512), 0);
  assert.equal(floorDiv(511, 512), 0);
  assert.equal(floorDiv(512, 512), 1);
  assert.equal(floorDiv(-1, 512), -1);
  assert.equal(floorDiv(-512, 512), -1);
  assert.equal(floorDiv(-513, 512), -2);
});

test("computeTileGrid partitions visible physical pixels into wide strip tiles and rejects tiny, empty, or oversized grids", () => {
  // iPhone Pro 393x852 @ 3x DPR = 1179x2556 physical px -> 1 strip wide (1280px) x 7 strips tall (384px)
  const grid = computeTileGrid([0, 0, 393, 10000], [0, 0, 393, 852], 3, 3);
  assert.ok(grid);
  assert.equal(grid.tileW, GPU_TILE_W);
  assert.equal(grid.tileH, GPU_TILE_H);
  assert.equal(grid.tx0, 0);
  assert.equal(grid.tx1, 0);
  assert.equal(grid.ty0, 0);
  assert.equal(grid.ty1, Math.floor((2556 - 1) / GPU_TILE_H));
  assert.equal(grid.scaleXQ, 768);
  assert.equal(grid.scaleYQ, 768);

  // iPhone Pro Max 430x932 @ 3x DPR = 1290x2796 physical px -> 1 single strip wide (1344px)
  const proMax = computeTileGrid([0, 0, 430, 10000], [0, 0, 430, 932], 3, 3);
  assert.ok(proMax);
  assert.equal(proMax.tx0, 0);
  assert.equal(proMax.tx1, 0);

  // Tiny icon/badge layer below MIN_TILED_AREA_PX -> null (draw directly without FBO churn)
  assert.equal(computeTileGrid([0, 0, 32, 32], [0, 0, 32, 32], 3, 3), null);

  // Completely scrolled past visible area -> null
  assert.equal(computeTileGrid([0, 0, 393, 200], [0, 500, 393, 900], 3, 3), null);

  // Pathological zoom producing > MAX_VISIBLE_TILES_PER_DRAW tiles -> null
  const hugeW = (MAX_VISIBLE_TILES_PER_DRAW + 4) * GPU_TILE_W;
  assert.equal(computeTileGrid([0, 0, hugeW, GPU_TILE_H], [0, 0, hugeW, GPU_TILE_H], 1, 1), null);

  // Negative local coordinates produce negative tile indices
  const neg = computeTileGrid([-200, -100, 200, 100], [-200, -100, 200, 100], 2, 2);
  assert.ok(neg);
  assert.equal(neg.tx0, -1);
  assert.equal(neg.tx1, 0);
  assert.equal(neg.ty0, -1);
  assert.equal(neg.ty1, 0);
});

test("LayerStabilityTracker marks rapidly mutating layers volatile and recovers after quiet window", () => {
  const tracker = new LayerStabilityTracker();
  assert.equal(tracker.isVolatile(7n, 1000), false);
  tracker.recordMutation(7n, 1000);
  tracker.recordMutation(7n, 1200);
  assert.equal(tracker.isVolatile(7n, 1200), false);
  tracker.recordMutation(7n, 1400);
  assert.equal(tracker.isVolatile(7n, 1400), true);
  // Once animations settle past the volatile window, tiling resumes.
  assert.equal(tracker.isVolatile(7n, 3100), false);
  tracker.delete(7n);
  assert.equal(tracker.isVolatile(7n, 3100), false);
});

test("collectTransferBuffers transfers frame and distinct decoded payload buffers without duplicates", () => {
  const frame = new ArrayBuffer(32);
  // Uncompressed DisplayList viewing into `frame` -> only 1 unique buffer transferred.
  const sameBufMsg = {
    kind: "DefineDisplayList",
    displayListId: 1n,
    bounds: [0, 0, 100, 100],
    ops: [],
    lazyOps: { opCount: 0, bytes: new Uint8Array(frame, 8, 16) },
  };
  const sameList = collectTransferBuffers(frame, sameBufMsg);
  assert.equal(sameList.length, 1);
  assert.equal(sameList[0], frame);

  // Zstd-decompressed DisplayList backed by its own buffer -> both frame and payload buffer transferred.
  const payload = new Uint8Array(64);
  const diffBufMsg = {
    kind: "DefineDisplayList",
    displayListId: 2n,
    bounds: [0, 0, 100, 100],
    ops: [],
    lazyOps: { opCount: 1, bytes: payload },
  };
  const diffList = collectTransferBuffers(frame, diffBufMsg);
  assert.equal(diffList.length, 2);
  assert.equal(diffList[0], frame);
  assert.equal(diffList[1], payload.buffer);
});

test("GpuTileCache evicts LRU entries down to 75% budget and deletes every evicted image", () => {
  const MB = 1024 * 1024;
  const cache = new GpuTileCache(4 * MB);
  const imgs = [];
  for (let i = 0; i < 4; i++) {
    const img = fakeImg(i);
    imgs.push(img);
    cache.insert(tileKey(1n, 768, 768, i, 0), {
      image: img,
      localRect: [0, 0, 100, 100],
      width: 512,
      height: 512,
      bytes: MB,
      dlId: 1n,
    });
  }
  assert.equal(cache.bytes, 4 * MB);
  // Touch tile 0 so tile 1 becomes the LRU entry.
  assert.ok(cache.get(tileKey(1n, 768, 768, 0, 0)));
  assert.equal(cache.hits, 1);

  // Inserting a 5th 1 MiB tile exceeds 4 MiB -> evicts down to <= 3 MiB (tiles 1 and 2).
  const img4 = fakeImg(4);
  cache.insert(tileKey(2n, 768, 768, 0, 0), {
    image: img4,
    localRect: [0, 0, 100, 100],
    width: 512,
    height: 512,
    bytes: MB,
    dlId: 2n,
  });
  assert.equal(cache.bytes, 3 * MB);
  assert.equal(imgs[0].deleted, 0, "recently used tile 0 survives eviction");
  assert.equal(imgs[1].deleted, 1, "LRU tile 1 evicted and deleted");
  assert.equal(imgs[2].deleted, 1, "LRU tile 2 evicted and deleted");
  assert.equal(imgs[3].deleted, 0);
  assert.equal(img4.deleted, 0);

  // Per-DL invalidation frees only dlId 1's tiles and leaves dlId 2 intact.
  cache.invalidateDisplayList(1n);
  assert.equal(imgs[0].deleted, 1);
  assert.equal(imgs[3].deleted, 1);
  assert.equal(img4.deleted, 0);
  assert.equal(cache.bytes, MB);

  cache.clear();
  assert.equal(img4.deleted, 1);
  assert.equal(cache.bytes, 0);
  assert.equal(cache.size, 0);
});

test("shouldUseOffscreenWorker disables OffscreenWorker by default on WebKit/iOS and honors overrides", () => {
  const iosSafari =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5 Mobile/15E148 Safari/604.1";
  const iosChrome =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/135.0.0.0 Mobile/15E148 Safari/604.1";
  const macSafari =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5 Safari/605.1.15";
  const macChrome =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36";
  const linuxFirefox =
    "Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0";

  const base = {
    hasOffscreenCanvas: true,
    forceMainThread: false,
    forceWorker: false,
    forceSoftware: false,
  };

  assert.equal(shouldUseOffscreenWorker({ ...base, userAgent: iosSafari }), false);
  assert.equal(shouldUseOffscreenWorker({ ...base, userAgent: iosChrome }), false);
  assert.equal(shouldUseOffscreenWorker({ ...base, userAgent: macSafari }), false);
  // iPadOS desktop-class UA reports MacIntel with touch points > 1
  assert.equal(
    shouldUseOffscreenWorker({
      ...base,
      userAgent: macChrome,
      platform: "MacIntel",
      maxTouchPoints: 5,
    }),
    false,
  );
  // Chrome & Firefox on desktop keep OffscreenWorker
  assert.equal(shouldUseOffscreenWorker({ ...base, userAgent: macChrome }), true);
  assert.equal(shouldUseOffscreenWorker({ ...base, userAgent: linuxFirefox }), true);

  // Explicit overrides always win
  assert.equal(
    shouldUseOffscreenWorker({ ...base, userAgent: iosSafari, forceWorker: true }),
    true,
  );
  assert.equal(
    shouldUseOffscreenWorker({ ...base, userAgent: macChrome, forceMainThread: true }),
    false,
  );
  assert.equal(
    shouldUseOffscreenWorker({ ...base, userAgent: macChrome, forceSoftware: true }),
    false,
  );
});

test("lazy DefineDisplayList op streaming matches eager decode bit-for-bit across bulk typed-array ops", () => {
  // Build a binary DefineDisplayList containing DrawPath, DrawGlyphs, and a Linear gradient + dash DrawRect.
  const bytes = new Uint8Array(1024);
  const dv = new DataView(bytes.buffer);
  let pos = 0;
  const u8 = (v) => { dv.setUint8(pos, v); pos += 1; };
  const u16 = (v) => { dv.setUint16(pos, v, true); pos += 2; };
  const u32 = (v) => { dv.setUint32(pos, v, true); pos += 4; };
  const u64 = (v) => { dv.setBigUint64(pos, v, true); pos += 8; };
  const f32 = (v) => { dv.setFloat32(pos, v, true); pos += 4; };

  // Reserve 10-byte envelope header
  pos = 10;
  const payloadStart = pos;
  u64(0x4000n); // displayListId
  f32(0); f32(0); f32(393); f32(852); // bounds
  u32(3); // opCount
  const opsLenPos = pos;
  u32(0);
  const opsStart = pos;

  // Op 0: DrawPath (Move, Line, Close)
  u8(0x14);
  u32(3); u8(0); u8(1); u8(4);
  u32(4); f32(1.5); f32(2.25); f32(10.75); f32(20.5);
  u8(1); // evenOdd
  u8(2); u32(0xff112233); u8(0); // simple solid fill paint

  // Op 1: DrawGlyphs (3 glyphs)
  u8(0x16);
  u64(42n); f32(14.5); f32(10); f32(24);
  u8(2); u32(0xffffffff); u8(0); // paint
  u16(3);
  u16(65); u16(66); u16(67);
  f32(0); f32(0); f32(8.5); f32(0); f32(17.25); f32(-1.5);

  // Op 2: DrawRect with Linear gradient + dash
  u8(0x10);
  f32(4); f32(8); f32(100); f32(48);
  u8(1 | 2 | 4 | 16); // stroke + aa + shader + dash
  u32(0xff00ff00);
  f32(2.0); // strokeWidth
  u8(0); // blendMode
  u8(0); f32(0); f32(0); f32(100); f32(48); // Linear
  u8(0); f32(1); f32(0); f32(0); f32(0); f32(1); f32(0); // tile + identity
  u8(2); u32(0xff111111); u32(0xff222222); f32(0); f32(1);
  f32(1.5); u8(2); f32(4); f32(2); // dash phase + intervals

  const opsLen = pos - opsStart;
  dv.setUint32(opsLenPos, opsLen, true);
  const payloadLen = pos - payloadStart;
  dv.setUint16(0, BVS_MAGIC, true);
  dv.setUint8(2, BVS_VERSION);
  dv.setUint8(3, 0x04);
  dv.setUint8(4, 0);
  dv.setUint8(5, 0);
  dv.setUint32(6, payloadLen, true);

  const frame = bytes.buffer.slice(0, pos);
  const eager = decodeServerMessage(frame);
  const lazy = decodeServerMessage(frame, { lazyDisplayLists: true });
  assert.equal(eager.kind, "DefineDisplayList");
  assert.equal(lazy.kind, "DefineDisplayList");
  assert.ok(lazy.lazyOps);
  assert.equal(lazy.ops.length, 0);
  assert.equal(lazy.lazyOps.opCount, 3);

  const streamed = [];
  const stream = new DisplayListOpStream(lazy.lazyOps);
  while (stream.hasNext()) streamed.push(stream.next());
  assert.deepEqual(streamed, eager.ops);
  assert.deepEqual(decodeDisplayListOps(lazy.lazyOps), eager.ops);
});

function solidPaint(color = 0xffffffff, blendMode = 0) {
  return {
    color,
    stroke: false,
    strokeWidth: 0,
    antialias: true,
    blendMode,
    shader: null,
    blurSigma: null,
    dash: null,
  };
}

function hashOps(ops, ctxOverrides = {}) {
  const ctx = {
    hasImage: ctxOverrides.hasImage ?? (() => false),
    fontVersion: ctxOverrides.fontVersion ?? (() => 1),
    pictureVersion: ctxOverrides.pictureVersion ?? (() => 1),
  };
  const tracker = new BandHashTracker();
  for (const op of ops) tracker.pushOp(op, ctx);
  return tracker.finish();
}

test("BandHashTracker allows opaque kSrc background and nested SaveLayer DstIn while rejecting true top-level non-SrcOver", () => {
  // CNN-style root layer: opaque white kSrc clear + nested SaveLayer containing a DstIn mask.
  const cnnLike = hashOps([
    { kind: "DrawRect", rect: [0, 0, 402, 30737], paint: solidPaint(0xffffffff, 4) },
    { kind: "SaveLayer", bounds: [0, 100, 402, 300], alpha: 255, blendMode: 0, blurSigma: 0 },
    { kind: "SaveLayer", bounds: [0, 100, 402, 300], alpha: 255, blendMode: 8, blurSigma: 0 },
    { kind: "DrawRect", rect: [10, 110, 100, 200], paint: solidPaint(0xff000000, 8) },
    { kind: "Restore" },
    { kind: "Restore" },
  ]);
  assert.equal(cnnLike.hasNonSrcOver, false);

  // Translucent kSrc at top level IS non-SrcOver (erases pixels behind the layer).
  const translucentSrc = hashOps([
    { kind: "DrawRect", rect: [0, 0, 100, 100], paint: solidPaint(0x80ffffff, 4) },
  ]);
  assert.equal(translucentSrc.hasNonSrcOver, true);

  // Top-level Multiply blend IS non-SrcOver.
  const topMultiply = hashOps([
    { kind: "DrawRect", rect: [0, 0, 100, 100], paint: solidPaint(0xff112233, 1) },
  ]);
  assert.equal(topMultiply.hasNonSrcOver, true);

  // Top-level SaveLayer with DstIn IS non-SrcOver.
  const topDstInLayer = hashOps([
    { kind: "SaveLayer", bounds: [0, 0, 100, 100], alpha: 255, blendMode: 8, blurSigma: 0 },
    { kind: "Restore" },
  ]);
  assert.equal(topDstInLayer.hasNonSrcOver, true);
});

test("BandHashTracker preserves visible-strip hashes across Blink interest-rect shifts, page height growth, and localized image decodes", () => {
  const baseOps = [
    { kind: "DrawRect", rect: [0, 0, 402, 30737], paint: solidPaint(0xffffffff, 4) },
    { kind: "DrawRect", rect: [16, 1000, 386, 1100], paint: solidPaint(0xff222222, 0) },
    {
      kind: "DrawImageRect",
      imageId: 42n,
      src: [0, 0, 640, 360],
      dst: [16, 1200, 386, 1400],
      alpha: 255,
    },
    { kind: "DrawRect", rect: [16, 1500, 386, 1600], paint: solidPaint(0xff333333, 0) },
  ];

  const snapA = hashOps(baseOps, { hasImage: () => false });

  // Simulate Blink interest-rect shift: page height grows below the fold + new ops added at y=5500.
  const shiftedOps = [
    { kind: "DrawRect", rect: [0, 0, 402, 32500], paint: solidPaint(0xffffffff, 4) },
    ...baseOps.slice(1),
    { kind: "DrawRect", rect: [16, 5500, 386, 5700], paint: solidPaint(0xff990000, 0) },
  ];
  const snapB = hashOps(shiftedOps, { hasImage: () => false });

  // Visible strips at y=900..1700 did not change at all.
  assert.equal(bandsDifferForRect(snapA, snapB, [0, 896, 402, 1152]), false);
  assert.equal(bandsDifferForRect(snapA, snapB, [0, 1152, 402, 1408]), false);
  assert.equal(bandsDifferForRect(snapA, snapB, [0, 1408, 402, 1664]), false);
  // Far-offscreen strip at y=5500 DID change.
  assert.equal(bandsDifferForRect(snapA, snapB, [0, 5400, 402, 5800]), true);

  // Now image 42 finishes decoding: ONLY the strip overlapping [1200..1400] should invalidate!
  const snapC = hashOps(shiftedOps, { hasImage: (id) => id === 42n });
  assert.equal(bandsDifferForRect(snapB, snapC, [0, 896, 402, 1152]), false);
  assert.equal(bandsDifferForRect(snapB, snapC, [0, 1152, 402, 1408]), true);
  assert.equal(bandsDifferForRect(snapB, snapC, [0, 1408, 402, 1664]), false);
});

test("GpuTileCache.invalidateDisplayListWhere evicts only dirty tiles and retains unchanged strips", () => {
  const MB = 1024 * 1024;
  const cache = new GpuTileCache(16 * MB);
  const strip0 = fakeImg(0);
  const strip1 = fakeImg(1);
  const strip2 = fakeImg(2);
  cache.insert(tileKey(9n, 768, 768, 0, 0), {
    image: strip0,
    localRect: [0, 0, 402, 128],
    width: 1206,
    height: 384,
    bytes: 2 * MB,
    dlId: 9n,
  });
  cache.insert(tileKey(9n, 768, 768, 0, 1), {
    image: strip1,
    localRect: [0, 128, 402, 256],
    width: 1206,
    height: 384,
    bytes: 2 * MB,
    dlId: 9n,
  });
  cache.insert(tileKey(9n, 768, 768, 0, 2), {
    image: strip2,
    localRect: [0, 256, 402, 384],
    width: 1206,
    height: 384,
    bytes: 2 * MB,
    dlId: 9n,
  });
  assert.equal(cache.hasTilesForDisplayList(9n), true);

  // Evict only strip 1 (y = 128..256).
  const evicted = cache.invalidateDisplayListWhere(9n, (e) => e.localRect[1] === 128);
  assert.equal(evicted, 1);
  assert.equal(strip0.deleted, 0);
  assert.equal(strip1.deleted, 1);
  assert.equal(strip2.deleted, 0);
  assert.equal(cache.size, 2);
  assert.equal(cache.bytes, 4 * MB);
  assert.equal(cache.hasTilesForDisplayList(9n), true);

  // Evict remaining strips.
  const evictedRest = cache.invalidateDisplayListWhere(9n, () => true);
  assert.equal(evictedRest, 2);
  assert.equal(cache.size, 0);
  assert.equal(cache.bytes, 0);
  assert.equal(cache.hasTilesForDisplayList(9n), false);
});
