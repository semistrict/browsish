import { NoStreamError, readFrameStream } from "./frame_stream";
import { siblingStreamUrl, viewerSocketUrl } from "./media_url";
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

/** A stream something on the way holds back is as good as none. */
const IMAGE_STREAM_FLOWS_WITHIN_MS = 15_000;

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
  /** One BVS frame from the server, as received. */
  onFrame: (frame: ArrayBuffer) => void;
}

/** 128 random bits in hex. (`crypto.randomUUID` needs a secure context.) */
function randomKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export class BvsWebSocket {
  private ws: WebSocket | null = null;
  private url: string;
  private mediaUrl: string | null;
  private mediaSplitActive: boolean;
  private mediaAbort: AbortController | null = null;
  private mediaReconnectTimer: number | null = null;
  private imagesApart = true;
  private imageAbort: AbortController | null = null;
  private cb: TransportCallbacks;
  private reconnectTimer: number | null = null;
  private closed = false;
  private netSim: NetworkSimulator;

  constructor(url: string, initialNetProfile: string, cb: TransportCallbacks) {
    this.url = url;
    this.mediaUrl = siblingStreamUrl(url, "media-stream");
    this.mediaSplitActive = this.mediaUrl !== null && typeof fetch === "function";
    this.cb = cb;
    this.netSim = new NetworkSimulator(
      initialNetProfile,
      (buf) => this.cb.onFrame(buf),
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
    const retry = () => {
      if (!this.mediaSplitActive || this.mediaAbort !== ctrl || !this.isOpen()) return;
      this.mediaReconnectTimer = globalThis.setTimeout(
        () => this.startMediaStream(),
        800,
      ) as unknown as number;
    };
    readFrameStream(this.mediaUrl, ctrl.signal, (frame) => {
      if (frame.byteLength > 0) this.netSim.enqueueRx(frame);
    }).then(retry, (err: unknown) => {
      if (err instanceof NoStreamError && (err.status === 404 || err.status === 405)) {
        // Older server without `/media-stream`: fall back to inline WS media cleanly.
        this.mediaSplitActive = false;
        this.stopMediaStream();
        this.ws?.close();
        return;
      }
      retry();
    });
  }

  /**
   * Opens the stream that carries this connection's images. What it loses when it breaks only a
   * new connection brings back; if it never flowed, that one has its images on the WebSocket.
   */
  private startImageStream(url: string): void {
    const ctrl = new AbortController();
    this.imageAbort = ctrl;
    let flows = false;
    const overdue = globalThis.setTimeout(() => ctrl.abort(), IMAGE_STREAM_FLOWS_WITHIN_MS);
    readFrameStream(url, ctrl.signal, (frame) => {
      flows = true;
      clearTimeout(overdue);
      if (frame.byteLength > 0) this.netSim.enqueueRx(frame);
    })
      .catch((err: unknown) => {
        if (this.imageAbort !== ctrl || !this.isOpen()) return;
        // A server that knows no such stream sends the images on the WebSocket.
        if (err instanceof NoStreamError && err.status === 404) return;
        if (!flows) this.imagesApart = false;
        this.reconnect();
      })
      .finally(() => clearTimeout(overdue));
  }

  private stopImageStream(): void {
    const ctrl = this.imageAbort;
    this.imageAbort = null;
    ctrl?.abort();
  }

  private isOpen(): boolean {
    return !this.closed && this.ws?.readyState === WebSocket.OPEN;
  }

  private connect(): void {
    // Names this connection's image stream; only a page has one, not a popup.
    const imagesKey = this.imagesApart ? randomKey() : null;
    let imagesUrl = imagesKey && siblingStreamUrl(this.url, "image-stream", { key: imagesKey });
    const ws = new WebSocket(
      viewerSocketUrl(this.url, {
        mediaSplit: this.mediaSplitActive,
        imagesKey: imagesUrl && imagesKey,
      }),
    );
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
      if (imagesUrl && !this.closed) {
        // Now, not on "open": the server has said something, so it knows the key.
        this.startImageStream(imagesUrl);
        imagesUrl = null;
      }
      this.netSim.enqueueRx(ev.data);
    });

    ws.addEventListener("close", (ev) => {
      this.stopMediaStream();
      this.stopImageStream();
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

  send(bytes: Uint8Array<ArrayBuffer>): void {
    this.netSim.enqueueTx(bytes);
  }

  /** Drops the connection, and with it what is still to be delivered, for a new one. */
  reconnect(): void {
    this.netSim.reset();
    this.ws?.close();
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
