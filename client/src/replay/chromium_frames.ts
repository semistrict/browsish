// Chromium's own frames around a problem report's press (`chromium.brf`), for the replay
// viewer to show beside the frame it replays: when Chromium drew the same artifact, the page
// (or Chromium) did, not Browsish. The browser writes the file
// (crates/bvs-producer-chromium/src/reference_frames.rs); the Worker reads it the same way
// (deploy/cloudflare/src/chromium_frames.ts).
//   "BRF1" | u32 manifest length | manifest (UTF-8 JSON) | the JPEGs, in order.

export interface ChromiumFrame {
  /** When Chromium drew it (epoch ms). */
  atMs: number;
  /** The latest scene the viewers had been sent then: a recording's prints carry the same. */
  sceneSeq: number;
  width: number;
  height: number;
  jpeg: Blob;
}

export interface ChromiumFrames {
  /** When the viewer pressed Report (epoch ms). */
  pressedAtMs: number;
  frames: ChromiumFrame[];
}

/** The frames a `chromium.brf` holds; throws when it is not one. */
export function decodeChromiumFrames(bytes: Uint8Array): ChromiumFrames {
  const magic = new TextDecoder().decode(bytes.subarray(0, 4));
  if (bytes.byteLength < 8 || magic !== "BRF1") throw new Error("Not Chromium's frames");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = view.getUint32(4, true);
  const manifest = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + len))) as {
    pressedAtMs: number;
    frames: Array<{ atMs: number; sceneSeq: number; width: number; height: number; bytes: number }>;
  };
  let at = 8 + len;
  const frames = manifest.frames.map((f) => {
    if (at + f.bytes > bytes.byteLength) throw new Error("Truncated Chromium frames");
    const jpeg = new Blob([bytes.slice(at, at + f.bytes)], { type: "image/jpeg" });
    at += f.bytes;
    return { atMs: f.atMs, sceneSeq: f.sceneSeq, width: f.width, height: f.height, jpeg };
  });
  return { pressedAtMs: manifest.pressedAtMs, frames };
}

/** Chromium's frame of the moment scene `sceneSeq` showed: the nearest by scene. */
export function chromiumFrameFor(frames: readonly ChromiumFrame[], sceneSeq: number): ChromiumFrame | null {
  let best: ChromiumFrame | null = null;
  for (const f of frames) {
    if (!best || Math.abs(f.sceneSeq - sceneSeq) < Math.abs(best.sceneSeq - sceneSeq)) best = f;
  }
  return best;
}
