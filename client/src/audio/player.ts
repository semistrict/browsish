/// Low-latency WebAudio + WebCodecs Opus/PCM player for BVS AudioChunk streams.
export interface AudioStats {
  chunksReceived: number;
  chunksPlayed: number;
  underruns: number;
  discardedChunks: number;
  opusDecodedFrames: number;
  totalBytes: number;
  lastCodec: number;
  lastSampleRate: number;
  lastChannels: number;
  contextState: string;
}

export interface AudioSyncClock {
  active: boolean;
  hasServerClock: boolean;
  /** Epoch-anchored client speaker playout time (`timeOrigin + playWallMs`) minus `serverTimeMs`. */
  offsetMs: number;
  /** Current speaker playout delay in ms (fallback when `serverTimeUs === 0`). */
  delayMs: number;
  /** Epoch-ms after which audio is no longer actively playing out. */
  activeUntilEpochMs: number;
}

// Keep interactive startup short. After losing a whole packet on an established
// stream, wait for a block of speech before resuming. A render-quantum slip
// alone shouldn't trigger that wait.
const STARTUP_SECONDS = 0.12;
const REBUFFER_SECONDS = 0.2;
const RECOVERY_TARGET_SECONDS = 0.4;
const MAX_RESERVE_SECONDS = 0.75;
const MAX_HIGH_RTT_RESERVE_SECONDS = 1.25;
const MAX_QUEUE_SECONDS = 0.96;
const MAX_RECOVERY_SECONDS = 3.2;

type Queue = Map<AudioBufferSourceNode, { buffer: AudioBuffer; at: number; duration: number; rate: number }>;

interface Timeline {
  end: number;
  nextUs: number;
  expectedArrival: number;
  established: boolean;
  // Extra delay from buffering beyond the initial startup window.
  // This much of a catch-up burst is expected, subject to an absolute bound.
  shift: number;
  silence: number;
}

// Check every channel, including transients. Only shorten pauses whose
// entire packet is below -66 dBFS, never speed up the decoded speech.
function isSilent(buf: AudioBuffer): boolean {
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const samples = buf.getChannelData(c);
    for (let i = 0; i < samples.length; i++) {
      if (Math.abs(samples[i]) >= 0.0005) return false;
    }
  }
  return true;
}

export class BvsAudioPlayer {
  private ctx: AudioContext | null = null;
  private decoders = new Map<number, AudioDecoder>();
  private pendingServerTimes = new Map<number, Map<number, number>>();
  private timelines = new Map<number, Timeline>();
  private activeSources = new Map<number, Queue>();
  private chunksReceived = 0;
  private chunksPlayed = 0;
  private underruns = 0;
  private discardedChunks = 0;
  private opusDecodedFrames = 0;
  private totalBytes = 0;
  private lastCodec = -1;
  private lastSampleRate = 0;
  private lastChannels = 0;
  private lastChunkAtMs = Number.NEGATIVE_INFINITY;

  // Keep a decaying peak across clips on this viewer. The next stream
  // shouldn't have to underrun to rediscover the same bursty connection.
  private peakDelay = 0;
  private peakAt = 0;
  private hasServerOffset = false;
  private syncOffsetMs = 0;
  private syncDelayMs = 0;
  private syncActiveUntilEpochMs = 0;
  private lastSyncSentMs = Number.NEGATIVE_INFINITY;
  private lastSyncSentOffsetMs = Number.NaN;
  private readonly roundTripMs: () => number;
  private readonly onSyncChange?: (clock: AudioSyncClock) => void;

  constructor(
    roundTripMs: () => number = () => 0,
    onSyncChange?: (clock: AudioSyncClock) => void,
  ) {
    this.roundTripMs = roundTripMs;
    this.onSyncChange = onSyncChange;
  }

  getSyncClock(): AudioSyncClock {
    const nowEpochMs = performance.timeOrigin + performance.now();
    return {
      active: this.ctx?.state === "running" && nowEpochMs <= this.syncActiveUntilEpochMs,
      hasServerClock: this.hasServerOffset,
      offsetMs: this.syncOffsetMs,
      delayMs: this.syncDelayMs,
      activeUntilEpochMs: this.syncActiveUntilEpochMs,
    };
  }

  getStats(): AudioStats {
    return {
      chunksReceived: this.chunksReceived,
      chunksPlayed: this.chunksPlayed,
      underruns: this.underruns,
      discardedChunks: this.discardedChunks,
      opusDecodedFrames: this.opusDecodedFrames,
      totalBytes: this.totalBytes,
      lastCodec: this.lastCodec,
      lastSampleRate: this.lastSampleRate,
      lastChannels: this.lastChannels,
      contextState: this.ctx?.state ?? "uninitialized",
    };
  }

  /** Whether the browser streamed audio in the last few seconds and it is being played. */
  isAudible(): boolean {
    return this.ctx?.state === "running" && performance.now() - this.lastChunkAtMs < 5000;
  }

  unlock(): void {
    if (!this.ctx && typeof AudioContext === "function") {
      this.ctx = new AudioContext({ latencyHint: "interactive" });
    }
    if (this.ctx && this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
  }

  enqueue(
    streamId: number,
    codec: number,
    sampleRate: number,
    channels: number,
    timestampUs: bigint,
    data: Uint8Array,
    serverTimeUs: bigint = 0n,
  ): void {
    if (data.byteLength === 0) return;
    this.lastChunkAtMs = performance.now();
    this.chunksReceived += 1;
    this.totalBytes += data.byteLength;
    this.lastCodec = codec;
    this.lastSampleRate = sampleRate;
    this.lastChannels = channels;

    if (!this.ctx || this.ctx.state !== "running") return;

    if (codec === 0) {
      // Interleaved Float32 PCM
      const ch = Math.max(1, channels);
      const floats = new Float32Array(data.buffer, data.byteOffset, Math.floor(data.byteLength / 4));
      const frameCount = Math.floor(floats.length / ch);
      if (frameCount <= 0) return;
      const buf = this.ctx.createBuffer(ch, frameCount, sampleRate || this.ctx.sampleRate);
      for (let c = 0; c < ch; c++) {
        const out = buf.getChannelData(c);
        for (let i = 0; i < frameCount; i++) {
          out[i] = floats[i * ch + c];
        }
      }
      this.scheduleBuffer(streamId, buf, Number(timestampUs), Number(serverTimeUs));
      return;
    }

    if (codec === 1 && typeof AudioDecoder === "function") {
      // Opus packet decoded via WebCodecs AudioDecoder
      let dec = this.decoders.get(streamId);
      if (!dec || dec.state === "closed") {
        dec = new AudioDecoder({
          output: (audioData) => {
            try {
              this.opusDecodedFrames += 1;
              this.scheduleAudioData(streamId, audioData);
            } finally {
              audioData.close();
            }
          },
          error: () => {},
        });
        dec.configure({
          codec: "opus",
          sampleRate: sampleRate || 48000,
          numberOfChannels: Math.max(1, channels || 2),
        });
        this.decoders.set(streamId, dec);
      }
      if (dec.state === "configured") {
        const tsNum = Number(timestampUs);
        if (serverTimeUs > 0n) {
          let map = this.pendingServerTimes.get(streamId);
          if (!map) {
            map = new Map();
            this.pendingServerTimes.set(streamId, map);
          }
          map.set(tsNum, Number(serverTimeUs));
          if (map.size > 128) {
            const oldest = map.keys().next().value;
            if (oldest !== undefined) map.delete(oldest);
          }
        }
        dec.decode(
          new EncodedAudioChunk({
            type: "key",
            timestamp: tsNum,
            data,
          }),
        );
      }
    }
  }

  private scheduleAudioData(streamId: number, ad: AudioData): void {
    if (!this.ctx || ad.numberOfFrames <= 0) return;
    const ch = ad.numberOfChannels;
    const buf = this.ctx.createBuffer(ch, ad.numberOfFrames, ad.sampleRate);
    for (let c = 0; c < ch; c++) {
      ad.copyTo(buf.getChannelData(c), { planeIndex: c, format: "f32-planar" });
    }
    const map = this.pendingServerTimes.get(streamId);
    const serverTimeUs = map?.get(ad.timestamp) ?? 0;
    map?.delete(ad.timestamp);
    this.scheduleBuffer(streamId, buf, ad.timestamp, serverTimeUs);
  }

  private play(
    ctx: AudioContext,
    queue: Queue,
    buffer: AudioBuffer,
    at: number,
    duration: number,
    rate = 1,
  ): number {
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    let appliedRate = 1;
    if (rate !== 1 && source.playbackRate && typeof source.playbackRate.value === "number") {
      source.playbackRate.value = rate;
      appliedRate = rate;
    }
    source.connect(ctx.destination);
    queue.set(source, { buffer, at, duration, rate: appliedRate });
    source.onended = () => {
      if (queue.delete(source)) this.chunksPlayed++;
      source.disconnect();
    };
    source.start(at, 0, duration);
    return duration / appliedRate;
  }

  // Web Audio sources are single-use. If a whole burst arrives while we
  // are still waiting to resume, move it earlier as a unit. Never restart
  // sound that's already playing, or move it across a previous packet.
  private reclaimWait(ctx: AudioContext, queue: Queue, shift: number): number {
    const pending = [...queue.values()];
    const first = pending[0];
    if (!first) return 0;
    const advance = Math.min(shift, first.at - ctx.currentTime - STARTUP_SECONDS);
    if (advance <= 0) return 0;
    this.stopQueue(queue);
    for (const { buffer, at, duration, rate } of pending) {
      this.play(ctx, queue, buffer, at - advance, duration, rate);
    }
    return advance;
  }

  private stopQueue(queue: Queue): void {
    for (const source of queue.keys()) {
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    queue.clear();
  }

  private recoveryReserve(timeline: Timeline, missed: number, duration: number): number {
    if (missed < duration) return Math.max(0.008, missed);
    if (!timeline.established) return STARTUP_SECONDS;
    // A lost transfer can cost a round trip. After actual starvation,
    // cover that window once, crediting time already spent waiting.
    // On extreme high-RTT links (> 750 ms) that just suffered a long stall,
    // allow the reserve to reach up to one RTT (capped at 1.25 s) so the next
    // loss doesn't immediately underrun again.
    const rttSeconds = this.roundTripMs() / 1000;
    const cap = missed >= MAX_RESERVE_SECONDS ? MAX_HIGH_RTT_RESERVE_SECONDS : MAX_RESERVE_SECONDS;
    const target = Math.min(cap, rttSeconds);
    const remaining = target - STARTUP_SECONDS - timeline.shift - missed;
    return Math.max(REBUFFER_SECONDS, remaining);
  }

  private scheduleBuffer(
    streamId: number,
    buf: AudioBuffer,
    timestampUs: number,
    serverTimeUs = 0,
  ): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    let queue = this.activeSources.get(streamId);
    if (!queue) {
      queue = new Map();
      this.activeSources.set(streamId, queue);
    }
    const timeline = this.timelines.get(streamId);
    const continuous = timeline !== undefined && Math.abs(timestampUs - timeline.nextUs) < 200_000;
    // Compare arrivals with the sample clock anchored at the earliest
    // delivery. Credit skipped sender time and forget 10 ms per second.
    const expected = continuous
      ? Math.min(now, timeline.expectedArrival + (timestampUs - timeline.nextUs) / 1_000_000)
      : now;
    const delay = Math.min(MAX_RESERVE_SECONDS, now - expected + buf.duration);
    const recent = this.peakDelay - (now - this.peakAt) * 0.01;
    if (delay > recent) {
      this.peakDelay = delay;
      this.peakAt = now;
    }
    const startup = Math.max(STARTUP_SECONDS, recent);
    let scheduled = timeline?.end ?? now + startup;
    let shift = continuous ? timeline.shift : startup - STARTUP_SECONDS;
    if (scheduled < now) {
      const missed = now - scheduled;
      if (continuous) {
        this.underruns++;
        const reserve = this.recoveryReserve(timeline, missed, buf.duration);
        shift += missed + reserve;
        scheduled = now + reserve;
      } else {
        // A new run after the sender's silence gate closed.
        scheduled = now + startup;
      }
    }
    // The stall itself isn't a backlog. Only resync if the sender outruns
    // real time or the total delay would become excessive.
    const rttSeconds = this.roundTripMs() / 1000;
    const queueCeiling = Math.min(
      Math.max(MAX_QUEUE_SECONDS + shift, rttSeconds * 2),
      MAX_RECOVERY_SECONDS,
    );
    if (scheduled - now > Math.min(queueCeiling, 1.4) && shift > 0) {
      const advance = this.reclaimWait(this.ctx, queue, shift);
      scheduled -= advance;
      shift -= advance;
    }
    if (scheduled - now > queueCeiling) {
      // Keep the measured jitter reserve on resync instead of dropping back to
      // bare startup, which would immediately underrun again on a high-RTT link.
      shift = Math.max(0, startup - STARTUP_SECONDS);
      this.discardedChunks += queue.size;
      this.stopQueue(queue);
      scheduled = now + startup;
    }
    // Pay back excess delay during pauses. Keep the first 80 ms intact,
    // then trim at most half of each silent packet until jitter fits again.
    let silence = 0;
    let duration = buf.duration;
    let rate = 1;
    const targetLead = Math.max(
      RECOVERY_TARGET_SECONDS,
      Math.min(this.roundTripMs() / 1000, MAX_RESERVE_SECONDS),
    );
    const excess = scheduled - now - targetLead;
    if (continuous && excess > 0 && shift > 0 && isSilent(buf)) {
      silence = timeline.silence + buf.duration;
      if (timeline.silence >= 0.08) {
        const trim = Math.min(duration / 2, shift, excess);
        duration -= trim;
        shift -= trim;
      }
    } else if (continuous && excess > 0.25 && shift > 0) {
      // Continuous speech or music rarely contains pure digital silence. Gently
      // speed up playout by 3-5% (imperceptible) to drain excess lag smoothly
      // without cutting a single sample.
      rate = excess > 0.35 ? 1.05 : 1.03;
    }
    const playDuration = this.play(this.ctx, queue, buf, scheduled, duration, rate);
    if (playDuration < duration) {
      shift = Math.max(0, shift - (duration - playDuration));
    }
    this.timelines.set(streamId, {
      end: scheduled + playDuration,
      silence,
      expectedArrival: expected + buf.duration,
      established: continuous,
      shift,
      nextUs: timestampUs + Math.round(buf.duration * 1_000_000),
    });

    if (this.onSyncChange) {
      const wallNowMs = performance.now();
      const wallEpochMs = performance.timeOrigin + wallNowMs;
      const outputLatency =
        (typeof this.ctx.outputLatency === "number" && this.ctx.outputLatency > 0
          ? this.ctx.outputLatency
          : typeof this.ctx.baseLatency === "number" && this.ctx.baseLatency > 0
            ? this.ctx.baseLatency
            : 0);
      const leadSec = Math.max(0, scheduled - now) + outputLatency;
      const playEpochMs = wallEpochMs + leadSec * 1000;
      const delayMs = leadSec * 1000;
      if (serverTimeUs > 0) {
        const sampleOffset = playEpochMs - serverTimeUs / 1000;
        if (!this.hasServerOffset || Math.abs(sampleOffset - this.syncOffsetMs) > 40) {
          this.syncOffsetMs = sampleOffset;
          this.hasServerOffset = true;
        } else {
          this.syncOffsetMs += (sampleOffset - this.syncOffsetMs) * 0.25;
        }
      }
      this.syncDelayMs = delayMs;
      this.syncActiveUntilEpochMs = wallEpochMs + Math.max(0, scheduled + playDuration - now) * 1000 + 600;
      const jumped =
        Number.isNaN(this.lastSyncSentOffsetMs) ||
        Math.abs(this.syncOffsetMs - this.lastSyncSentOffsetMs) > 15;
      if (jumped || wallNowMs - this.lastSyncSentMs >= 50) {
        this.lastSyncSentMs = wallNowMs;
        this.lastSyncSentOffsetMs = this.syncOffsetMs;
        this.onSyncChange({
          active: true,
          hasServerClock: this.hasServerOffset,
          offsetMs: this.syncOffsetMs,
          delayMs: this.syncDelayMs,
          activeUntilEpochMs: this.syncActiveUntilEpochMs,
        });
      }
    }
  }
}
