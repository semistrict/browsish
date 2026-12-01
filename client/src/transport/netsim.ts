export interface NetProfile {
  id: string;
  label: string;
  /** Simulated full round-trip latency in ms (split 50/50 uplink/downlink). */
  rttMs: number;
  /** Random one-way jitter in ms (FIFO-preserving). */
  jitterMs: number;
  /** Downlink bandwidth cap in kbps (0 = unlimited). */
  downlinkKbps: number;
  /** Uplink bandwidth cap in kbps (0 = unlimited). */
  uplinkKbps: number;
}

export const NET_PROFILES: readonly NetProfile[] = [
  { id: "direct", label: "Direct (0ms / ∞)", rttMs: 0, jitterMs: 0, downlinkKbps: 0, uplinkKbps: 0 },
  { id: "broadband", label: "Broadband (30ms / 10M)", rttMs: 30, jitterMs: 4, downlinkKbps: 10_000, uplinkKbps: 5_000 },
  { id: "lte", label: "4G LTE (80ms / 2M)", rttMs: 80, jitterMs: 12, downlinkKbps: 2_000, uplinkKbps: 1_000 },
  { id: "3g", label: "Slow 3G (200ms / 400k)", rttMs: 200, jitterMs: 25, downlinkKbps: 400, uplinkKbps: 200 },
  { id: "tiny", label: "Tiny Pipe (250ms / 128k)", rttMs: 250, jitterMs: 20, downlinkKbps: 128, uplinkKbps: 64 },
  { id: "sat", label: "Satellite (600ms / 256k)", rttMs: 600, jitterMs: 40, downlinkKbps: 256, uplinkKbps: 128 },
];

export interface NetSimStats {
  profile: NetProfile;
  rxQueuedBytes: number;
  rxQueuedFrames: number;
  rxQueueDrainMs: number;
  txQueuedBytes: number;
}

interface WaitingFrame<T> {
  bytes: number;
  payload: T;
  msgType: number;
  oneWayMs: number;
  jitterMs: number;
  kbps: number;
}

interface ScheduledFrame<T> {
  deliverAt: number;
  bytes: number;
  payload: T;
}

type LaneIndex = 0 | 1 | 2 | 3;

function rxPriorityForMsgType(msgType: number): LaneIndex {
  switch (msgType) {
    // Lane 0: high-priority UI/control (TabList, PageMeta, CursorRegions, popups, etc.)
    case 0x01:
    case 0x07:
    case 0x08:
    case 0x09:
    case 0x0e:
    case 0x0f:
    case 0x10:
    case 0x11:
    case 0x12:
      return 0;
    // Lane 2: bulk raster images (engine progressively populates images into already-live vectors)
    case 0x03:
      return 2;
    // Lane 3: low-priority background AXTree
    case 0x0a:
      return 3;
    // Lane 1: vector geometry, fonts, scene, realtime video/audio
    default:
      return 1;
  }
}

function isCoalescableSnapshot(msgType: number): boolean {
  return msgType === 0x09 || msgType === 0x0a || msgType === 0x12;
}

/**
 * Physically faithful priority-multiplexed wire simulator (models HTTP/3 QUIC stream
 * prioritization over a single shared bandwidth cap):
 * - Total throughput is strictly bounded by `kbps` via a single `wireFreeAt` clock.
 * - High-priority control frames (`TabList`, `PageMeta`, `CursorRegions`) preempt queued
 *   bulk images/DLs/AXTrees as soon as the current in-flight frame finishes serialization.
 * - Strict FIFO ordering is preserved within each priority lane.
 */
class PriorityPipe<T> {
  private lanes: [
    Array<WaitingFrame<T>>,
    Array<WaitingFrame<T>>,
    Array<WaitingFrame<T>>,
    Array<WaitingFrame<T>>,
  ] = [[], [], [], []];
  private inFlight: Array<ScheduledFrame<T>> = [];
  private wireFreeAt = 0;
  private lastDeliverAt: [number, number, number, number] = [0, 0, 0, 0];
  private pumpTimer: number | null = null;
  private deliverTimer: number | null = null;
  private queuedBytes = 0;
  private queuedFrames = 0;

  constructor(private readonly deliver: (payload: T, bytes: number) => void) {}

  enqueue(
    payload: T,
    bytes: number,
    priority: LaneIndex,
    msgType: number,
    oneWayMs: number,
    jitterMs: number,
    kbps: number,
  ): void {
    if (oneWayMs <= 0 && kbps <= 0 && this.queuedFrames === 0 && this.inFlight.length === 0) {
      this.deliver(payload, bytes);
      return;
    }

    const lane = this.lanes[priority];
    if (isCoalescableSnapshot(msgType) && lane.length > 0) {
      for (let i = lane.length - 1; i >= 0; i--) {
        if (lane[i].msgType === msgType) {
          this.queuedBytes -= lane[i].bytes;
          this.queuedFrames -= 1;
          lane.splice(i, 1);
        }
      }
    }

    lane.push({ bytes, payload, msgType, oneWayMs, jitterMs, kbps });
    this.queuedBytes += bytes;
    this.queuedFrames += 1;
    this.pump();
  }

  private popHighest(): { laneIdx: LaneIndex; frame: WaitingFrame<T> } | null {
    for (let i = 0; i < 4; i++) {
      if (this.lanes[i].length > 0) {
        return { laneIdx: i as LaneIndex, frame: this.lanes[i].shift()! };
      }
    }
    return null;
  }

  private pump(): void {
    const now = performance.now();
    while (this.queuedFrames > 0) {
      if (this.wireFreeAt > now + 0.5) {
        this.schedulePump(this.wireFreeAt - now);
        break;
      }
      const next = this.popHighest();
      if (!next) break;
      const { laneIdx, frame } = next;
      const serialMs = frame.kbps > 0 ? (frame.bytes * 8) / frame.kbps : 0;
      const txStart = Math.max(now, this.wireFreeAt);
      const txEnd = txStart + serialMs;
      this.wireFreeAt = txEnd;

      const jitter = frame.jitterMs > 0 ? Math.random() * frame.jitterMs : 0;
      const deliverAt = Math.max(txEnd + frame.oneWayMs + jitter, this.lastDeliverAt[laneIdx]);
      this.lastDeliverAt[laneIdx] = deliverAt;

      // Insert into `inFlight` sorted by `deliverAt`
      const entry: ScheduledFrame<T> = { deliverAt, bytes: frame.bytes, payload: frame.payload };
      let idx = this.inFlight.length;
      while (idx > 0 && this.inFlight[idx - 1].deliverAt > deliverAt) idx--;
      this.inFlight.splice(idx, 0, entry);
      this.scheduleDeliver();
    }
  }

  private schedulePump(delayMs: number): void {
    if (this.pumpTimer !== null) return;
    this.pumpTimer = globalThis.setTimeout(() => {
      this.pumpTimer = null;
      this.pump();
    }, Math.max(0, delayMs)) as unknown as number;
  }

  private scheduleDeliver(): void {
    if (this.deliverTimer !== null || this.inFlight.length === 0) return;
    const delay = Math.max(0, this.inFlight[0].deliverAt - performance.now());
    this.deliverTimer = globalThis.setTimeout(() => {
      this.deliverTimer = null;
      this.flushReady();
    }, delay) as unknown as number;
  }

  private flushReady(): void {
    const now = performance.now();
    while (this.inFlight.length > 0 && this.inFlight[0].deliverAt <= now + 0.5) {
      const item = this.inFlight.shift()!;
      this.queuedBytes -= item.bytes;
      this.queuedFrames -= 1;
      this.deliver(item.payload, item.bytes);
    }
    this.scheduleDeliver();
  }

  clear(): void {
    if (this.pumpTimer !== null) {
      clearTimeout(this.pumpTimer);
      this.pumpTimer = null;
    }
    if (this.deliverTimer !== null) {
      clearTimeout(this.deliverTimer);
      this.deliverTimer = null;
    }
    this.lanes[0].length = 0;
    this.lanes[1].length = 0;
    this.lanes[2].length = 0;
    this.lanes[3].length = 0;
    this.inFlight.length = 0;
    this.queuedBytes = 0;
    this.queuedFrames = 0;
    this.wireFreeAt = 0;
    this.lastDeliverAt = [0, 0, 0, 0];
  }

  flushNow(): void {
    if (this.pumpTimer !== null) {
      clearTimeout(this.pumpTimer);
      this.pumpTimer = null;
    }
    if (this.deliverTimer !== null) {
      clearTimeout(this.deliverTimer);
      this.deliverTimer = null;
    }
    this.wireFreeAt = 0;
    this.lastDeliverAt = [0, 0, 0, 0];
    while (this.inFlight.length > 0) {
      const item = this.inFlight.shift()!;
      this.queuedBytes -= item.bytes;
      this.queuedFrames -= 1;
      this.deliver(item.payload, item.bytes);
    }
    let next = this.popHighest();
    while (next) {
      this.queuedBytes -= next.frame.bytes;
      this.queuedFrames -= 1;
      this.deliver(next.frame.payload, next.frame.bytes);
      next = this.popHighest();
    }
  }

  stats(): { bytes: number; frames: number; drainMs: number } {
    const now = performance.now();
    const maxDeliver = Math.max(
      this.lastDeliverAt[0],
      this.lastDeliverAt[1],
      this.lastDeliverAt[2],
      this.lastDeliverAt[3],
    );
    return {
      bytes: Math.max(0, this.queuedBytes),
      frames: Math.max(0, this.queuedFrames),
      drainMs: Math.max(0, maxDeliver - now),
    };
  }
}

export class NetworkSimulator {
  private profile: NetProfile;
  private rxPipe: PriorityPipe<ArrayBuffer>;
  private txPipe: PriorityPipe<Uint8Array>;

  constructor(
    initialProfileId: string,
    onDeliverRx: (buf: ArrayBuffer, bytes: number) => void,
    onDeliverTx: (buf: Uint8Array, bytes: number) => void,
  ) {
    this.profile =
      NET_PROFILES.find((p) => p.id === initialProfileId) ?? NET_PROFILES[0];
    this.rxPipe = new PriorityPipe(onDeliverRx);
    this.txPipe = new PriorityPipe(onDeliverTx);
  }

  setProfile(profileId: string): NetProfile {
    this.profile = NET_PROFILES.find((p) => p.id === profileId) ?? NET_PROFILES[0];
    if (this.profile.rttMs <= 0 && this.profile.downlinkKbps <= 0) {
      this.rxPipe.flushNow();
      this.txPipe.flushNow();
    }
    return this.profile;
  }

  getProfile(): NetProfile {
    return this.profile;
  }

  enqueueRx(buf: ArrayBuffer): void {
    const msgType = buf.byteLength >= 4 ? new Uint8Array(buf, 3, 1)[0] : 0;
    const priority = rxPriorityForMsgType(msgType);
    this.rxPipe.enqueue(
      buf,
      buf.byteLength,
      priority,
      msgType,
      this.profile.rttMs * 0.5,
      this.profile.jitterMs,
      this.profile.downlinkKbps,
    );
  }

  enqueueTx(buf: Uint8Array): void {
    const msgType = buf.byteLength >= 4 ? buf[3] : 0;
    this.txPipe.enqueue(
      buf,
      buf.byteLength,
      0,
      msgType,
      this.profile.rttMs * 0.5,
      this.profile.jitterMs,
      this.profile.uplinkKbps,
    );
  }

  reset(): void {
    this.rxPipe.clear();
    this.txPipe.clear();
  }

  getStats(): NetSimStats {
    const rx = this.rxPipe.stats();
    const tx = this.txPipe.stats();
    return {
      profile: this.profile,
      rxQueuedBytes: rx.bytes,
      rxQueuedFrames: rx.frames,
      rxQueueDrainMs: rx.drainMs,
      txQueuedBytes: tx.bytes,
    };
  }
}
