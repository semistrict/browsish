import { decodeServerMessage } from "../bvs/codec";
import type { ServerMessage } from "../bvs/types";
import { NetworkSimulator, type NetProfile, type NetSimStats } from "./netsim";

/** The viewer opened this Browsish instance inside one of its own tabs. */
export const WS_CLOSE_SELF_NESTED = 4009;
/** The extension popup or side panel a surface connection showed has closed. */
export const WS_CLOSE_SURFACE_CLOSED = 4010;
/** Close codes after which reconnecting cannot help. */
const FATAL_CLOSE_CODES = new Set([WS_CLOSE_SELF_NESTED, WS_CLOSE_SURFACE_CLOSED]);

export interface TransportCallbacks {
  onOpen: () => void;
  onClose: () => void;
  onFatalClose?: (code: number, reason: string) => void;
  onMessage: (msg: ServerMessage, byteLength: number, decodeMs: number) => void;
}

export class BvsWebSocket {
  private ws: WebSocket | null = null;
  private url: string;
  private cb: TransportCallbacks;
  private reconnectTimer: number | null = null;
  private closed = false;
  private netSim: NetworkSimulator;

  constructor(url: string, initialNetProfile: string, cb: TransportCallbacks) {
    this.url = url;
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

  private connect(): void {
    const ws = new WebSocket(this.url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.addEventListener("open", () => {
      this.cb.onOpen();
    });

    ws.addEventListener("message", (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      this.netSim.enqueueRx(ev.data);
    });

    ws.addEventListener("close", (ev) => {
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
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.netSim.reset();
    this.ws?.close();
  }
}
