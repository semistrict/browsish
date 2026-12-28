/// Low-latency WebAudio + WebCodecs Opus/PCM player for BVS AudioChunk streams.
export interface AudioStats {
  chunksReceived: number;
  chunksPlayed: number;
  opusDecodedFrames: number;
  totalBytes: number;
  lastCodec: number;
  lastSampleRate: number;
  lastChannels: number;
  contextState: string;
}

// Six Opus packets of headroom absorb bursts behind a large video frame. Spend that
// headroom as needed, instead of reapplying the startup delay to each packet.
const STARTUP_SECONDS = 0.12;
const MAX_QUEUE_SECONDS = 0.4;

export class BvsAudioPlayer {
  private ctx: AudioContext | null = null;
  private decoders = new Map<number, AudioDecoder>();
  private nextPlayTime = new Map<number, number>();
  private activeSources = new Map<number, Set<AudioBufferSourceNode>>();
  private chunksReceived = 0;
  private chunksPlayed = 0;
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
      this.scheduleBuffer(streamId, buf);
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
    this.scheduleBuffer(streamId, buf);
  }

  private scheduleBuffer(streamId: number, buf: AudioBuffer): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const next = this.nextPlayTime.get(streamId);
    let scheduled = next === undefined || next < now ? now + STARTUP_SECONDS : next;
    if (scheduled - now > MAX_QUEUE_SECONDS) {
      // Stop any already-queued buffers for this stream before jumping the playhead
      // so old buffered audio never overlaps the freshly resynced stream.
      const queued = this.activeSources.get(streamId);
      if (queued) {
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
      set?.delete(src);
      try {
        src.disconnect();
      } catch {
        // ignore
      }
    };
    src.start(scheduled);
    this.nextPlayTime.set(streamId, scheduled + buf.duration);
    this.chunksPlayed += 1;
  }
}
