// Main-thread proxy for the dedicated IO + Decode Worker (`io_worker.ts`).
// Exposes the exact same `SessionLink` surface as `BvsAutoTransport`, delivering
// already-decompressed, already-decoded BVS messages and off-thread decoded ImageBitmaps.

import type { ServerMessage } from "../bvs/types";
import type { SessionJoinMode } from "../session_conflict";
import type { IoWorkerCommand, IoWorkerEvent } from "./io_worker";
import { NET_PROFILES, type NetSimStats } from "./netsim";
import type { TransportCallbacks } from "./ws";
import type { TransportKind } from "./wt";

export interface IoWorkerCallbacks extends Omit<TransportCallbacks, "onFrame"> {
  onDecodedFrame: (
    frame: ArrayBuffer,
    msg: ServerMessage,
    wireBytes: number,
    decodeMs: number,
    bitmapPromise?: Promise<ImageBitmap>,
  ) => void;
}

interface DeferredBitmap {
  resolve: (bitmap: ImageBitmap) => void;
  reject: (err: Error) => void;
}

export class IoWorkerTransport {
  private readonly worker: Worker;
  private closed = false;
  private currentKind: TransportKind = "WebSocket";
  private lastMileKbps = 0;
  private netStats: NetSimStats = {
    profile: NET_PROFILES[0],
    rxQueuedBytes: 0,
    rxQueuedFrames: 0,
    rxQueueDrainMs: 0,
    txQueuedBytes: 0,
  };
  private readonly pendingBitmaps = new Map<number, DeferredBitmap>();
  private readonly earlyBitmaps = new Map<number, ImageBitmap | null>();

  constructor(
    wsUrl: string,
    wtUrl: string | null,
    wtCertHashBase64: string | null,
    initialNetProfile: string,
    nativeImageDecode: boolean,
    private readonly cb: IoWorkerCallbacks,
  ) {
    this.worker = new Worker(new URL("./io_worker.ts", import.meta.url), {
      type: "module",
    });
    this.worker.addEventListener("message", (ev: MessageEvent<IoWorkerEvent>) => {
      if (this.closed) return;
      const msg = ev.data;
      switch (msg.type) {
        case "open":
          this.cb.onOpen();
          break;
        case "close":
          this.cb.onClose();
          break;
        case "fatalClose":
          this.cb.onFatalClose?.(msg.code, msg.reason);
          break;
        case "asleep":
          this.cb.onAsleep?.();
          break;
        case "sessionConflict":
          this.cb.onSessionConflict?.(msg.reason);
          break;
        case "sessionTakenOver":
          this.cb.onSessionTakenOver?.(msg.reason);
          break;
        case "stats":
          this.currentKind = msg.kind;
          this.lastMileKbps = msg.lastMileKbps;
          this.netStats = msg.netStats;
          break;
        case "bitmap": {
          const waiter = this.pendingBitmaps.get(msg.ticket);
          if (waiter) {
            this.pendingBitmaps.delete(msg.ticket);
            if (msg.ok) waiter.resolve(msg.bitmap);
            else waiter.reject(new Error("Off-thread image decode failed"));
          } else {
            this.earlyBitmaps.set(msg.ticket, msg.ok ? msg.bitmap : null);
          }
          break;
        }
        case "frame": {
          const bitmapPromise =
            msg.bitmapTicket > 0 ? this.claimBitmapPromise(msg.bitmapTicket) : undefined;
          this.cb.onDecodedFrame(msg.frame, msg.msg, msg.wireBytes, msg.decodeMs, bitmapPromise);
          break;
        }
      }
    });
    this.worker.addEventListener("error", (err) => {
      console.error("IO worker error:", err);
      this.rejectAllPending();
    });

    const initCmd: IoWorkerCommand = {
      type: "init",
      wsUrl,
      wtUrl,
      wtCertHashBase64,
      netProfile: initialNetProfile,
      nativeImageDecode,
    };
    this.worker.postMessage(initCmd);
  }

  private claimBitmapPromise(ticket: number): Promise<ImageBitmap> {
    if (this.earlyBitmaps.has(ticket)) {
      const early = this.earlyBitmaps.get(ticket);
      this.earlyBitmaps.delete(ticket);
      if (early) return Promise.resolve(early);
      return Promise.reject(new Error("Off-thread image decode failed"));
    }
    return new Promise<ImageBitmap>((resolve, reject) => {
      this.pendingBitmaps.set(ticket, { resolve, reject });
    });
  }

  private rejectAllPending(): void {
    for (const waiter of this.pendingBitmaps.values()) {
      waiter.reject(new Error("IO worker closed"));
    }
    this.pendingBitmaps.clear();
    for (const bmp of this.earlyBitmaps.values()) {
      bmp?.close();
    }
    this.earlyBitmaps.clear();
  }

  send(bytes: Uint8Array): void {
    if (this.closed) return;
    // Transfer tight ArrayBuffer without detaching caller views if sliced.
    const buf =
      bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer
        ? bytes.buffer
        : bytes.slice().buffer;
    const cmd: IoWorkerCommand = { type: "send", bytes: buf };
    this.worker.postMessage(cmd, [buf]);
  }

  kind(): TransportKind {
    return this.currentKind;
  }

  getLastMileKbps(): number {
    return this.lastMileKbps;
  }

  getNetStats(): NetSimStats {
    return this.netStats;
  }

  setNetProfile(profileId: string): void {
    if (this.closed) return;
    const cmd: IoWorkerCommand = { type: "setNetProfile", profileId };
    this.worker.postMessage(cmd);
  }

  setPaused(paused: boolean): void {
    if (this.closed) return;
    const cmd: IoWorkerCommand = { type: "setPaused", paused };
    this.worker.postMessage(cmd);
  }

  setSessionMode(mode: SessionJoinMode): void {
    if (this.closed) return;
    const cmd: IoWorkerCommand = { type: "setSessionMode", mode };
    this.worker.postMessage(cmd);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectAllPending();
    try {
      const cmd: IoWorkerCommand = { type: "close" };
      this.worker.postMessage(cmd);
    } catch {
      // ignore
    }
    this.worker.terminate();
  }
}
