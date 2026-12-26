import { decompress } from "fzstd";
import {
  decodeServerEnvelope,
  decodeServerMessage,
  encodeServerEnvelope,
  readServerEnvelope,
} from "./codec.ts";
import type { ServerMessage } from "./types.ts";

// Display lists sent as patches: the client's side of crates/bvs-proto/src/patch.rs, which
// explains them.

const MSG_DEFINE_DISPLAY_LIST = 0x04;
/** `display_list_id: u64`, `base_checksum: u32`, `payload_len: u32`, then the zstd frame. */
const PATCH_HEADER_LEN = 16;
const ZSTD_MAGIC = 0xfd2fb528;
const ZSTD_MAX_BLOCK_BYTES = 128 * 1024;

/** FNV-1a: tells whether this is the version the patch was made against. */
function checksum(bytes: Uint8Array): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) hash = Math.imul(hash ^ bytes[i], 0x01000193);
  return hash >>> 0;
}

function dataView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** The compressed blocks of a zstd frame that has no checksum: all that follows its header. */
function zstdBlocks(frame: Uint8Array): Uint8Array {
  const descriptor = frame[4];
  const singleSegment = (descriptor & 0x20) !== 0;
  const windowBytes = singleSegment ? 0 : 1;
  const dictionaryIdBytes = [0, 1, 2, 4][descriptor & 3];
  const contentSizeBytes = [singleSegment ? 1 : 0, 2, 4, 8][descriptor >> 6];
  return frame.subarray(5 + windowBytes + dictionaryIdBytes + contentSizeBytes);
}

/**
 * Decompresses `frame`, `length` bytes compressed with `prefix` before them. fzstd takes no
 * prefix, so it is given a frame that starts with one: `prefix` in uncompressed blocks, which
 * leave a decoder as it was but for the bytes later blocks refer back to, then `frame`'s blocks.
 */
function decompressAfter(prefix: Uint8Array, frame: Uint8Array, length: number): Uint8Array {
  const blocks = zstdBlocks(frame);
  const prefixBlocks = Math.ceil(prefix.length / ZSTD_MAX_BLOCK_BYTES);
  const joined = new Uint8Array(9 + prefixBlocks * 3 + prefix.length + blocks.length);
  const view = dataView(joined);
  view.setUint32(0, ZSTD_MAGIC, true);
  joined[4] = 0xa0; // A single segment, its size in 4 bytes.
  view.setUint32(5, prefix.length + length, true);
  let at = 9;
  for (let from = 0; from < prefix.length; from += ZSTD_MAX_BLOCK_BYTES) {
    const block = prefix.subarray(from, from + ZSTD_MAX_BLOCK_BYTES);
    const header = block.length << 3; // Not the last block, uncompressed.
    joined[at] = header;
    joined[at + 1] = header >> 8;
    joined[at + 2] = header >> 16;
    joined.set(block, at + 3);
    at += 3 + block.length;
  }
  joined.set(blocks, at);
  return decompress(joined).slice(prefix.length);
}

/** A patch against a version of a display list that is not the one held. */
export class MissingBaseError extends Error {
  constructor(displayListId: bigint) {
    super(`Patch for display list 0x${displayListId.toString(16)}, whose previous version is not held`);
  }
}

/**
 * Decodes the messages of one connection (or recording), in the order they come. Only it can take
 * patches, as it holds the payload of the latest version of each display list.
 */
export class MessageDecoder {
  private displayLists = new Map<bigint, Uint8Array>();

  /**
   * The message `frame` holds; display lists are left lazy. After a `MissingBaseError` the
   * connection has lost its place and must be made again.
   */
  decode(frame: ArrayBuffer): ServerMessage {
    const envelope = readServerEnvelope(frame);
    if (envelope.patch) return this.decodePatch(envelope.payload);
    const msg = decodeServerEnvelope(envelope, { lazyDisplayLists: true });
    if (msg.kind === "DefineDisplayList") {
      // A copy: the message's own bytes may move to another thread.
      this.displayLists.set(msg.displayListId, envelope.payload.slice());
    } else if (msg.kind === "EvictResources") {
      for (const id of msg.displayLists) this.displayLists.delete(id);
    }
    return msg;
  }

  private decodePatch(patch: Uint8Array): ServerMessage {
    const header = dataView(patch);
    const id = header.getBigUint64(0, true);
    const base = this.displayLists.get(id);
    if (!base || checksum(base) !== header.getUint32(8, true)) throw new MissingBaseError(id);
    const length = header.getUint32(12, true);
    const payload = decompressAfter(base, patch.subarray(PATCH_HEADER_LEN), length);
    if (payload.length !== length) {
      throw new RangeError(`Patched display list is ${payload.length} bytes, not ${length}`);
    }
    this.displayLists.set(id, payload);
    const restoredFrame = encodeServerEnvelope(MSG_DEFINE_DISPLAY_LIST, payload);
    const msg = decodeServerMessage(restoredFrame, { lazyDisplayLists: true });
    return msg.kind === "DefineDisplayList" ? { ...msg, restoredFrame } : msg;
  }
}
