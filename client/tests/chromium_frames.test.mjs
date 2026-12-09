// Chromium's frames of a report (chromium.brf), as the replay viewer reads them.

import assert from "node:assert/strict";
import test from "node:test";

import { chromiumFrameFor, decodeChromiumFrames } from "../src/replay/chromium_frames.ts";

function brf(pressedAtMs, frames) {
  const manifest = new TextEncoder().encode(
    JSON.stringify({
      pressedAtMs,
      frames: frames.map((f) => ({ atMs: f.atMs, sceneSeq: f.sceneSeq, width: 640, height: 400, bytes: f.jpeg.length })),
    }),
  );
  const out = new Uint8Array(8 + manifest.length + frames.reduce((n, f) => n + f.jpeg.length, 0));
  out.set(new TextEncoder().encode("BRF1"));
  new DataView(out.buffer).setUint32(4, manifest.length, true);
  out.set(manifest, 8);
  let at = 8 + manifest.length;
  for (const f of frames) {
    out.set(f.jpeg, at);
    at += f.jpeg.length;
  }
  return out;
}

test("Chromium's frames decode and line up with the replay's scenes", async () => {
  const set = decodeChromiumFrames(
    brf(9_000, [
      { atMs: 8_000, sceneSeq: 12, jpeg: new Uint8Array([7]) },
      { atMs: 8_400, sceneSeq: 20, jpeg: new Uint8Array([8, 9]) },
    ]),
  );
  assert.equal(set.pressedAtMs, 9_000);
  assert.deepEqual(set.frames.map((f) => [f.sceneSeq, f.width]), [[12, 640], [20, 640]]);
  const frame = chromiumFrameFor(set.frames, 18);
  assert.equal(frame.sceneSeq, 20);
  assert.deepEqual([...new Uint8Array(await frame.jpeg.arrayBuffer())], [8, 9]);
  assert.equal(frame.jpeg.type, "image/jpeg");
  assert.throws(() => decodeChromiumFrames(new TextEncoder().encode("BRC1....")));
});
