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

// Schedule consecutive samples on the device clock. When delivery stalls, the
// first late packet shifts the timeline by the shortfall. The rest of the burst
// then builds up exactly the reserve needed to cover another stall of that size.
// Only abandon a run once it would be almost a second behind live playback.
const STARTUP_SECONDS = 0.12;
const MAX_RESUME_SECONDS = 0.1;
const MAX_QUEUE_SECONDS = 0.96;

export class BvsAudioPlayer {
  private ctx: AudioContext | null = null;
  private decoders = new Map<number, AudioDecoder>();
  private timelines = new Map<number, { end: number; nextUs: number }>();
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

  private scheduleBuffer(streamId: number, buf: AudioBuffer, timestampUs: number): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const timeline = this.timelines.get(streamId);
    let scheduled = timeline?.end ?? now + STARTUP_SECONDS;
    if (timeline && scheduled < now) {
      // A new run after the sender's silence gate closed isn't network starvation.
      const continuous = Math.abs(timestampUs - timeline.nextUs) < 200_000;
      if (continuous) this.underruns++;
      // Don't turn a single late render quantum into a full restart. Leave
      // several quanta for the device, then scale the reserve with the miss.
      const reserve = Math.min(MAX_RESUME_SECONDS, Math.max(0.008, now - scheduled));
      scheduled = now + (continuous ? reserve : STARTUP_SECONDS);
    }
    if (scheduled - now > MAX_QUEUE_SECONDS) {
      // Stop any already-queued buffers for this stream before jumping the playhead
      // so old buffered audio never overlaps the freshly resynced stream.
      const queued = this.activeSources.get(streamId);
      if (queued) {
        this.discardedChunks += queued.size;
        for (const oldSrc of queued) {
          try {
            oldSrc.stop();
          } catch {
            // already stopped
          }
          try {
            oldSrc.disconnect();
          } catch {
            // ignore
          }
        }
        queued.clear();
      }
      scheduled = now + STARTUP_SECONDS;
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
    src.start(scheduled);
    this.timelines.set(streamId, {
      end: scheduled + buf.duration,
      nextUs: timestampUs + Math.round(buf.duration * 1_000_000),
    });
  }
}
