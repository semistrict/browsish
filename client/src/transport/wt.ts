import { NetworkSimulator, type NetProfile, type NetSimStats } from "./netsim";
import { BvsWebSocket, type TransportCallbacks } from "./ws";
import {
  readSessionModeParam,
  withSessionModeParam,
  type SessionJoinMode,
} from "../session_conflict";

export interface WtInfo {
  enabled: boolean;
  port?: number;
  certHashBase64?: string | null;
}

export type TransportKind = "WebTransport" | "WebSocket";

export interface BvsTransport {
  setNetProfile(profileId: string): NetProfile;
  setSessionMode?(mode: SessionJoinMode): void;
  getNetStats(): NetSimStats;
  getLastMileKbps?(): number;
  send(bytes: Uint8Array<ArrayBuffer>): void;
  close(): void;
  kind(): TransportKind;
}

function base64ToUint8Array(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

interface WebTransportLike {
  ready: Promise<void>;
  closed: Promise<unknown>;
  incomingUnidirectionalStreams: ReadableStream<ReadableStream<Uint8Array>>;
  createBidirectionalStream(): Promise<{
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
  }>;
  close(): void;
}

declare global {
  interface Window {
    WebTransport?: new (
      url: string,
      options?: {
        serverCertificateHashes?: Array<{ algorithm: string; value: ArrayBuffer | Uint8Array }>;
      },
    ) => WebTransportLike;
  }
}

async function readLengthPrefixedFrames(
  readable: ReadableStream<Uint8Array>,
  onFrame: (buf: ArrayBuffer) => void,
): Promise<void> {
  const reader = readable.getReader();
  let stash: Uint8Array = new Uint8Array(0);
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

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
        if (stash.byteLength - offset < 4 + frameLen) break;
        const frameSlice = stash.slice(offset + 4, offset + 4 + frameLen);
        onFrame(frameSlice.buffer);
        offset += 4 + frameLen;
      }
      if (offset > 0) {
        stash = stash.slice(offset);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export class BvsWebTransport implements BvsTransport {
  private wt: WebTransportLike | null = null;
  private biWriter: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private closed = false;
  private netSim: NetworkSimulator;
  private url: string;
  private certHashBase64: string | null;
  private cb: TransportCallbacks;
  private onFallback: () => void;

  constructor(
    url: string,
    certHashBase64: string | null,
    initialNetProfile: string,
    cb: TransportCallbacks,
    onFallback: () => void,
  ) {
    this.url = url;
    this.certHashBase64 = certHashBase64;
    this.cb = cb;
    this.onFallback = onFallback;
    this.netSim = new NetworkSimulator(
      initialNetProfile,
      (buf, bytes) => this.cb.onFrame(buf, bytes),
      (buf) => {
        if (!this.biWriter) return;
        const packet = new Uint8Array(4 + buf.byteLength);
        new DataView(packet.buffer).setUint32(0, buf.byteLength, true);
        packet.set(buf, 4);
        const writer = this.biWriter;
        this.writeChain = this.writeChain
          .then(() => writer.write(packet))
          .catch(() => {});
      },
    );
    void this.connect();
  }

  kind(): TransportKind {
    return "WebTransport";
  }

  setNetProfile(profileId: string): NetProfile {
    return this.netSim.setProfile(profileId);
  }

  getNetStats(): NetSimStats {
    return this.netSim.getStats();
  }

  private async connect(): Promise<void> {
    const WtCtor = (globalThis as unknown as { WebTransport?: Window["WebTransport"] })
      .WebTransport;
    if (!WtCtor) {
      this.onFallback();
      return;
    }
    try {
      const opts = this.certHashBase64
        ? {
            serverCertificateHashes: [
              { algorithm: "sha-256", value: base64ToUint8Array(this.certHashBase64) },
            ],
          }
        : undefined;
      const wt = new WtCtor(this.url, opts);
      this.wt = wt;
      await wt.ready;
      if (this.closed) {
        wt.close();
        return;
      }

      const bi = await wt.createBidirectionalStream();
      if (this.closed) {
        wt.close();
        return;
      }
      this.biWriter = bi.writable.getWriter();
      this.cb.onOpen();

      // Pump ordered bidirectional control/vector frames
      void readLengthPrefixedFrames(bi.readable, (buf) => {
        this.netSim.enqueueRx(buf);
      }).catch(() => {});

      // Pump independent zero-HoL-blocking unidirectional media/texture streams
      void (async () => {
        const uniReader = wt.incomingUnidirectionalStreams.getReader();
        try {
          while (!this.closed) {
            const { value, done } = await uniReader.read();
            if (done) break;
            if (value) {
              void readLengthPrefixedFrames(value, (buf) => {
                this.netSim.enqueueRx(buf);
              }).catch(() => {});
            }
          }
        } catch {
          // stream closed
        } finally {
          uniReader.releaseLock();
        }
      })();

      await wt.closed;
      if (!this.closed) {
        this.biWriter = null;
        this.netSim.reset();
        this.cb.onClose();
        globalThis.setTimeout(() => {
          if (!this.closed) void this.connect();
        }, 1000);
      }
    } catch (err) {
      console.warn("WebTransport error:", err);
      if (!this.closed) {
        this.biWriter = null;
        this.wt = null;
        this.onFallback();
      }
    }
  }

  send(bytes: Uint8Array<ArrayBuffer>): void {
    this.netSim.enqueueTx(bytes);
  }

  close(): void {
    this.closed = true;
    this.netSim.reset();
    try {
      this.biWriter?.close().catch(() => {});
      this.wt?.close();
    } catch {
      // ignore
    }
  }
}

export type AutoTransportCallbacks = TransportCallbacks & {
  onTransportChange?: (kind: TransportKind) => void;
};

export class BvsAutoTransport implements BvsTransport {
  private active: BvsTransport;
  private currentProfile: string;
  private sessionMode: SessionJoinMode | null;
  private paused = false;
  private fatalClosed = false;

  constructor(
    private readonly wsUrl: string,
    private readonly wtUrl: string | null,
    private readonly wtCertHashBase64: string | null,
    initialNetProfile: string,
    private readonly cb: AutoTransportCallbacks,
  ) {
    this.currentProfile = initialNetProfile;
    this.sessionMode = readSessionModeParam(wsUrl);
    this.active = this.open();
  }

  private effectiveWsUrl(): string {
    return this.sessionMode ? withSessionModeParam(this.wsUrl, this.sessionMode) : this.wsUrl;
  }

  private wrappedCallbacks(): AutoTransportCallbacks {
    return {
      ...this.cb,
      onFatalClose: (code, reason) => {
        this.fatalClosed = true;
        this.cb.onFatalClose?.(code, reason);
      },
      // The connection closed itself: it is paused until `setPaused(false)` opens a new one.
      onAsleep: () => {
        this.paused = true;
        this.cb.onAsleep?.();
      },
      onSessionConflict: (reason) => {
        this.paused = true;
        this.cb.onSessionConflict?.(reason);
      },
      onSessionTakenOver: (reason) => {
        this.paused = true;
        this.cb.onSessionTakenOver?.(reason);
      },
    };
  }

  private open(): BvsTransport {
    const wrapped = this.wrappedCallbacks();
    const wsUrl = this.effectiveWsUrl();
    const WtCtor = (globalThis as unknown as { WebTransport?: Window["WebTransport"] })
      .WebTransport;
    if (this.wtUrl && WtCtor) {
      const wt = new BvsWebTransport(
        this.wtUrl,
        this.wtCertHashBase64,
        this.currentProfile,
        wrapped,
        () => {
          console.info("WebTransport unavailable; falling back to WebSocket");
          this.active = new BvsWebSocket(wsUrl, this.currentProfile, wrapped);
          this.cb.onTransportChange?.("WebSocket");
        },
      );
      this.cb.onTransportChange?.("WebTransport");
      return wt;
    }
    const ws = new BvsWebSocket(wsUrl, this.currentProfile, wrapped);
    this.cb.onTransportChange?.("WebSocket");
    return ws;
  }

  setSessionMode(mode: SessionJoinMode): void {
    this.sessionMode = mode;
    this.active.setSessionMode?.(mode);
  }

  /**
   * Pausing drops the connection (reported through `onClose`) and stops
   * reconnecting; resuming opens a fresh one (reported through `onOpen`).
   */
  setPaused(paused: boolean): void {
    if (this.fatalClosed || paused === this.paused) return;
    this.paused = paused;
    if (paused) {
      this.active.close();
      this.cb.onClose();
    } else {
      this.active = this.open();
    }
  }

  kind(): TransportKind {
    return this.active.kind();
  }

  setNetProfile(profileId: string): NetProfile {
    this.currentProfile = profileId;
    return this.active.setNetProfile(profileId);
  }

  getNetStats(): NetSimStats {
    return this.active.getNetStats();
  }

  getLastMileKbps(): number {
    return this.active.getLastMileKbps?.() ?? 0;
  }

  send(bytes: Uint8Array<ArrayBuffer>): void {
    this.active.send(bytes);
  }

  close(): void {
    this.active.close();
  }
}
