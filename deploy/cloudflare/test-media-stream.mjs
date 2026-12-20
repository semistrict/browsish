import assert from "node:assert/strict";
import { createAdaptiveMediaStream } from "@browsish/control-plane/media_stream";

const BVS_MAGIC = 0x4256;
const BVS_VERSION = 1;
const MSG_UPDATE_EXTERNAL_TEXTURE = 0x0b;
const MSG_AUDIO_CHUNK = 0x0c;
const MSG_CONFIGURE_EXTERNAL_VIDEO = 0x14;
const MSG_PRESENT_EXTERNAL_TEXTURE = 0x15;

const MEDIA_FLAG_KEYFRAME = 1 << 2;
const MEDIA_FLAG_PASSTHROUGH = 1 << 3;
const MEDIA_FLAG_DISCARDABLE = 1 << 4;

function makeEnvelope(msgType, metaByte, surfaceIdLo, payloadExtraLen = 32) {
  const payloadLen = 26 + payloadExtraLen;
  const out = new Uint8Array(10 + payloadLen);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, BVS_MAGIC, true);
  dv.setUint8(2, BVS_VERSION);
  dv.setUint8(3, msgType);
  dv.setUint8(4, 0);
  dv.setUint8(5, metaByte);
  dv.setUint32(6, payloadLen, true);
  dv.setUint32(10, surfaceIdLo, true);
  dv.setUint32(14, 0xd0000000, true);
  return out;
}

function frameWithLen(envelope) {
  const out = new Uint8Array(4 + envelope.byteLength);
  new DataView(out.buffer).setUint32(0, envelope.byteLength, true);
  out.set(envelope, 4);
  return out;
}

function parseFrames(chunks) {
  const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    merged.set(c, pos);
    pos += c.byteLength;
  }
  const frames = [];
  let off = 0;
  while (off + 4 <= merged.byteLength) {
    const len = new DataView(merged.buffer, merged.byteOffset + off, 4).getUint32(0, true);
    const env = merged.slice(off + 4, off + 4 + len);
    frames.push({ msgType: env[3], meta: env[5], len });
    off += 4 + len;
  }
  assert.equal(off, merged.byteLength, "all bytes consumed cleanly");
  return frames;
}

// Test 1: Under backpressure, Layer 2 then Layer 1 frames are shed while Configure + L0 + Audio survive.
{
  let upstreamCtrl;
  const upstream = new ReadableStream({
    start(c) {
      upstreamCtrl = c;
    },
  });

  let finalStats = null;
  const adapted = createAdaptiveMediaStream(upstream, {
    softQueueFrames: 2,
    medQueueFrames: 5,
    hardQueueFrames: 12,
    onStats: (s) => {
      finalStats = s;
    },
  });

  // Enqueue a burst before reading so the edge queue builds backpressure.
  const cfg = makeEnvelope(MSG_CONFIGURE_EXTERNAL_VIDEO, 0, 1, 16);
  const kf = makeEnvelope(MSG_UPDATE_EXTERNAL_TEXTURE, MEDIA_FLAG_KEYFRAME, 1, 100);
  const l0 = makeEnvelope(MSG_UPDATE_EXTERNAL_TEXTURE, 0, 1, 100);
  const l1 = makeEnvelope(MSG_UPDATE_EXTERNAL_TEXTURE, 1 | MEDIA_FLAG_DISCARDABLE, 1, 100);
  const l2 = makeEnvelope(MSG_UPDATE_EXTERNAL_TEXTURE, 2 | MEDIA_FLAG_DISCARDABLE, 1, 100);
  const audio = makeEnvelope(MSG_AUDIO_CHUNK, 0, 1, 40);

  // Send in small arbitrary TCP-like slices to also verify frame reassembly across chunk boundaries.
  const burst = [cfg, kf, l2, l1, l2, l0, l2, l1, l2, audio, l0, l2, l0, l1, l2];
  const allWire = burst.map(frameWithLen);
  const totalBytes = allWire.reduce((a, b) => a + b.byteLength, 0);
  const flat = new Uint8Array(totalBytes);
  let p = 0;
  for (const w of allWire) {
    flat.set(w, p);
    p += w.byteLength;
  }

  for (let i = 0; i < flat.byteLength; i += 17) {
    upstreamCtrl.enqueue(flat.subarray(i, Math.min(i + 17, flat.byteLength)));
  }
  upstreamCtrl.close();

  // Wait one microtask so pumpUpstream processes the entire burst while downstream hasn't pulled yet.
  await new Promise((r) => setTimeout(r, 10));

  const reader = adapted.getReader();
  const outChunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    outChunks.push(value);
  }

  const outFrames = parseFrames(outChunks);
  assert.equal(outFrames[0].msgType, MSG_CONFIGURE_EXTERNAL_VIDEO, "config preserved first");
  assert.ok(outFrames.some((f) => f.msgType === MSG_AUDIO_CHUNK), "audio preserved");
  assert.ok(finalStats && finalStats.droppedLayer2 > 0, "dropped layer-2 frames under soft lag");
  assert.ok(finalStats && finalStats.droppedLayer1 > 0, "dropped layer-1 frames under medium lag");
}

// Test 2: Severe congestion gates non-keyframes until next keyframe arrives, and coalesces presents.
{
  let upstreamCtrl;
  const upstream = new ReadableStream({
    start(c) {
      upstreamCtrl = c;
    },
  });

  let finalStats = null;
  const adapted = createAdaptiveMediaStream(upstream, {
    softQueueFrames: 1,
    medQueueFrames: 2,
    hardQueueFrames: 3,
    onStats: (s) => {
      finalStats = s;
    },
  });

  const kf1 = makeEnvelope(MSG_UPDATE_EXTERNAL_TEXTURE, MEDIA_FLAG_KEYFRAME, 2, 64);
  const d1 = makeEnvelope(MSG_UPDATE_EXTERNAL_TEXTURE, 0, 2, 64);
  const d2 = makeEnvelope(MSG_UPDATE_EXTERNAL_TEXTURE, 0, 2, 64);
  const d3 = makeEnvelope(MSG_UPDATE_EXTERNAL_TEXTURE, 0, 2, 64);
  const d4 = makeEnvelope(MSG_UPDATE_EXTERNAL_TEXTURE, 0, 2, 64);
  const p1 = makeEnvelope(MSG_PRESENT_EXTERNAL_TEXTURE, 0, 2, 0);
  const p2 = makeEnvelope(MSG_PRESENT_EXTERNAL_TEXTURE, 0, 2, 0);
  const kf2 = makeEnvelope(MSG_UPDATE_EXTERNAL_TEXTURE, MEDIA_FLAG_KEYFRAME, 2, 64);
  const d5 = makeEnvelope(MSG_UPDATE_EXTERNAL_TEXTURE, 0, 2, 64);

  for (const env of [kf1, d1, d2, d3, d4, d1, d2, d3, p1, p2, kf2, d5]) {
    upstreamCtrl.enqueue(frameWithLen(env));
  }
  upstreamCtrl.close();

  await new Promise((r) => setTimeout(r, 10));

  const reader = adapted.getReader();
  const outChunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    outChunks.push(value);
  }

  const outFrames = parseFrames(outChunks);
  assert.ok(finalStats && finalStats.droppedDelta > 0, "dropped deltas under hard congestion");
  assert.ok(finalStats && finalStats.coalescedPresents >= 1, "coalesced queued present ticks");
  const texFrames = outFrames.filter((f) => f.msgType === MSG_UPDATE_EXTERNAL_TEXTURE);
  assert.ok(texFrames.length >= 1, "at least final keyframe delivered");
  assert.ok((texFrames[texFrames.length - 2]?.meta & MEDIA_FLAG_KEYFRAME) !== 0 || (texFrames[texFrames.length - 1]?.meta & MEDIA_FLAG_KEYFRAME) !== 0, "recovery starts on keyframe");
}

// Test 3: Passthrough GOP replay burst (> hardQueueFrames) is NOT dropped or keyframe-gated.
{
  let upstreamCtrl;
  const upstream = new ReadableStream({
    start(c) {
      upstreamCtrl = c;
    },
  });

  let finalStats = null;
  const adapted = createAdaptiveMediaStream(upstream, {
    softQueueFrames: 12,
    medQueueFrames: 24,
    hardQueueFrames: 48,
    onStats: (s) => {
      finalStats = s;
    },
  });

  const cfg = makeEnvelope(MSG_CONFIGURE_EXTERNAL_VIDEO, 0, 3, 16);
  upstreamCtrl.enqueue(frameWithLen(cfg));
  const kf = makeEnvelope(
    MSG_UPDATE_EXTERNAL_TEXTURE,
    MEDIA_FLAG_KEYFRAME | MEDIA_FLAG_PASSTHROUGH,
    3,
    256,
  );
  upstreamCtrl.enqueue(frameWithLen(kf));
  // 100 delta frames + interleaved audio (exceeds default hardQueueFrames = 48).
  for (let i = 0; i < 100; i++) {
    upstreamCtrl.enqueue(
      frameWithLen(makeEnvelope(MSG_UPDATE_EXTERNAL_TEXTURE, MEDIA_FLAG_PASSTHROUGH, 3, 256)),
    );
    upstreamCtrl.enqueue(frameWithLen(makeEnvelope(MSG_AUDIO_CHUNK, 0, 3, 40)));
  }
  upstreamCtrl.close();

  await new Promise((r) => setTimeout(r, 10));

  const reader = adapted.getReader();
  const outChunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    outChunks.push(value);
  }

  const outFrames = parseFrames(outChunks);
  const texFrames = outFrames.filter((f) => f.msgType === MSG_UPDATE_EXTERNAL_TEXTURE);
  assert.equal(texFrames.length, 101, "all 101 passthrough GOP frames delivered intact");
  assert.equal(finalStats?.droppedDelta ?? -1, 0, "no passthrough deltas dropped on GOP burst");
}

console.log("test-media-stream: all assertions passed");
