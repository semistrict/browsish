// A flight recording: the last few seconds of a render core, enough to run it again exactly.
// See docs/RECORDING.md.
//
// It starts from a keyframe (the frames that rebuild what the viewer held, and the core's own
// state at that moment) and then logs, in order, every input the core took, every display
// frame it drew, and every moment asynchronous work completed.
//
// File layout (little-endian):
//   "BRC1" | u32 manifest length | manifest (UTF-8 JSON) | u32 blob count | u32 length per blob | blobs
// The manifest is `Recording` as JSON, with each ArrayBuffer replaced by {"$b": blob index}
// and each bigint by {"$n": "decimal"}.

import type { CoreInput, CoreState } from "../renderer/core";
import type { FramePrint } from "../renderer/host";

export const RECORDING_VERSION = 1;
const MAGIC = 0x31435242; // "BRC1"

export interface RecordingMeta {
  version: number;
  /** Wall-clock time (epoch ms) of the recording's export. */
  exportedAtMs: number;
  /** The `performance.now()` reading at export, to place log times on the wall clock. */
  exportedAtPerfMs: number;
  mode: "MainThread" | "OffscreenWorker";
  backend: "WebGL2" | "Software";
  nativeImageDecode: boolean;
  forceSoftware: boolean;
  userAgent: string;
}

/** Where a recording starts. */
export interface Keyframe {
  /** When it was cut (ms, on the recording device's `performance.now()` clock). */
  t: number;
  /** Server frames that rebuild the resources and scene the core held, in apply order. */
  frames: ArrayBuffer[];
  state: CoreState;
  /** The number the next asynchronous step got: the log's numbered `async` entries count from here. */
  nextOp: number;
  /**
   * Whether the core had settled (nothing waiting to compile or decode). A replay of an
   * unsettled keyframe may differ for its first frames.
   */
  settled: boolean;
}

/**
 * One step of the core. `budgets` lists, in order, how many items each budgeted run of work
 * (display-list compiles) got through while the step ran.
 */
export type LogEntry =
  | { t: number; kind: "input"; input: CoreInput; budgets?: number[] }
  | { t: number; kind: "draw"; print: FramePrint | null; budgets?: number[] }
  /**
   * Asynchronous work completed and its continuation ran: `settle` step number `op` (`ok`
   * false: it failed), or a call of the callback named `op` (renderer/host.ts).
   */
  | { t: number; kind: "async"; op: number | string; ok: boolean; budgets?: number[] };

export interface Recording {
  meta: RecordingMeta;
  keyframe: Keyframe;
  log: LogEntry[];
}

export function encodeRecording(rec: Recording): Uint8Array {
  const blobs: ArrayBuffer[] = [];
  const blobIndex = new Map<ArrayBuffer, number>();
  const manifest = JSON.stringify(rec, (_key, value: unknown) => {
    if (typeof value === "bigint") return { $n: value.toString() };
    if (value instanceof ArrayBuffer) {
      let index = blobIndex.get(value);
      if (index === undefined) {
        index = blobs.length;
        blobs.push(value);
        blobIndex.set(value, index);
      }
      return { $b: index };
    }
    return value;
  });
  const manifestBytes = new TextEncoder().encode(manifest);
  const blobBytes = blobs.reduce((sum, b) => sum + b.byteLength, 0);
  const out = new Uint8Array(4 + 4 + manifestBytes.length + 4 + 4 * blobs.length + blobBytes);
  const view = new DataView(out.buffer);
  let at = 0;
  view.setUint32(at, MAGIC, true);
  view.setUint32((at += 4), manifestBytes.length, true);
  out.set(manifestBytes, (at += 4));
  view.setUint32((at += manifestBytes.length), blobs.length, true);
  at += 4;
  for (const b of blobs) {
    view.setUint32(at, b.byteLength, true);
    at += 4;
  }
  for (const b of blobs) {
    out.set(new Uint8Array(b), at);
    at += b.byteLength;
  }
  return out;
}

export function decodeRecording(bytes: Uint8Array): Recording {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 12 || view.getUint32(0, true) !== MAGIC) {
    throw new Error("Not a Browsish recording");
  }
  const manifestLen = view.getUint32(4, true);
  let at = 8;
  const manifest = new TextDecoder().decode(bytes.subarray(at, at + manifestLen));
  at += manifestLen;
  const count = view.getUint32(at, true);
  at += 4;
  const lengths: number[] = [];
  for (let i = 0; i < count; i++, at += 4) lengths.push(view.getUint32(at, true));
  const blobs: ArrayBuffer[] = [];
  for (const len of lengths) {
    if (at + len > bytes.byteLength) throw new Error("Truncated Browsish recording");
    blobs.push(bytes.slice(at, at + len).buffer);
    at += len;
  }
  const rec = JSON.parse(manifest, (_key, value: unknown) => {
    if (value && typeof value === "object") {
      const tagged = value as { $n?: unknown; $b?: unknown };
      if (typeof tagged.$n === "string") return BigInt(tagged.$n);
      if (typeof tagged.$b === "number") return blobs[tagged.$b];
    }
    return value;
  }) as Recording;
  if (rec.meta?.version !== RECORDING_VERSION) {
    throw new Error(`Unsupported recording version ${rec.meta?.version}`);
  }
  return rec;
}

const GZIP_MAGIC = [0x1f, 0x8b];

async function pipeThrough(bytes: Uint8Array, stream: GenericTransformStream): Promise<Uint8Array> {
  const piped = new Blob([bytes as BlobPart]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(piped).arrayBuffer());
}

export function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  return pipeThrough(bytes, new CompressionStream("gzip"));
}

/** Gunzips `bytes` if they are gzip, else returns them as they are. */
export function gunzipIfNeeded(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes[0] === GZIP_MAGIC[0] && bytes[1] === GZIP_MAGIC[1]) {
    return pipeThrough(bytes, new DecompressionStream("gzip"));
  }
  return Promise.resolve(bytes);
}
