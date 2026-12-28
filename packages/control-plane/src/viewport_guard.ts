// Edge viewport tracking and self-nesting shrink-cascade guard for BrowsishContainer.
//
// 1. Tracks every active read-write client's latest viewport so when a smaller viewer
//    disconnects, the remaining viewer's full viewport is immediately restored (even on
//    pre-fix containers that don't track per-client viewports themselves).
// 2. Detects the signature of a pre-fix self-nested instance (opening the same RW link
//    inside itself): while another RW client is connected, the inner client sends 3+
//    rapid, constant-step (~50-140px) height shrinks at the same width as it cascades
//    down toward MIN_VIEWPORT_H=120. Rejecting that socket with close code 4009 stops
//    the runaway loop and immediately restores the outer client's viewport.

export const WS_CLOSE_SELF_NESTED = 4009;
export const WS_CLOSE_SELF_NESTED_REASON = "browsish:self-nested";

const BVS_HEADER_LEN = 10;
const BVS_MAGIC_LO = 0x56;
const BVS_MAGIC_HI = 0x42;
const BVS_MSG_CLIENT_HELLO = 0x80;
const BVS_MSG_VIEWPORT_RESIZE = 0x81;
const BVS_MSG_MEDIA_FEEDBACK = 0x8f;

/** Spectators can attach and report their link speed, but cannot control the browser. */
export function readOnlyFilter() {
  let attached = false;
  const filter = (frame: Uint8Array): Uint8Array | null => {
    if (frame.byteLength < BVS_HEADER_LEN || frame[0] !== BVS_MAGIC_LO || frame[1] !== BVS_MAGIC_HI) return null;
    if (!attached) {
      if (frame[3] !== BVS_MSG_CLIENT_HELLO) return null;
      attached = true;
      return frame;
    }
    // Only uncompressed MediaFeedback with a rate, codec mask and no keyframe request.
    if (frame[3] !== BVS_MSG_MEDIA_FEEDBACK || frame[4] !== 0 || frame.byteLength !== BVS_HEADER_LEN + 13) {
      return null;
    }
    if (frame.subarray(BVS_HEADER_LEN + 5).some((byte) => byte !== 0)) return null;
    const report = frame.slice();
    report[BVS_HEADER_LEN + 4] = 0;
    return report;
  };
  return Object.assign(filter, { text: false });
}

export interface ViewportMetrics {
  w: number;
  h: number;
  dpr: number;
}

/** Parses viewport_w, viewport_h, dpr from an uncompressed BVS ClientHello or ViewportResize frame. */
export function parseViewportFrame(frame: Uint8Array): ViewportMetrics | null {
  if (frame.byteLength < BVS_HEADER_LEN + 12) return null;
  if (frame[0] !== BVS_MAGIC_LO || frame[1] !== BVS_MAGIC_HI) return null;
  const msgType = frame[3];
  if (msgType !== BVS_MSG_CLIENT_HELLO && msgType !== BVS_MSG_VIEWPORT_RESIZE) return null;
  // Compressed frames (flags & 1) are never emitted for tiny control messages.
  if ((frame[4] & 1) !== 0) return null;
  const dv = new DataView(frame.buffer, frame.byteOffset + BVS_HEADER_LEN, 12);
  const w = dv.getFloat32(0, true);
  const h = dv.getFloat32(4, true);
  const dpr = dv.getFloat32(8, true);
  if (!Number.isFinite(w) || !Number.isFinite(h) || !Number.isFinite(dpr) || w <= 0 || h <= 0) {
    return null;
  }
  return { w, h, dpr: dpr > 0 ? dpr : 1 };
}

/** Encodes a BVS ViewportResize (0x81) frame to restore a remaining RW client's viewport. */
export function encodeViewportResizeFrame(vp: ViewportMetrics): Uint8Array {
  const out = new Uint8Array(BVS_HEADER_LEN + 12);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, 0x4256, true); // "VB" LE -> 0x56, 0x42
  out[2] = 1; // version
  out[3] = BVS_MSG_VIEWPORT_RESIZE;
  dv.setUint16(4, 0, true); // flags
  dv.setUint32(6, 12, true); // payload_len
  dv.setFloat32(10, vp.w, true);
  dv.setFloat32(14, vp.h, true);
  dv.setFloat32(18, vp.dpr, true);
  return out;
}

interface ShrinkSample {
  w: number;
  h: number;
  atMs: number;
}

interface TrackedClient<T> {
  vp: ViewportMetrics | null;
  handle: T;
  history: ShrinkSample[];
}

export interface ViewportUpdateOutcome<T> {
  selfNestedLoop: boolean;
  restoreTarget: { vp: ViewportMetrics; handle: T } | null;
}

export const MAX_MULTIPLAYER_SEATS = 4;

/**
 * Tracks active RW clients for one Browsish instance (up to 4 multiplayer seats).
 * Computes the shared envelope viewport (`max(w) x max(h)`, `max(dpr)`) across seated
 * clients and detects self-nested shrink-cascade loops.
 */
export class RwViewportTracker<T> {
  private nextId = 1;
  private clients = new Map<number, TrackedClient<T>>();

  register(handle: T): number {
    const id = this.nextId++;
    this.clients.set(id, { vp: null, handle, history: [] });
    return id;
  }

  /**
   * Computes the shared envelope viewport large enough for all seated RW clients (up to
   * `MAX_MULTIPLAYER_SEATS`), or null if no seated client has reported a viewport yet.
   */
  envelopeViewport(): ViewportMetrics | null {
    let w = 0;
    let h = 0;
    let dpr = 0;
    let count = 0;
    for (const entry of this.clients.values()) {
      if (count >= MAX_MULTIPLAYER_SEATS) break;
      count += 1;
      if (!entry.vp) continue;
      w = Math.max(w, entry.vp.w);
      h = Math.max(h, entry.vp.h);
      dpr = Math.max(dpr, entry.vp.dpr);
    }
    return w > 0 && h > 0 ? { w, h, dpr: dpr > 0 ? dpr : 1 } : null;
  }

  /**
   * Records a viewport update from `clientId`.
   * Returns `selfNestedLoop: true` (and the remaining client to restore) if this client
   * exhibits the constant-step height-shrink cascade of a self-nested Browsish tab.
   */
  recordViewport(
    clientId: number,
    vp: ViewportMetrics,
    nowMs = Date.now(),
  ): ViewportUpdateOutcome<T> {
    const entry = this.clients.get(clientId);
    if (!entry) return { selfNestedLoop: false, restoreTarget: null };

    const rwWithViewportCount = this.countOtherClientsWithViewport(clientId);
    if (rwWithViewportCount > 0) {
      entry.history.push({ w: Math.round(vp.w), h: Math.round(vp.h), atMs: nowMs });
      // Keep only recent samples within a 3-second window.
      while (entry.history.length > 0 && nowMs - entry.history[0].atMs > 3000) {
        entry.history.shift();
      }
      if (isConstantStepShrinkCascade(entry.history)) {
        const restoreTarget = this.unregister(clientId);
        return { selfNestedLoop: true, restoreTarget };
      }
    } else {
      entry.history.length = 0;
    }

    entry.vp = vp;
    return { selfNestedLoop: false, restoreTarget: null };
  }

  /**
   * Unregisters `clientId`. When exactly one RW client with a known viewport remains,
   * returns it so pre-fix containers restore its full viewport without polluting multi-peer
   * per-client state on multiplayer-aware containers.
   */
  unregister(clientId: number): { vp: ViewportMetrics; handle: T } | null {
    const removed = this.clients.get(clientId);
    if (!removed) return null;
    this.clients.delete(clientId);
    if (!removed.vp) return null;
    const remainingWithVp: Array<{ vp: ViewportMetrics; handle: T }> = [];
    for (const entry of this.clients.values()) {
      if (entry.vp) {
        remainingWithVp.push({ vp: entry.vp, handle: entry.handle });
      }
    }
    return remainingWithVp.length === 1 ? remainingWithVp[0] : null;
  }

  private countOtherClientsWithViewport(excludeId: number): number {
    let count = 0;
    for (const [id, entry] of this.clients.entries()) {
      if (id !== excludeId && entry.vp !== null) count += 1;
    }
    return count;
  }
}

/**
 * Checks whether the last 4 viewport samples form 3 consecutive height drops of an
 * almost-identical chrome-height step (50-140px) at the same width within 3 seconds.
 */
function isConstantStepShrinkCascade(history: ShrinkSample[]): boolean {
  if (history.length < 4) return false;
  const s = history.slice(-4);
  if (s[3].atMs - s[0].atMs > 3000) return false;
  if (s[0].w !== s[1].w || s[1].w !== s[2].w || s[2].w !== s[3].w) return false;
  const d1 = s[0].h - s[1].h;
  const d2 = s[1].h - s[2].h;
  const d3 = s[2].h - s[3].h;
  if (d1 < 50 || d1 > 140 || d2 < 50 || d2 > 140 || d3 < 50 || d3 > 140) return false;
  return Math.abs(d1 - d2) <= 4 && Math.abs(d2 - d3) <= 4;
}

export const RESIZE_SUGGESTION_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes

export interface StoredViewportState {
  w: number;
  h: number;
  dpr: number;
  lastSizeChangeAt: number;
}

/**
 * Returns true when two viewports differ enough to represent a different device class
 * (e.g. phone vs desktop, portrait vs landscape, or a major width/height jump) rather
 * than minor chrome/scrollbar/safe-area jitter.
 */
export function isSignificantlyDifferentViewport(
  a: Pick<ViewportMetrics, "w" | "h">,
  b: Pick<ViewportMetrics, "w" | "h">,
): boolean {
  const aw = Math.max(1, Math.round(a.w));
  const ah = Math.max(1, Math.round(a.h));
  const bw = Math.max(1, Math.round(b.w));
  const bh = Math.max(1, Math.round(b.h));

  const dw = Math.abs(aw - bw);
  const dh = Math.abs(ah - bh);
  const aLandscape = aw >= ah;
  const bLandscape = bw >= bh;
  if (aLandscape !== bLandscape && (dw >= 150 || dh >= 150)) {
    return true;
  }

  const wRatio = Math.max(aw, bw) / Math.min(aw, bw);
  const hRatio = Math.max(ah, bh) / Math.min(ah, bh);
  if (wRatio >= 1.35 && dw >= 180) return true;
  if (hRatio >= 1.35 && dh >= 180) return true;
  return false;
}

/**
 * Decides whether to show a gentle bottom resize suggestion when a user visits on a
 * device whose viewport is very different from the browser's current viewport.
 * Enforces a cooldown (default 10 minutes) since the last significant size change so
 * bouncing back and forth between phone and desktop doesn't nag.
 */
export function shouldSuggestDeviceResize(params: {
  currentBrowserVp: StoredViewportState | null | undefined;
  deviceVp: Pick<ViewportMetrics, "w" | "h">;
  nowMs?: number;
  cooldownMs?: number;
}): boolean {
  const { currentBrowserVp, deviceVp } = params;
  if (!currentBrowserVp) return false;
  if (!isSignificantlyDifferentViewport(currentBrowserVp, deviceVp)) return false;
  const nowMs = params.nowMs ?? Date.now();
  const cooldownMs = params.cooldownMs ?? RESIZE_SUGGESTION_COOLDOWN_MS;
  return nowMs - currentBrowserVp.lastSizeChangeAt >= cooldownMs;
}

/**
 * Edge shim for pre-fix container client bundles: honors `globalThis.__browsishForceSW`
 * inside `BrowsishRenderer.makeSurface` so nested Browsish instances running on SwiftShader
 * use a software 2D CanvasKit surface that the outer Browsish capturer can read.
 */
export function shimSoftwareCanvasFallback(js: string): string {
  if (js.includes("__browsishForceSW") || js.includes("forceSoftware")) {
    return js;
  }
  return js.replace(
    /static makeSurface\((\w+),(\w+)\)\{/,
    'static makeSurface($1,$2){if(globalThis.__browsishForceSW){const _sw=$1.MakeSWCanvasSurface($2);if(_sw)return{surface:_sw,backend:"Software"};}',
  );
}
