import type { Rect, ScrollNode, StickyConstraint } from "../bvs/types";

export interface ScrollState {
  node: ScrollNode;
  predictedX: number;
  predictedY: number;
  lastLocalSeq: bigint;
  lastAckSeq: bigint;
  lastLocalTimeMs: number;
}

/**
 * Client-side 120fps scroll predictor with server ack reconciliation.
 * Applies wheel deltas immediately so cached SkPictures scroll at 0ms RTT,
 * then snaps/reconciles once the server acknowledges the input sequence.
 */
/** Every scroller's predicted offsets, in hit-test order. */
export type ScrollPredictorState = ScrollState[];

export class ScrollPredictor {
  private states = new Map<number, ScrollState>();

  /** Clears local predicted scroll offsets on tab switch so Tab 1's offsets never apply to Tab 2. */
  reset(): void {
    this.states.clear();
  }

  captureState(): ScrollPredictorState {
    return [...this.states.values()].map((st) => ({ ...st }));
  }

  restoreState(state: ScrollPredictorState): void {
    this.states = new Map(state.map((st) => [st.node.scrollId, { ...st }]));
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
        }
      }
    }
    for (const id of this.states.keys()) {
      if (!active.has(id)) this.states.delete(id);
    }
  }

  /**
   * Applies any already-acknowledged server scroll offset once the 120ms local
   * quiescence window expires, even if no further SceneFrame arrives.
   */
  reconcileIfQuiet(now: number): boolean {
    let adjusted = false;
    for (const st of this.states.values()) {
      if (
        st.lastAckSeq >= st.lastLocalSeq &&
        now - st.lastLocalTimeMs >= 120 &&
        (st.predictedX !== st.node.scrollX || st.predictedY !== st.node.scrollY)
      ) {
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

  applyLocalDelta(
    scrollId: number,
    deltaX: number,
    deltaY: number,
    seq: bigint,
    now: number,
  ): { x: number; y: number; changed: boolean } {
    let remX = deltaX;
    let remY = deltaY;
    let cur = scrollId;
    let anyChanged = false;
    let primary = this.getOffset(scrollId);
    let depth = 0;

    while (cur !== 0 && depth < 16) {
      if (Math.abs(remX) <= 1e-6 && Math.abs(remY) <= 1e-6) break;
      depth += 1;
      const st = this.states.get(cur);
      if (!st) break;
      const [l, t, r, b] = st.node.viewportRect;
      const maxX = Math.max(0, st.node.contentW - (r - l));
      const maxY = Math.max(0, st.node.contentH - (b - t));
      const nextX = Math.min(maxX, Math.max(0, st.predictedX + remX));
      const nextY = Math.min(maxY, Math.max(0, st.predictedY + remY));
      const usedX = nextX - st.predictedX;
      const usedY = nextY - st.predictedY;
      if (Math.abs(usedX) > 1e-6 || Math.abs(usedY) > 1e-6) {
        st.predictedX = nextX;
        st.predictedY = nextY;
        st.lastLocalSeq = seq;
        st.lastLocalTimeMs = now;
        if (!anyChanged) {
          primary = { x: nextX, y: nextY };
        }
        anyChanged = true;
        remX -= usedX;
        remY -= usedY;
      }
      const parent = st.node.parentScrollId;
      if (parent === cur) break;
      cur = parent;
    }
    return { x: primary.x, y: primary.y, changed: anyChanged };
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

export interface CoalescedScroll {
  seq: bigint;
  scrollId: number;
  x: number;
  y: number;
  deltaX: number;
  deltaY: number;
  predX: number;
  predY: number;
}

/**
 * Coalesces high-frequency (60-120Hz) touch/wheel scroll deltas into ~30Hz network
 * packets while local ScrollPredictor continues rendering every frame at 120fps.
 * Prevents flooding remote Chromium with 120 mouseWheel + BeginMainFrame cycles/sec
 * on pages with scroll-linked headers/progress bars.
 */
export class ScrollWireCoalescer {
  private pending: CoalescedScroll | null = null;
  private timerId: ReturnType<typeof setTimeout> | null = null;
  private lastFlushMs = 0;
  private readonly intervalMs: number;
  private readonly onFlush: (ev: CoalescedScroll) => void;

  constructor(onFlush: (ev: CoalescedScroll) => void, intervalMs = 33) {
    this.onFlush = onFlush;
    this.intervalMs = intervalMs;
  }

  enqueue(ev: CoalescedScroll): void {
    if (this.pending && this.pending.scrollId !== ev.scrollId) {
      this.flush();
    }
    if (this.pending) {
      this.pending.seq = ev.seq;
      this.pending.x = ev.x;
      this.pending.y = ev.y;
      this.pending.deltaX += ev.deltaX;
      this.pending.deltaY += ev.deltaY;
      this.pending.predX = ev.predX;
      this.pending.predY = ev.predY;
    } else {
      this.pending = { ...ev };
    }

    const now = performance.now();
    const elapsed = now - this.lastFlushMs;
    if (elapsed >= this.intervalMs) {
      this.flush();
    } else if (this.timerId === null) {
      this.timerId = setTimeout(() => {
        this.timerId = null;
        this.flush();
      }, Math.max(1, Math.ceil(this.intervalMs - elapsed)));
    }
  }

  flush(): void {
    if (this.timerId !== null) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
    const ev = this.pending;
    if (!ev) return;
    this.pending = null;
    this.lastFlushMs = performance.now();
    this.onFlush(ev);
  }

  reset(): void {
    if (this.timerId !== null) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
    this.pending = null;
  }
}
