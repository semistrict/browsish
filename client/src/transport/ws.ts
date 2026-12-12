import { appendMediaSplitParam, deriveMediaStreamUrl } from "./media_url";
import { NetworkSimulator, type NetProfile, type NetSimStats } from "./netsim";
import { withSessionModeParam, type SessionJoinMode } from "../session_conflict";

/** The viewer opened this Browsish instance inside one of its own tabs. */
export const WS_CLOSE_SELF_NESTED = 4009;
/** The extension popup or side panel a surface connection showed has closed. */
export const WS_CLOSE_SURFACE_CLOSED = 4010;
/**
 * The browser was put to sleep for lack of use (deploy/cloudflare/src/idle_policy.ts):
 * reconnecting would wake it, so stay closed until the viewer is woken on purpose.
 */
export const WS_CLOSE_ASLEEP = 4011;
/** The tab a tab link showed has closed (crates/browsish-server/src/tab_link.rs). */
export const WS_CLOSE_TAB_CLOSED = 4012;
/**
 * Another device already holds an active session for this user; stay closed until
 * the user chooses to take over (default) or join as a sharing session.
 */
export const WS_CLOSE_SESSION_CONFLICT = 4013;
/**
 * Another device took over this user's session; stay closed until the user chooses
 * to take it back or join as a sharing session.
 */
export const WS_CLOSE_SESSION_TAKEN_OVER = 4014;
/** Close codes after which reconnecting cannot help. */
const FATAL_CLOSE_CODES = new Set([
  WS_CLOSE_SELF_NESTED,
  WS_CLOSE_SURFACE_CLOSED,
  WS_CLOSE_TAB_CLOSED,
]);

const MAX_MEDIA_FRAME_BYTES = 16 * 1024 * 1024;

export interface TransportCallbacks {
  onOpen: () => void;
  onClose: () => void;
  onFatalClose?: (code: number, reason: string) => void;
  /** The server put the browser to sleep (`WS_CLOSE_ASLEEP`); the transport stays closed. */
  onAsleep?: () => void;
  /** Another device already holds an active session (`WS_CLOSE_SESSION_CONFLICT`); stays closed. */
  onSessionConflict?: (reason: string) => void;
  /** Another device took over this session (`WS_CLOSE_SESSION_TAKEN_OVER`); stays closed. */
  onSessionTakenOver?: (reason: string) => void;
  /** One BVS frame from the server, as received (see `RemoteSession` for decoding). */
  onFrame: (frame: ArrayBuffer, wireBytes: number) => void;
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

  constructor(url: string, initialNetProfile: string, cb: TransportCallbacks) {
    this.url = url;
    this.mediaUrl = deriveMediaStreamUrl(url);
    this.mediaSplitActive = this.mediaUrl !== null && typeof fetch === "function";
    this.cb = cb;
    this.netSim = new NetworkSimulator(
      initialNetProfile,
      (buf, bytes) => this.cb.onFrame(buf, bytes),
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

  setSessionMode(mode: SessionJoinMode): void {
    this.url = withSessionModeParam(this.url, mode);
  }

  kind(): "WebSocket" {
    return "WebSocket";
  }

  getNetStats(): NetSimStats {
    return this.netSim.getStats();
  }

  getLastMileKbps(): number {
    // Only report a bandwidth cap when the browser's Network Information API
    // explicitly indicates a constrained link (e.g. cellular/slow Wi-Fi < 5 Mbps).
    // Never infer link capacity from passive media-stream byte rate, which only
    // reflects the video's own encoded bitrate and creates a throttle death spiral.
    const nav = (globalThis as unknown as { navigator?: { connection?: { downlink?: number } } })
      .navigator;
    const downlinkMbps = nav?.connection?.downlink;
    if (
      typeof downlinkMbps === "number" &&
      Number.isFinite(downlinkMbps) &&
      downlinkMbps > 0 &&
      downlinkMbps < 5
    ) {
      return Math.max(1500, Math.round(downlinkMbps * 1000));
    }
    return 0;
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
        if (res.status === 204) {
          // Server delivers media inline on the existing WebSocket; disable split media without reconnecting.
          this.mediaSplitActive = false;
          this.stopMediaStream();
          return;
        }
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
    });

    ws.addEventListener("message", (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      if (this.mediaSplitActive && !this.mediaAbort && !this.closed) {
        this.startMediaStream();
      }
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
      if (ev.code === WS_CLOSE_ASLEEP) {
        this.closed = true;
        this.cb.onAsleep?.();
        return;
      }
      if (ev.code === WS_CLOSE_SESSION_CONFLICT) {
        this.closed = true;
        this.cb.onSessionConflict?.(ev.reason);
        return;
      }
      if (ev.code === WS_CLOSE_SESSION_TAKEN_OVER) {
        this.closed = true;
        this.cb.onSessionTakenOver?.(ev.reason);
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
