// Dedicated IO + Decode Worker for MainThread WebGL2 mode (WebKit/iOS/Safari):
// keeps WebSocket, /media-stream HTTP/3 framing, pure-JS Zstd decompression (fzstd),
// BVS binary decoding, and createImageBitmap off the UI/WebGL main thread so touch
// scrolling and 60/120Hz presentation stay uninterrupted.

import { decodeServerMessage } from "../bvs/codec";
import type { ServerMessage } from "../bvs/types";
import type { SessionJoinMode } from "../session_conflict";
import { collectTransferBuffers } from "./io_transfer";
import type { NetSimStats } from "./netsim";
import { BvsAutoTransport, type TransportKind } from "./wt";

const IMAGE_MIME: Record<number, string> = {
  1: "image/png",
  2: "image/jpeg",
  3: "image/webp",
  5: "image/avif",
};

const EXT_TEX_MIME: Record<number, string> = {
  1: "image/jpeg",
  2: "image/webp",
  3: "image/png",
};

export type IoWorkerCommand =
  | {
      type: "init";
      wsUrl: string;
      wtUrl: string | null;
      wtCertHashBase64: string | null;
      netProfile: string;
      nativeImageDecode: boolean;
    }
  | { type: "send"; bytes: ArrayBuffer }
  | { type: "setNetProfile"; profileId: string }
  | { type: "setPaused"; paused: boolean }
  | { type: "setSessionMode"; mode: SessionJoinMode }
  | { type: "close" };

export type IoWorkerEvent =
  | { type: "open" }
  | { type: "close" }
  | { type: "fatalClose"; code: number; reason: string }
  | { type: "asleep" }
  | { type: "sessionConflict"; reason: string }
  | { type: "sessionTakenOver"; reason: string }
  | {
      type: "frame";
      frame: ArrayBuffer;
      msg: ServerMessage;
      wireBytes: number;
      decodeMs: number;
      bitmapTicket: number;
    }
  | { type: "bitmap"; ticket: number; ok: true; bitmap: ImageBitmap }
  | { type: "bitmap"; ticket: number; ok: false }
  | {
      type: "stats";
      kind: TransportKind;
      lastMileKbps: number;
      netStats: NetSimStats;
    };

export { collectTransferBuffers };

const workerSelf = globalThis as unknown as {
  postMessage(message: IoWorkerEvent, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (ev: MessageEvent<IoWorkerCommand>) => void): void;
  close?: () => void;
};

let transport: BvsAutoTransport | null = null;
let nativeImageDecode = false;
let nextBitmapTicket = 1;
let statsTimer: number | null = null;
let closed = false;

function post(event: IoWorkerEvent, transfer?: Transferable[]): void {
  if (closed) return;
  if (transfer && transfer.length > 0) {
    workerSelf.postMessage(event, transfer);
  } else {
    workerSelf.postMessage(event);
  }
}

function pushStats(): void {
  if (!transport || closed) return;
  post({
    type: "stats",
    kind: transport.kind(),
    lastMileKbps: transport.getLastMileKbps(),
    netStats: transport.getNetStats(),
  });
}

function startBitmapDecode(data: Uint8Array, mime: string): number {
  const ticket = nextBitmapTicket++;
  // Copy into a tight buffer view only when subarray doesn't span the whole backing buffer.
  const blobPart =
    data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
      ? (data as Uint8Array<ArrayBuffer>)
      : new Uint8Array(data);
  createImageBitmap(new Blob([blobPart], { type: mime })).then(
    (bitmap) => {
      if (closed) {
        bitmap.close();
        return;
      }
      post({ type: "bitmap", ticket, ok: true, bitmap }, [bitmap]);
    },
    () => {
      post({ type: "bitmap", ticket, ok: false });
    },
  );
  return ticket;
}

function handleIncomingFrame(frame: ArrayBuffer, wireBytes: number): void {
  const t0 = performance.now();
  let msg: ServerMessage;
  try {
    msg = decodeServerMessage(frame, { lazyDisplayLists: true });
  } catch (err) {
    console.error("IO worker failed to decode BVS frame:", err);
    return;
  }
  const decodeMs = performance.now() - t0;

  let bitmapTicket = 0;
  if (nativeImageDecode && typeof createImageBitmap === "function") {
    if (msg.kind === "DefineImage" && msg.encoding !== 4 && msg.data.byteLength > 0) {
      const mime = IMAGE_MIME[msg.encoding] ?? "image/png";
      bitmapTicket = startBitmapDecode(msg.data, mime);
      msg = { ...msg, data: new Uint8Array(0) };
    } else if (
      msg.kind === "UpdateExternalTexture" &&
      msg.codec >= 1 &&
      msg.codec <= 3 &&
      msg.data.byteLength > 0
    ) {
      const mime = EXT_TEX_MIME[msg.codec] ?? "image/jpeg";
      bitmapTicket = startBitmapDecode(msg.data, mime);
      msg = { ...msg, data: new Uint8Array(0) };
    }
  }

  const transfer = collectTransferBuffers(frame, msg);
  post({ type: "frame", frame, msg, wireBytes, decodeMs, bitmapTicket }, transfer);
}

if (typeof workerSelf.addEventListener === "function") {
  workerSelf.addEventListener("message", (ev: MessageEvent<IoWorkerCommand>) => {
    const cmd = ev.data;
    switch (cmd.type) {
      case "init": {
        nativeImageDecode = cmd.nativeImageDecode;
        transport?.close();
        transport = new BvsAutoTransport(
          cmd.wsUrl,
          cmd.wtUrl,
          cmd.wtCertHashBase64,
          cmd.netProfile,
          {
            onOpen: () => {
              pushStats();
              post({ type: "open" });
            },
            onClose: () => post({ type: "close" }),
            onFatalClose: (code, reason) => post({ type: "fatalClose", code, reason }),
            onAsleep: () => post({ type: "asleep" }),
            onSessionConflict: (reason) => post({ type: "sessionConflict", reason }),
            onSessionTakenOver: (reason) => post({ type: "sessionTakenOver", reason }),
            onTransportChange: () => pushStats(),
            onFrame: (frame, wireBytes) => handleIncomingFrame(frame, wireBytes),
          },
        );
        if (statsTimer !== null) clearInterval(statsTimer);
        statsTimer = globalThis.setInterval(pushStats, 500) as unknown as number;
        pushStats();
        break;
      }
      case "send":
        transport?.send(new Uint8Array(cmd.bytes));
        break;
      case "setNetProfile":
        transport?.setNetProfile(cmd.profileId);
        pushStats();
        break;
      case "setPaused":
        transport?.setPaused(cmd.paused);
        break;
      case "setSessionMode":
        transport?.setSessionMode(cmd.mode);
        break;
      case "close":
        closed = true;
        if (statsTimer !== null) {
          clearInterval(statsTimer);
          statsTimer = null;
        }
        transport?.close();
        transport = null;
        break;
    }
  });
}
