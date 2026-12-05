import { decodeServerMessage } from "../bvs/codec";
import type { ServerMessage } from "../bvs/types";
import { NetworkSimulator, type NetProfile, type NetSimStats } from "./netsim";

export const WS_CLOSE_SELF_NESTED = 4009;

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
      if (ev.code === WS_CLOSE_SELF_NESTED) {
        this.closed = true;
        this.cb.onFatalClose?.(ev.code, ev.reason || "browsish:self-nested");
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
