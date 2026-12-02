import type { ScrollNode } from "../bvs/types";

interface ScrollState {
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
export class ScrollPredictor {
  private states = new Map<number, ScrollState>();

  /** Clears local predicted scroll offsets on tab switch so Tab 1's offsets never apply to Tab 2. */
  reset(): void {
    this.states.clear();
  }

  syncFromServer(nodes: ScrollNode[], ackInputSeq: bigint): void {
    const now = performance.now();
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
  reconcileIfQuiet(now = performance.now()): boolean {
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
    // Walk in reverse insertion order (innermost scroll containers last)
    let matched: number | null = null;
    for (const st of this.states.values()) {
      const [l, t, r, b] = st.node.viewportRect;
      if (x >= l && x <= r && y >= t && y <= b) {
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
  ): { x: number; y: number; changed: boolean } {
    const st = this.states.get(scrollId);
    if (!st) return { x: 0, y: 0, changed: false };
    const [l, t, r, b] = st.node.viewportRect;
    const maxX = Math.max(0, st.node.contentW - (r - l));
    const maxY = Math.max(0, st.node.contentH - (b - t));
    const nextX = Math.min(maxX, Math.max(0, st.predictedX + deltaX));
    const nextY = Math.min(maxY, Math.max(0, st.predictedY + deltaY));
    const changed = nextX !== st.predictedX || nextY !== st.predictedY;
    st.predictedX = nextX;
    st.predictedY = nextY;
    st.lastLocalSeq = seq;
    st.lastLocalTimeMs = performance.now();
    return { x: nextX, y: nextY, changed };
  }

  getOffset(scrollId: number): { x: number; y: number } {
    const st = this.states.get(scrollId);
    if (!st) return { x: 0, y: 0 };
    return { x: st.predictedX, y: st.predictedY };
  }

  getNode(scrollId: number): ScrollNode | undefined {
    return this.states.get(scrollId)?.node;
  }

  /** Returns the root document viewport scroll offsets (ignores inner nested scrollers). */
  documentScrollOffsets(): { localX: number; localY: number; serverX: number; serverY: number } {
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
    if (!best) return { localX: 0, localY: 0, serverX: 0, serverY: 0 };
    return {
      localX: best.predictedX,
      localY: best.predictedY,
      serverX: best.node.scrollX,
      serverY: best.node.scrollY,
    };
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
