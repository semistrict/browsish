import type { Rect, ScrollNode, StickyConstraint } from "../bvs/types";

export interface ScrollState {
  node: ScrollNode;
  predictedX: number;
  predictedY: number;
  lastLocalSeq: bigint;
  lastAckSeq: bigint;
  lastLocalTimeMs: number;
  /** Packets sent that moved it and that no scene has acknowledged, oldest first. */
  sent?: SentScroll[];
  /** Scenes in a row that found Chromium well off where it should be (`followServer`). */
  offScenes?: number;
  /** Latest packet sequence checked by `followServer` so duplicate acks never double-count. */
  lastCheckedAckSeq?: bigint;
  /** Chromium's scroll offset at `lastCheckedAckSeq` to detect forward catch-up progress. */
  lastCheckedServerX?: number;
  lastCheckedServerY?: number;
  /**
   * Chromium went its own way during this gesture: until the gesture ends, the scroller stands
   * where Chromium's scenes put it, and local scrolls do not move it.
   */
  following?: boolean;
}

/** A packet sent that moved a scroller: where that should leave it, and how far it moved it. */
export interface SentScroll {
  seq: bigint;
  x: number;
  y: number;
  deltaX: number;
  deltaY: number;
}

/**
 * How far (px) Chromium may stand from where an acknowledged packet should have left a
 * scroller before the viewer believes Chromium did not follow it, at the least; and as a
 * multiple of that packet's own movement, which a scene drawn as the packet landed may not show.
 */
const OFF_COURSE_MIN_PX = 48;
const OFF_COURSE_PACKETS = 2;
/** Scenes in a row that must find Chromium off course before the viewer follows it. */
const OFF_COURSE_SCENES = 2;

/** Every scroller's predicted offsets, in hit-test order. */
export type ScrollPredictorState = ScrollState[];

/** One scroller standing at another offset than its predicted one. */
export interface ScrollAt {
  scrollId: number;
  x: number;
  y: number;
}

/** Offset changes smaller than this (px) are float noise, not movement. */
const SCROLL_EPSILON = 1e-3;
/** A prediction this close to the server's offset (px) shows the page where the server has it. */
const AHEAD_PX = 0.5;

/** A copy of `st` that shares nothing it changes. */
function copyScrollState(st: ScrollState): ScrollState {
  return { ...st, sent: st.sent?.map((p) => ({ ...p })) };
}

/** Whether the browser says `node` scrolls a viewport (inner or outer). */
function isViewport(node: ScrollNode): boolean {
  return node.input ? node.input.innerViewport || node.input.outerViewport : false;
}

/**
 * Whether a wheel event `node` cannot take goes on to its parent: not when its
 * `overscroll-behavior` is contain or none on an axis the event moves along (cc's
 * `CanPropagate`). Chromium then latches the event to `node`, which does not move.
 */
function passesOn(node: ScrollNode, deltaX: number, deltaY: number): boolean {
  const input = node.input;
  if (!input) return true;
  return (
    (deltaX === 0 || input.overscrollX === "auto") && (deltaY === 0 || input.overscrollY === "auto")
  );
}

/**
 * Client-side 120fps scroll predictor with server ack reconciliation.
 * Applies wheel deltas immediately, to the scroller Chromium will move with them, so cached
 * SkPictures scroll at 0ms RTT, then reconciles once the server acknowledges the input sequence.
 */
export class ScrollPredictor {
  private states = new Map<number, ScrollState>();

  /** Clears local predicted scroll offsets on tab switch so Tab 1's offsets never apply to Tab 2. */
  reset(): void {
    this.states.clear();
  }

  captureState(): ScrollPredictorState {
    return [...this.states.values()].map(copyScrollState);
  }

  restoreState(state: ScrollPredictorState): void {
    this.states = new Map(state.map((st) => [st.node.scrollId, copyScrollState(st)]));
  }

  syncFromServer(nodes: ScrollNode[], ackInputSeq: bigint, now: number): void {
    const active = new Set<number>();
    for (const node of nodes) {
      active.add(node.scrollId);
      const existing = this.states.get(node.scrollId);
      if (!existing) {
        this.states.set(node.scrollId, {
          node,
          predictedX: node.scrollX,
          predictedY: node.scrollY,
          lastLocalSeq: 0n,
          lastAckSeq: ackInputSeq,
          lastLocalTimeMs: 0,
        });
      } else {
        const prevNodeX = existing.node.scrollX;
        const prevNodeY = existing.node.scrollY;
        existing.node = node;
        if (ackInputSeq > existing.lastAckSeq) {
          existing.lastAckSeq = ackInputSeq;
        }
        // Wait for both server ack AND brief local-scroll quiescence (120ms) so an
        // in-flight SceneFrame stamped with a freshly-acked inputSeq never snaps the
        // viewport backwards mid-drag or mid-fling. Programmatic scrollTo when idle
        // reconciles immediately.
        if (ackInputSeq >= existing.lastLocalSeq && now - existing.lastLocalTimeMs >= 120) {
          existing.predictedX = node.scrollX;
          existing.predictedY = node.scrollY;
          existing.sent = [];
          existing.offScenes = 0;
          existing.lastCheckedAckSeq = undefined;
          existing.lastCheckedServerX = undefined;
          existing.lastCheckedServerY = undefined;
          existing.following = false;
        } else if (existing.following) {
          existing.predictedX = node.scrollX;
          existing.predictedY = node.scrollY;
        } else {
          this.followServer(existing, ackInputSeq, prevNodeX, prevNodeY);
        }
      }
    }
    for (const id of this.states.keys()) {
      if (!active.has(id)) this.states.delete(id);
    }
  }

  /**
   * Mid-gesture, notices when Chromium does not scroll a scroller as the viewer does (the page
   * cancels the wheel, snaps, or scrolls itself) and from then on, until the gesture ends,
   * shows the scroller where Chromium has it, rather than scrolling on alone until the gesture
   * ends and the whole gap shows at once. Each packet sent says where it should leave the
   * scroller; once a scene acknowledges it, the scene's offset should be there. Only newly
   * acknowledged packets count (duplicate scenes on the same ack never double-count), and if
   * Chromium is actively advancing toward the acknowledged offset (catching up on a heavy page)
   * it is following the gesture rather than fighting it.
   */
  private followServer(
    st: ScrollState,
    ackInputSeq: bigint,
    prevNodeX: number,
    prevNodeY: number,
  ): void {
    const sent = st.sent ?? [];
    let acked: SentScroll | undefined;
    while (sent.length > 0 && sent[0].seq <= ackInputSeq) acked = sent.shift();
    st.sent = sent;
    if (!acked) return;
    if (st.lastCheckedAckSeq !== undefined && acked.seq <= st.lastCheckedAckSeq) {
      sent.unshift(acked);
      return;
    }
    const prevX = st.lastCheckedServerX ?? prevNodeX;
    const prevY = st.lastCheckedServerY ?? prevNodeY;
    st.lastCheckedAckSeq = acked.seq;
    st.lastCheckedServerX = st.node.scrollX;
    st.lastCheckedServerY = st.node.scrollY;

    const gapX = acked.x - st.node.scrollX;
    const gapY = acked.y - st.node.scrollY;
    const off = (gap: number, delta: number) =>
      Math.abs(gap) > Math.max(OFF_COURSE_MIN_PX, OFF_COURSE_PACKETS * Math.abs(delta));
    const advancingX = (st.node.scrollX - prevX) * gapX > 0.5;
    const advancingY = (st.node.scrollY - prevY) * gapY > 0.5;
    const stalledX = off(gapX, acked.deltaX) && !advancingX;
    const stalledY = off(gapY, acked.deltaY) && !advancingY;
    if (!stalledX && !stalledY) {
      st.offScenes = 0;
      sent.unshift(acked);
      return;
    }
    st.offScenes = (st.offScenes ?? 0) + 1;
    if (st.offScenes < OFF_COURSE_SCENES) {
      sent.unshift(acked);
      return;
    }
    st.offScenes = 0;
    st.lastCheckedAckSeq = undefined;
    st.lastCheckedServerX = undefined;
    st.lastCheckedServerY = undefined;
    st.following = true;
    st.sent = [];
    st.predictedX = st.node.scrollX;
    st.predictedY = st.node.scrollY;
  }

  /** A packet that moves `scrollId` left: it should leave it at (`x`, `y`). */
  noteSent(scrollId: number, seq: bigint, x: number, y: number, deltaX: number, deltaY: number): void {
    const st = this.states.get(scrollId);
    if (!st || st.following) return;
    st.sent = [...(st.sent ?? []), { seq, x, y, deltaX, deltaY }].slice(-64);
  }

  /**
   * Applies any already-acknowledged server scroll offset once the 120ms local
   * quiescence window expires, even if no further SceneFrame arrives.
   */
  reconcileIfQuiet(now: number): boolean {
    let adjusted = false;
    for (const st of this.states.values()) {
      if (st.lastAckSeq < st.lastLocalSeq || now - st.lastLocalTimeMs < 120) continue;
      // The gesture is over: the next one predicts afresh.
      st.following = false;
      st.offScenes = 0;
      st.lastCheckedAckSeq = undefined;
      st.lastCheckedServerX = undefined;
      st.lastCheckedServerY = undefined;
      if (st.predictedX !== st.node.scrollX || st.predictedY !== st.node.scrollY) {
        st.predictedX = st.node.scrollX;
        st.predictedY = st.node.scrollY;
        adjusted = true;
      }
    }
    return adjusted;
  }

  hitTest(x: number, y: number): number | null {
    // Walk in insertion order so innermost scroll containers win, testing against
    // dynamically ancestor-scrolled and ancestor-clipped screen viewport rects.
    let matched: number | null = null;
    for (const st of this.states.values()) {
      const vp = this.getClippedScreenViewportRect(st.node.scrollId);
      if (vp && x >= vp[0] && x <= vp[2] && y >= vp[1] && y <= vp[3]) {
        matched = st.node.scrollId;
      }
    }
    return matched;
  }

  /**
   * The scroller Chromium moves with a wheel event of (`deltaX`, `deltaY`) over `startId`, or
   * null when there is none (cc's `InputHandler::FindNodeToLatch`). DevTools delivers each wheel
   * event as a gesture of its own, so Chromium chooses afresh for every one: from the scroller
   * under the pointer outwards, the first that can move by the delta on either axis, stopping at
   * the viewport, or at a scroller whose `overscroll-behavior` keeps the event from going on.
   * Only that scroller moves; what it cannot take is dropped, not passed outwards. So a mostly
   * vertical event with a pixel of sideways delta, over a carousel that can scroll that way,
   * moves the carousel and not the page.
   *
   * `at` stands one scroller at another offset: where it stood when a packet of deltas began.
   */
  latchFor(startId: number, deltaX: number, deltaY: number, at?: ScrollAt): number | null {
    const viewport = this.viewportState();
    let cur = this.states.get(startId);
    for (let depth = 0; cur && depth < 32; depth++) {
      if (isViewport(cur.node)) return viewport?.node.scrollId ?? cur.node.scrollId;
      if (cur === viewport || this.canConsume(cur, deltaX, deltaY, at)) {
        return cur.node.scrollId;
      }
      if (!passesOn(cur.node, deltaX, deltaY)) return cur.node.scrollId;
      cur = this.parentState(cur, viewport);
    }
    return null;
  }

  /**
   * Scrolls one scroller by (`deltaX`, `deltaY`), clamped to its range on the axes it scrolls,
   * and nothing else: the latched scroller of `latchFor` (cc's `ScrollLatchedScroller`).
   */
  scrollBy(
    scrollId: number,
    deltaX: number,
    deltaY: number,
    seq: bigint,
    now: number,
  ): { x: number; y: number; changed: boolean } {
    const st = this.states.get(scrollId);
    if (!st) return { x: 0, y: 0, changed: false };
    if (st.following) {
      // Chromium leads this gesture: the scroll goes to it, and its scenes show what it did.
      st.lastLocalSeq = seq;
      st.lastLocalTimeMs = now;
      return { x: st.predictedX, y: st.predictedY, changed: false };
    }
    const next = this.offsetAfter(st, st.predictedX, st.predictedY, deltaX, deltaY);
    const changed =
      Math.abs(next.x - st.predictedX) > SCROLL_EPSILON ||
      Math.abs(next.y - st.predictedY) > SCROLL_EPSILON;
    if (changed) {
      st.predictedX = next.x;
      st.predictedY = next.y;
      st.lastLocalSeq = seq;
      st.lastLocalTimeMs = now;
    }
    return { x: st.predictedX, y: st.predictedY, changed };
  }

  /** Whether `st` would move by (`deltaX`, `deltaY`) on either axis (cc's `CanConsumeDelta`). */
  private canConsume(st: ScrollState, deltaX: number, deltaY: number, at?: ScrollAt): boolean {
    if (deltaX === 0 && deltaY === 0) return true;
    const from =
      at && at.scrollId === st.node.scrollId ? at : { x: st.predictedX, y: st.predictedY };
    const next = this.offsetAfter(st, from.x, from.y, deltaX, deltaY);
    return (
      Math.abs(next.x - from.x) > SCROLL_EPSILON || Math.abs(next.y - from.y) > SCROLL_EPSILON
    );
  }

  /**
   * Where `st` stands after scrolling by (`deltaX`, `deltaY`) from (`x`, `y`): held to its
   * scroll range, and unmoved on an axis it does not scroll.
   */
  private offsetAfter(
    st: ScrollState,
    x: number,
    y: number,
    deltaX: number,
    deltaY: number,
  ): { x: number; y: number } {
    const [l, t, r, b] = st.node.viewportRect;
    const maxX = Math.max(0, st.node.contentW - (r - l));
    const maxY = Math.max(0, st.node.contentH - (b - t));
    // Without the browser's word, a scroller scrolls on each axis it overflows.
    const input = st.node.input;
    const scrollsX = (input?.userScrollableX ?? true) && maxX > SCROLL_EPSILON;
    const scrollsY = (input?.userScrollableY ?? true) && maxY > SCROLL_EPSILON;
    const along = (from: number, delta: number, max: number, scrolls: boolean) =>
      scrolls ? Math.min(max, Math.max(0, from + delta)) : from;
    return { x: along(x, deltaX, maxX, scrollsX), y: along(y, deltaY, maxY, scrollsY) };
  }

  /**
   * The scroller a wheel event goes on to when `st` cannot take it: its parent, or for a
   * scroller at the top of the tree (one inside position: fixed, say) the viewport.
   */
  private parentState(st: ScrollState, viewport: ScrollState | null): ScrollState | undefined {
    const parent = st.node.parentScrollId;
    if (parent !== 0 && parent !== st.node.scrollId) return this.states.get(parent);
    return st === viewport || !viewport ? undefined : viewport;
  }

  /**
   * The viewport's scroller, which ends every walk: the document's own (outer viewport) when
   * the browser says which that is, else the pinch-zoom (inner) viewport; from older browsers,
   * the largest top-level scroller that fills the view from its corner. Null when the document
   * does not scroll.
   */
  private viewportState(): ScrollState | null {
    let outer: ScrollState | null = null;
    let inner: ScrollState | null = null;
    let told = false;
    for (const st of this.states.values()) {
      const input = st.node.input;
      if (!input) continue;
      told = true;
      if (input.outerViewport) outer ??= st;
      else if (input.innerViewport) inner ??= st;
    }
    if (told) return outer ?? inner;
    let best: ScrollState | null = null;
    let bestArea = -1;
    for (const st of this.states.values()) {
      const [l, t, r, b] = st.node.viewportRect;
      if (st.node.parentScrollId !== 0 || l !== 0 || t !== 0) continue;
      const area = Math.max(0, r - l) * Math.max(0, b - t);
      if (area > bestArea) {
        best = st;
        bestArea = area;
      }
    }
    return best;
  }

  getOffset(scrollId: number): { x: number; y: number } {
    const st = this.states.get(scrollId);
    if (!st) return { x: 0, y: 0 };
    return { x: st.predictedX, y: st.predictedY };
  }

  getCumulativeOffset(scrollId: number): { x: number; y: number } {
    let sx = 0;
    let sy = 0;
    let cur = scrollId;
    let depth = 0;
    while (cur !== 0 && depth < 16) {
      depth += 1;
      const st = this.states.get(cur);
      if (!st) break;
      sx += st.predictedX;
      sy += st.predictedY;
      const parent = st.node.parentScrollId;
      if (parent === cur) break;
      cur = parent;
    }
    return { x: sx, y: sy };
  }

  getScreenViewportRect(scrollId: number): Rect | null {
    const st = this.states.get(scrollId);
    if (!st) return null;
    const p =
      st.node.parentScrollId !== 0
        ? this.getCumulativeOffset(st.node.parentScrollId)
        : { x: 0, y: 0 };
    const [l, t, r, b] = st.node.viewportRect;
    return [l - p.x, t - p.y, r - p.x, b - p.y];
  }

  /**
   * Returns a scroll container's visible screen-space viewport rect intersected with every
   * ancestor ScrollNode's screen-space viewport rect, or null if completely clipped out.
   */
  getClippedScreenViewportRect(scrollId: number): Rect | null {
    const base = this.getScreenViewportRect(scrollId);
    if (!base) return null;
    let [l, t, r, b] = base;
    let cur = this.states.get(scrollId)?.node.parentScrollId ?? 0;
    let depth = 0;
    while (cur !== 0 && depth < 16) {
      depth += 1;
      const anc = this.getScreenViewportRect(cur);
      if (!anc) break;
      l = Math.max(l, anc[0]);
      t = Math.max(t, anc[1]);
      r = Math.min(r, anc[2]);
      b = Math.min(b, anc[3]);
      if (r <= l || b <= t) return null;
      const parent = this.states.get(cur)?.node.parentScrollId ?? 0;
      if (parent === cur) break;
      cur = parent;
    }
    if (r <= l || b <= t) return null;
    return [l, t, r, b];
  }

  stickyOffset(sticky: StickyConstraint): { x: number; y: number } {
    const off = this.getOffset(sticky.scrollId);
    const sx =
      sticky.endX > sticky.startX
        ? Math.min(sticky.endX - sticky.startX, Math.max(0, off.x - sticky.startX))
        : 0;
    const sy =
      sticky.endY > sticky.startY
        ? Math.min(sticky.endY - sticky.startY, Math.max(0, off.y - sticky.startY))
        : 0;
    return { x: sx, y: sy };
  }

  getNode(scrollId: number): ScrollNode | undefined {
    return this.states.get(scrollId)?.node;
  }

  /** Returns the root document viewport scroll offsets (ignores inner nested scrollers). */
  documentScrollOffsets(): { localX: number; localY: number; serverX: number; serverY: number } {
    const best = this.rootScrollState();
    if (!best) return { localX: 0, localY: 0, serverX: 0, serverY: 0 };
    return {
      localX: best.predictedX,
      localY: best.predictedY,
      serverX: best.node.scrollX,
      serverY: best.node.scrollY,
    };
  }

  /** Whether anything is scrolled to where the server has not said it is. */
  isAhead(): boolean {
    for (const { node, predictedX, predictedY } of this.states.values()) {
      if (Math.abs(predictedX - node.scrollX) > AHEAD_PX) return true;
      if (Math.abs(predictedY - node.scrollY) > AHEAD_PX) return true;
    }
    return false;
  }

  /** Returns the root document's full scrollable content height in CSS pixels (0 if unknown). */
  documentContentHeight(): number {
    const best = this.rootScrollState();
    return best && Number.isFinite(best.node.contentH) ? Math.max(0, best.node.contentH) : 0;
  }

  private rootScrollState(): ScrollState | null {
    let best: ScrollState | null = null;
    let bestArea = -1;
    for (const st of this.states.values()) {
      const [l, t, r, b] = st.node.viewportRect;
      const area = Math.max(0, r - l) * Math.max(0, b - t);
      const isRoot = st.node.parentScrollId === 0;
      const bestIsRoot = best ? best.node.parentScrollId === 0 : false;
      if (!best || (isRoot && !bestIsRoot) || (isRoot === bestIsRoot && area > bestArea)) {
        best = st;
        bestArea = area;
      }
    }
    return best;
  }

  primaryScrollOffsets(): { localX: number; localY: number; serverX: number; serverY: number } {
    let best: ScrollState | null = null;
    for (const st of this.states.values()) {
      if (!best || st.node.contentH > best.node.contentH) {
        best = st;
      }
    }
    if (!best) return { localX: 0, localY: 0, serverX: 0, serverY: 0 };
    return {
      localX: best.predictedX,
      localY: best.predictedY,
      serverX: best.node.scrollX,
      serverY: best.node.scrollY,
    };
  }
}

/**
 * A packet of wheel deltas on its way to the browser, where it arrives as one wheel event.
 */
export interface ScrollPacket {
  /** The last input it carries; the browser acknowledges that. */
  seq: bigint;
  /** The scroller under the pointer. */
  scrollId: number;
  /** The scroller Chromium moves with it (`ScrollPredictor.latchFor`); 0 when none. */
  latchId: number;
  x: number;
  y: number;
  deltaX: number;
  deltaY: number;
  /** Where the latched scroller stands here after it. */
  predX: number;
  predY: number;
  /** Where the latched scroller stood when the packet began. */
  baseX: number;
  baseY: number;
}

export interface ScrollWireState {
  pending: ScrollPacket | null;
  lastFlushMs: number;
}

/**
 * Scrolls locally at once and sends the browser the same scrolls, coalescing 60-120Hz touch
 * and wheel deltas into ~30Hz packets so remote Chromium is not flooded with 120 mouseWheel +
 * BeginMainFrame cycles a second on pages with scroll-linked headers or progress bars.
 *
 * Chromium picks the scroller for each packet from the packet's summed delta, so each local
 * delta goes to the scroller the packet will move: a delta that would change that choice starts
 * a packet of its own. Packets leave on the core's clock (`host.now()`, at inputs and display
 * frames), never on a timer, so a replay cuts them, and so scrolls, exactly as the live view did.
 */
export class ScrollWire {
  private pending: ScrollPacket | null = null;
  private lastFlushMs = Number.MIN_SAFE_INTEGER;
  private readonly predictor: ScrollPredictor;
  private readonly send: (packet: ScrollPacket) => void;
  private readonly intervalMs: number;

  constructor(
    predictor: ScrollPredictor,
    send: (packet: ScrollPacket) => void,
    intervalMs = 33,
  ) {
    this.predictor = predictor;
    this.send = send;
    this.intervalMs = intervalMs;
  }

  /**
   * A wheel delta at (`x`, `y`) over the scroller `scrollId` (`ScrollPredictor.hitTest`):
   * scrolls what Chromium will scroll with it and queues it for the browser. Returns whether
   * anything moved here.
   */
  wheel(
    scrollId: number,
    x: number,
    y: number,
    deltaX: number,
    deltaY: number,
    seq: bigint,
    now: number,
  ): boolean {
    let packet = this.pending;
    if (packet && !this.joins(packet, scrollId, deltaX, deltaY)) {
      this.flush(now);
      packet = null;
    }
    if (!packet) {
      const latchId = this.predictor.latchFor(scrollId, deltaX, deltaY) ?? 0;
      const base = this.predictor.getOffset(latchId);
      packet = {
        seq,
        scrollId,
        latchId,
        x,
        y,
        deltaX: 0,
        deltaY: 0,
        predX: base.x,
        predY: base.y,
        baseX: base.x,
        baseY: base.y,
      };
      this.pending = packet;
    }
    let changed = false;
    if (packet.latchId !== 0) {
      const moved = this.predictor.scrollBy(packet.latchId, deltaX, deltaY, seq, now);
      changed = moved.changed;
      packet.predX = moved.x;
      packet.predY = moved.y;
    }
    packet.seq = seq;
    packet.x = x;
    packet.y = y;
    packet.deltaX += deltaX;
    packet.deltaY += deltaY;
    this.tick(now);
    return changed;
  }

  /** Sends the packet being built once a packet interval has passed since the last. */
  tick(now: number): void {
    if (this.pending && now - this.lastFlushMs >= this.intervalMs) this.flush(now);
  }

  /** Drops what has not been sent: the tab it was for is gone. */
  reset(): void {
    this.pending = null;
  }

  captureState(): ScrollWireState {
    return {
      pending: this.pending ? { ...this.pending } : null,
      lastFlushMs: this.lastFlushMs,
    };
  }

  restoreState(state: ScrollWireState | undefined): void {
    this.pending = state?.pending ? { ...state.pending } : null;
    this.lastFlushMs = state?.lastFlushMs ?? Number.MIN_SAFE_INTEGER;
  }

  /**
   * Whether a delta can ride in `packet`: it is over the same scroller, and Chromium, handed
   * the packet's sum with it from where the packet began, still moves the scroller it moves.
   */
  private joins(packet: ScrollPacket, scrollId: number, deltaX: number, deltaY: number): boolean {
    if (packet.scrollId !== scrollId) return false;
    const latchId =
      this.predictor.latchFor(scrollId, packet.deltaX + deltaX, packet.deltaY + deltaY, {
        scrollId: packet.latchId,
        x: packet.baseX,
        y: packet.baseY,
      }) ?? 0;
    return latchId === packet.latchId;
  }

  private flush(now: number): void {
    const packet = this.pending;
    if (!packet) return;
    this.pending = null;
    this.lastFlushMs = now;
    if (packet.latchId !== 0) {
      this.predictor.noteSent(
        packet.latchId,
        packet.seq,
        packet.predX,
        packet.predY,
        packet.deltaX,
        packet.deltaY,
      );
    }
    this.send(packet);
  }
}
