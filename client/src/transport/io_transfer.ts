import type { ServerMessage } from "../bvs/types.ts";

/**
 * Collects every distinct ArrayBuffer backing `frame` and any decoded binary payload in `msg`
 * so posting from the IO/Decode Worker to the main thread is zero-copy.
 */
export function collectTransferBuffers(frame: ArrayBuffer, msg: ServerMessage): ArrayBuffer[] {
  const seen = new Set<ArrayBuffer>();
  const out: ArrayBuffer[] = [];
  const add = (buf: ArrayBufferLike | undefined) => {
    if (!buf || !(buf instanceof ArrayBuffer) || buf.byteLength === 0 || seen.has(buf)) return;
    seen.add(buf);
    out.push(buf);
  };
  add(frame);
  switch (msg.kind) {
    case "DefineFont":
    case "DefineImage":
    case "UpdateExternalTexture":
    case "AudioChunk":
      add(msg.data.buffer);
      break;
    case "ConfigureExternalVideo":
      add(msg.description.buffer);
      break;
    case "DefineDisplayList":
      if (msg.lazyOps) add(msg.lazyOps.bytes.buffer);
      add(msg.restoredFrame);
      break;
    default:
      break;
  }
  return out;
}
