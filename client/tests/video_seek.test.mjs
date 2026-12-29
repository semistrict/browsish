import assert from "node:assert/strict";
import test from "node:test";
import { PassthroughVideoState } from "../src/renderer/video_passthrough.ts";

class FakeVideoFrame {
  constructor(timestamp) {
    this.timestamp = timestamp;
    this.closed = false;
  }
  close() {
    this.closed = true;
  }
}

class FakeEncodedVideoChunk {
  constructor(init) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.data = init.data;
  }
}

class FakeVideoDecoder {
  constructor(onOutput) {
    this.onOutput = onOutput;
    this.state = "unconfigured";
    this.decodeQueueSize = 0;
    this.resets = 0;
    this.decodedChunks = [];
    this.pendingCallbacks = [];
  }
  configure(_cfg) {
    this.state = "configured";
  }
  decode(chunk) {
    this.decodedChunks.push(chunk);
    this.decodeQueueSize += 1;
    this.pendingCallbacks.push(chunk.timestamp);
  }
  flushOne() {
    const ts = this.pendingCallbacks.shift();
    if (ts === undefined) return false;
    this.decodeQueueSize -= 1;
    this.onOutput(new FakeVideoFrame(ts));
    return true;
  }
  flushAll() {
    while (this.flushOne()) {}
  }
  reset() {
    this.resets += 1;
    this.state = "unconfigured";
    this.decodeQueueSize = 0;
    this.pendingCallbacks.length = 0;
  }
  close() {
    this.state = "closed";
    this.decodeQueueSize = 0;
    this.pendingCallbacks.length = 0;
  }
}

function setup(t) {
  const prevChunk = globalThis.EncodedVideoChunk;
  globalThis.EncodedVideoChunk = FakeEncodedVideoChunk;
  t.after(() => {
    globalThis.EncodedVideoChunk = prevChunk;
  });
  const presented = [];
  let state;
  const decoder = new FakeVideoDecoder((frame) => {
    state.onDecodedFrame(frame, (f) => {
      presented.push(f);
    });
  });
  const cfg = { codec: "avc1.64002a", codedWidth: 640, codedHeight: 360, optimizeForLatency: true };
  decoder.configure(cfg);
  state = new PassthroughVideoState({
    codec: cfg.codec,
    width: 640,
    height: 360,
    passthrough: true,
    configSeq: 1,
    decoderConfig: cfg,
    decoder,
  });
  state.gotKeyframe = true;
  return { state, decoder, presented };
}

test("backward seek from 60 s to 10 s with full decoded ring never deadlocks video", (t) => {
  const { state, decoder, presented } = setup(t);
  const payload = new Uint8Array([1, 2, 3]);

  // Decode 5 frames at 60 s (frame 0 paints immediately, leaving 4 decoded in pendingFrames)
  // plus 1 extra old packet waiting in encodedQueue behind them.
  for (let i = 0; i < 6; i++) {
    state.enqueuePacket({ isKeyframe: i === 0, timestampUs: 60_000_000 + i * 33_333, data: payload });
    state.pump();
    decoder.flushAll();
  }
  assert.equal(presented.length, 1);
  assert.equal(state.pendingFrames.length, 4);
  assert.equal(state.encodedQueue.length, 1);
  const oldFrames = [...state.pendingFrames];

  // Now Chromium resets on a backward seek to 10 s without re-sending ConfigureExternalVideo:
  // a new keyframe arrives at 10 s, followed by PresentExternalTexture(10 s).
  state.enqueuePacket({ isKeyframe: true, timestampUs: 10_000_000, data: payload });
  state.pump();
  decoder.flushAll();

  assert.equal(decoder.resets, 1, "decoder must reset on backward seek keyframe");
  assert.ok(oldFrames.every((f) => f.closed), "all stale 60 s frames must be closed");

  const reached = state.presentQueuedFrame(10_000_000, (f) => presented.push(f));
  assert.ok(reached, "must immediately present the 10 s seek frame");
  assert.equal(presented.at(-1).timestamp, 10_000_000);
});

test("paused backward seek where PresentExternalTexture arrives before the seek keyframe updates immediately", (t) => {
  const { state, decoder, presented } = setup(t);
  const payload = new Uint8Array([1, 2, 3]);

  // Fill 4 decoded frames at 60 s + 1 queued old packet.
  for (let i = 0; i < 6; i++) {
    state.enqueuePacket({ isKeyframe: i === 0, timestampUs: 60_000_000 + i * 33_333, data: payload });
    state.pump();
    decoder.flushAll();
  }
  assert.equal(state.pendingFrames.length, 4);
  const oldFrames = [...state.pendingFrames];

  // Present(10 s) arrives first while paused -> must evict stale 60 s ring so pump isn't blocked.
  state.wantedPtsUs = state.presentQueuedFrame(10_000_000, (f) => presented.push(f)) ? null : 10_000_000;
  assert.equal(state.wantedPtsUs, 10_000_000);
  assert.equal(state.pendingFrames.length, 0);
  assert.ok(oldFrames.every((f) => f.closed));

  // Seek keyframe arrives at 10 s -> decodes and satisfies wantedPtsUs immediately.
  state.enqueuePacket({ isKeyframe: true, timestampUs: 10_000_000, data: payload });
  state.pump();
  decoder.flushAll();

  assert.equal(state.wantedPtsUs, null, "wantedPtsUs must be satisfied once 10 s frame decodes");
  assert.equal(presented.at(-1).timestamp, 10_000_000);
});

test("small 350 ms backward seek (inside 250-500 ms window) also unblocks cleanly", (t) => {
  const { state, decoder, presented } = setup(t);
  const payload = new Uint8Array([1, 2, 3]);

  for (let i = 0; i < 6; i++) {
    state.enqueuePacket({ isKeyframe: i === 0, timestampUs: 10_350_000 + i * 33_333, data: payload });
    state.pump();
    decoder.flushAll();
  }
  state.enqueuePacket({ isKeyframe: true, timestampUs: 10_000_000, data: payload });
  state.pump();
  decoder.flushAll();

  const reached = state.presentQueuedFrame(10_000_000, (f) => presented.push(f));
  assert.ok(reached);
  assert.equal(presented.at(-1).timestamp, 10_000_000);
});
