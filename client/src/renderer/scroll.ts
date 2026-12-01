import type { ScrollNode } from "../bvs/types";

interface ScrollState {
  node: ScrollNode;
  predictedX: number;
  predictedY: number;
  lastLocalSeq: bigint;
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
        });
      } else {
        existing.node = node;
        if (ackInputSeq >= existing.lastLocalSeq) {
          existing.predictedX = node.scrollX;
          existing.predictedY = node.scrollY;
        }
      }
    }
    for (const id of this.states.keys()) {
      if (!active.has(id)) this.states.delete(id);
    }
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
