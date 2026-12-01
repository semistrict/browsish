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

interface ScheduledFrame<T> {
  deliverAt: number;
  bytes: number;
  payload: T;
}

/**
 * Physically faithful FIFO pipe simulator:
 * - Serialization delay = (bytes * 8) / bps, serialized onto a single wire (causes real head-of-line blocking).
 * - Propagation delay = oneWayMs + jitter (clamped so FIFO order is preserved like TCP/WS).
 */
class FifoPipe<T> {
  private queue: Array<ScheduledFrame<T>> = [];
  private wireFreeAt = 0;
  private lastDeliverAt = 0;
  private timer: number | null = null;
  private queuedBytes = 0;

  constructor(private readonly deliver: (payload: T, bytes: number) => void) {}

  enqueue(payload: T, bytes: number, oneWayMs: number, jitterMs: number, kbps: number): void {
    if (oneWayMs <= 0 && kbps <= 0 && this.queue.length === 0) {
      this.deliver(payload, bytes);
      return;
    }

    const now = performance.now();
    const serialMs = kbps > 0 ? (bytes * 8) / kbps : 0;
    const txStart = Math.max(now, this.wireFreeAt);
    const txEnd = txStart + serialMs;
    this.wireFreeAt = txEnd;

    const jitter = jitterMs > 0 ? Math.random() * jitterMs : 0;
    const deliverAt = Math.max(txEnd + oneWayMs + jitter, this.lastDeliverAt);
    this.lastDeliverAt = deliverAt;

    this.queue.push({ deliverAt, bytes, payload });
    this.queuedBytes += bytes;
    this.scheduleNext();
  }

  private scheduleNext(): void {
    if (this.timer !== null || this.queue.length === 0) return;
    const delay = Math.max(0, this.queue[0].deliverAt - performance.now());
    this.timer = globalThis.setTimeout(() => {
      this.timer = null;
      this.flushReady();
    }, delay) as unknown as number;
  }

  private flushReady(): void {
    const now = performance.now();
    while (this.queue.length > 0 && this.queue[0].deliverAt <= now + 0.5) {
      const item = this.queue.shift()!;
      this.queuedBytes -= item.bytes;
      this.deliver(item.payload, item.bytes);
    }
    this.scheduleNext();
  }

  clear(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.wireFreeAt = 0;
    this.lastDeliverAt = 0;
  }

  stats(): { bytes: number; frames: number; drainMs: number } {
    const now = performance.now();
    return {
      bytes: this.queuedBytes,
      frames: this.queue.length,
      drainMs: Math.max(0, this.lastDeliverAt - now),
    };
  }
}

export class NetworkSimulator {
  private profile: NetProfile;
  private rxPipe: FifoPipe<ArrayBuffer>;
  private txPipe: FifoPipe<Uint8Array>;

  constructor(
    initialProfileId: string,
    onDeliverRx: (buf: ArrayBuffer, bytes: number) => void,
    onDeliverTx: (buf: Uint8Array, bytes: number) => void,
  ) {
    this.profile =
      NET_PROFILES.find((p) => p.id === initialProfileId) ?? NET_PROFILES[0];
    this.rxPipe = new FifoPipe(onDeliverRx);
    this.txPipe = new FifoPipe(onDeliverTx);
  }

  setProfile(profileId: string): NetProfile {
    this.profile = NET_PROFILES.find((p) => p.id === profileId) ?? NET_PROFILES[0];
    return this.profile;
  }

  getProfile(): NetProfile {
    return this.profile;
  }

  enqueueRx(buf: ArrayBuffer): void {
    this.rxPipe.enqueue(
      buf,
      buf.byteLength,
      this.profile.rttMs * 0.5,
      this.profile.jitterMs,
      this.profile.downlinkKbps,
    );
  }

  enqueueTx(buf: Uint8Array): void {
    this.txPipe.enqueue(
      buf,
      buf.byteLength,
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
