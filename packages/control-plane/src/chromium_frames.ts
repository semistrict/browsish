// Chromium's own frames around a problem report's press (`chromium.brf`): small JPEGs of the
// tab as Chromium rendered it, each tagged with the scene the viewers had been sent, so a
// frame of the viewer's recording finds Chromium's frame of the same moment. The browser
// writes them (crates/bvs-producer-chromium/src/reference_frames.rs, `encode_frozen`):
//   "BRF1" | u32 manifest length | manifest (UTF-8 JSON) | the JPEGs, in order.

export interface ChromiumFrame {
  /** When Chromium drew it (epoch ms). */
  atMs: number;
  /** The latest scene the viewers had been sent then. */
  sceneSeq: number;
  width: number;
  height: number;
  /** Where its JPEG lies in the file. */
  offset: number;
  bytes: number;
}

export interface ChromiumFrames {
  /** When the viewer pressed Report (epoch ms). */
  pressedAtMs: number;
  frames: ChromiumFrame[];
}

const MAGIC = [0x42, 0x52, 0x46, 0x31]; // "BRF1"

/** The frames a `chromium.brf` holds, or null when it is not one. */
export function parseChromiumFrames(bytes: Uint8Array): ChromiumFrames | null {
  if (bytes.byteLength < 8 || MAGIC.some((b, i) => bytes[i] !== b)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = view.getUint32(4, true);
  if (8 + len > bytes.byteLength) return null;
  let manifest: { pressedAtMs?: unknown; frames?: unknown };
  try {
    manifest = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + len)));
  } catch {
    return null;
  }
  if (!Array.isArray(manifest.frames)) return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  let offset = 8 + len;
  const frames: ChromiumFrame[] = [];
  for (const raw of manifest.frames as Array<Record<string, unknown>>) {
    const size = num(raw?.bytes);
    if (size <= 0 || offset + size > bytes.byteLength) return null;
    frames.push({
      atMs: num(raw.atMs),
      sceneSeq: num(raw.sceneSeq),
      width: num(raw.width),
      height: num(raw.height),
      offset,
      bytes: size,
    });
    offset += size;
  }
  return { pressedAtMs: num(manifest.pressedAtMs), frames };
}

/** Chromium's frame of the moment the viewer's scene `sceneSeq` showed: the nearest by scene. */
export function chromiumFrameFor(frames: readonly ChromiumFrame[], sceneSeq: number): ChromiumFrame | null {
  let best: ChromiumFrame | null = null;
  for (const f of frames) {
    if (!best || Math.abs(f.sceneSeq - sceneSeq) < Math.abs(best.sceneSeq - sceneSeq)) best = f;
  }
  return best;
}

/** The JPEG of `frame`. */
export function chromiumFrameJpeg(bytes: Uint8Array, frame: ChromiumFrame): Uint8Array {
  return bytes.subarray(frame.offset, frame.offset + frame.bytes);
}
