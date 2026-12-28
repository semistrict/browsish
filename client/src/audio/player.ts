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

// Keep interactive startup short. After losing a whole packet on an established
// stream, wait for a block of speech before resuming. A render-quantum slip
// alone shouldn't trigger that wait.
const STARTUP_SECONDS = 0.12;
const REBUFFER_SECONDS = 0.2;
const RECOVERY_TARGET_SECONDS = 0.4;
const MAX_RESERVE_SECONDS = 0.75;
const MAX_QUEUE_SECONDS = 0.96;
const MAX_RECOVERY_SECONDS = 1.4;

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
  private timelines = new Map<number, Timeline>();
  private activeSources = new Map<number, Set<AudioBufferSourceNode>>();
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
  private readonly roundTripMs: () => number;

  constructor(roundTripMs: () => number = () => 0) {
    this.roundTripMs = roundTripMs;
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
      this.scheduleBuffer(streamId, buf, Number(timestampUs));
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
        dec.decode(
          new EncodedAudioChunk({
            type: "key",
            timestamp: Number(timestampUs),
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
    this.scheduleBuffer(streamId, buf, ad.timestamp);
  }

  private discardQueue(streamId: number): void {
    const queued = this.activeSources.get(streamId);
    if (!queued) return;
    this.discardedChunks += queued.size;
    for (const source of queued) {
      source.stop();
      source.disconnect();
    }
    queued.clear();
  }

  private recoveryReserve(timeline: Timeline, missed: number, duration: number): number {
    if (missed < duration) return Math.max(0.008, missed);
    if (!timeline.established) return STARTUP_SECONDS;
    // A lost transfer can cost a round trip. After actual starvation,
    // cover that window once, crediting time already spent waiting.
    const target = Math.min(MAX_RESERVE_SECONDS, this.roundTripMs() / 1000);
    const remaining = target - STARTUP_SECONDS - timeline.shift - missed;
    return Math.max(REBUFFER_SECONDS, remaining);
  }

  private scheduleBuffer(streamId: number, buf: AudioBuffer, timestampUs: number): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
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
    if (scheduled - now > Math.min(MAX_QUEUE_SECONDS + shift, MAX_RECOVERY_SECONDS)) {
      shift = 0;
      this.discardQueue(streamId);
      scheduled = now + STARTUP_SECONDS;
    }
    // Pay back excess delay during pauses. Keep the first 80 ms intact,
    // then trim at most half of each silent packet until jitter fits again.
    let silence = 0;
    let duration = buf.duration;
    const excess = scheduled - now - RECOVERY_TARGET_SECONDS;
    if (continuous && excess > 0 && shift > 0 && isSilent(buf)) {
      silence = timeline.silence + buf.duration;
      if (timeline.silence >= 0.08) {
        const trim = Math.min(duration / 2, shift, excess);
        duration -= trim;
        shift -= trim;
      }
    }
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.ctx.destination);
    let set = this.activeSources.get(streamId);
    if (!set) {
      set = new Set();
      this.activeSources.set(streamId, set);
    }
    set.add(src);
    src.onended = () => {
      if (set?.delete(src)) this.chunksPlayed += 1;
      try {
        src.disconnect();
      } catch {
        // ignore
      }
    };
    src.start(scheduled, 0, duration);
    this.timelines.set(streamId, {
      end: scheduled + duration,
      silence,
      expectedArrival: expected + buf.duration,
      established: continuous,
      shift,
      nextUs: timestampUs + Math.round(buf.duration * 1_000_000),
    });
  }
}
