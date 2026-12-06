import { decodeServerMessage } from "../bvs/codec";
import type { ServerMessage } from "../bvs/types";
import { appendMediaSplitParam, deriveMediaStreamUrl } from "./media_url";
import { NetworkSimulator, type NetProfile, type NetSimStats } from "./netsim";

/** The viewer opened this Browsish instance inside one of its own tabs. */
export const WS_CLOSE_SELF_NESTED = 4009;
/** The extension popup or side panel a surface connection showed has closed. */
export const WS_CLOSE_SURFACE_CLOSED = 4010;
/** Close codes after which reconnecting cannot help. */
const FATAL_CLOSE_CODES = new Set([WS_CLOSE_SELF_NESTED, WS_CLOSE_SURFACE_CLOSED]);

const MAX_MEDIA_FRAME_BYTES = 16 * 1024 * 1024;

export interface TransportCallbacks {
  onOpen: () => void;
  onClose: () => void;
  onFatalClose?: (code: number, reason: string) => void;
  onMessage: (msg: ServerMessage, byteLength: number, decodeMs: number) => void;
}

export { deriveMediaStreamUrl };

export class BvsWebSocket {
  private ws: WebSocket | null = null;
  private url: string;
  private mediaUrl: string | null;
  private mediaSplitActive: boolean;
  private mediaAbort: AbortController | null = null;
  private mediaReconnectTimer: number | null = null;
  private cb: TransportCallbacks;
  private reconnectTimer: number | null = null;
  private closed = false;
  private netSim: NetworkSimulator;
  // EWMA throughput estimator over active media bursts (kbps; 0 = unmeasured / fast).
  private burstBytes = 0;
  private burstStartMs = 0;
  private lastChunkMs = 0;
  private estimatedKbps = 0;

  constructor(url: string, initialNetProfile: string, cb: TransportCallbacks) {
    this.url = url;
    this.mediaUrl = deriveMediaStreamUrl(url);
    this.mediaSplitActive = this.mediaUrl !== null && typeof fetch === "function";
    this.cb = cb;
    this.netSim = new NetworkSimulator(
      initialNetProfile,
      (buf, bytes) => {
        try {
          const t0 = performance.now();
          const msg = decodeServerMessage(buf);
          const decodeMs = performance.now() - t0;
          this.cb.onMessage(msg, bytes, decodeMs);
        } catch (err) {
          console.error("Failed to decode BVS frame:", err);
        }
      },
      (buf) => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(buf);
        }
      },
    );
    this.connect();
  }

  setNetProfile(profileId: string): NetProfile {
    return this.netSim.setProfile(profileId);
  }

  kind(): "WebSocket" {
    return "WebSocket";
  }

  getNetStats(): NetSimStats {
    return this.netSim.getStats();
  }

  getLastMileKbps(): number {
    // Respect browser Network Information API hint when explicitly constrained (e.g. mobile/LTE).
    const nav = (globalThis as unknown as { navigator?: { connection?: { downlink?: number } } })
      .navigator;
    const downlinkMbps = nav?.connection?.downlink;
    const navKbps =
      typeof downlinkMbps === "number" &&
      Number.isFinite(downlinkMbps) &&
      downlinkMbps > 0 &&
      downlinkMbps < 10
        ? Math.round(downlinkMbps * 1000)
        : 0;
    if (this.estimatedKbps > 0 && navKbps > 0) {
      return Math.min(this.estimatedKbps, navKbps);
    }
    return this.estimatedKbps || navKbps;
  }

  private recordMediaBytes(byteLength: number): void {
    const now = performance.now();
    if (this.burstStartMs === 0 || now - this.lastChunkMs > 600) {
      this.burstStartMs = now;
      this.burstBytes = byteLength;
      this.lastChunkMs = now;
      return;
    }
    this.burstBytes += byteLength;
    this.lastChunkMs = now;
    const elapsedMs = now - this.burstStartMs;
    if (elapsedMs >= 1000 && this.burstBytes >= 32 * 1024) {
      const sampleKbps = (this.burstBytes * 8) / elapsedMs;
      this.estimatedKbps =
        this.estimatedKbps === 0
          ? Math.round(sampleKbps)
          : Math.round(this.estimatedKbps * 0.7 + sampleKbps * 0.3);
      this.burstStartMs = now;
      this.burstBytes = 0;
    }
  }

  private stopMediaStream(): void {
    if (this.mediaReconnectTimer !== null) {
      clearTimeout(this.mediaReconnectTimer);
      this.mediaReconnectTimer = null;
    }
    if (this.mediaAbort) {
      this.mediaAbort.abort();
      this.mediaAbort = null;
    }
  }

  private startMediaStream(): void {
    if (this.closed || !this.mediaSplitActive || !this.mediaUrl) return;
    this.stopMediaStream();
    const ctrl = new AbortController();
    this.mediaAbort = ctrl;
    const url = this.mediaUrl;

    void (async () => {
      try {
        const res = await fetch(url, {
          method: "GET",
          cache: "no-store",
          credentials: "same-origin",
          signal: ctrl.signal,
        });
        if (res.status === 404 || res.status === 405) {
          // Older server without `/media-stream`: fall back to inline WS media cleanly.
          this.mediaSplitActive = false;
          this.stopMediaStream();
          this.ws?.close();
          return;
        }
        if (!res.ok || !res.body) {
          throw new Error(`media-stream HTTP ${res.status}`);
        }
        const reader = res.body.getReader();
        let stash: Uint8Array = new Uint8Array(0);
        try {
          while (!this.closed && !ctrl.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            this.recordMediaBytes(value.byteLength);

            if (stash.byteLength === 0) {
              stash = value;
            } else {
              const merged = new Uint8Array(stash.byteLength + value.byteLength);
              merged.set(stash, 0);
              merged.set(value, stash.byteLength);
              stash = merged;
            }

            let offset = 0;
            while (stash.byteLength - offset >= 4) {
              const view = new DataView(stash.buffer, stash.byteOffset + offset, 4);
              const frameLen = view.getUint32(0, true);
              if (frameLen > MAX_MEDIA_FRAME_BYTES) {
                throw new Error(`media-stream frame too large: ${frameLen}`);
              }
              if (stash.byteLength - offset < 4 + frameLen) break;
              if (frameLen > 0) {
                const frameSlice = stash.slice(offset + 4, offset + 4 + frameLen);
                this.netSim.enqueueRx(frameSlice.buffer);
              }
              offset += 4 + frameLen;
            }
            if (offset > 0) {
              stash = stash.slice(offset);
            }
          }
        } finally {
          reader.releaseLock();
        }
      } catch {
        // Reconnect below if still open.
      }
      if (
        !this.closed &&
        this.mediaSplitActive &&
        this.mediaAbort === ctrl &&
        this.ws?.readyState === WebSocket.OPEN
      ) {
        this.mediaReconnectTimer = globalThis.setTimeout(
          () => this.startMediaStream(),
          800,
        ) as unknown as number;
      }
    })();
  }

  private connect(): void {
    const wsUrl = this.mediaSplitActive ? appendMediaSplitParam(this.url) : this.url;
    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.addEventListener("open", () => {
      this.cb.onOpen();
      if (this.mediaSplitActive) {
        this.startMediaStream();
      }
    });

    ws.addEventListener("message", (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      this.netSim.enqueueRx(ev.data);
    });

    ws.addEventListener("close", (ev) => {
      this.stopMediaStream();
      if (this.closed) return;
      this.netSim.reset();
      if (FATAL_CLOSE_CODES.has(ev.code)) {
        this.closed = true;
        this.cb.onFatalClose?.(ev.code, ev.reason);
        return;
      }
      this.cb.onClose();
      this.reconnectTimer = globalThis.setTimeout(() => this.connect(), 1000) as unknown as number;
    });
  }

  send(bytes: Uint8Array): void {
    this.netSim.enqueueTx(bytes);
  }

  /** Closes for good: no `onClose` callback and no reconnect. */
  close(): void {
    this.closed = true;
    this.stopMediaStream();
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.netSim.reset();
    this.ws?.close();
  }
}
