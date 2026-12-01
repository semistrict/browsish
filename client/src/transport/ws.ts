import { decodeServerMessage } from "../bvs/codec";
import type { ServerMessage } from "../bvs/types";

export interface TransportCallbacks {
  onOpen: () => void;
  onClose: () => void;
  onMessage: (msg: ServerMessage, byteLength: number) => void;
}

export class BvsWebSocket {
  private ws: WebSocket | null = null;
  private url: string;
  private cb: TransportCallbacks;
  private reconnectTimer: number | null = null;

  constructor(url: string, cb: TransportCallbacks) {
    this.url = url;
    this.cb = cb;
    this.connect();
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
      try {
        const msg = decodeServerMessage(ev.data);
        this.cb.onMessage(msg, ev.data.byteLength);
      } catch (err) {
        console.error("Failed to decode BVS frame:", err);
      }
    });

    ws.addEventListener("close", () => {
      this.cb.onClose();
      this.reconnectTimer = window.setTimeout(() => this.connect(), 1000);
    });
  }

  send(bytes: Uint8Array): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(bytes);
    }
  }

  close(): void {
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.ws?.close();
  }
}
