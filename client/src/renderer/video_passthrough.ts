/**
 * Presentation-time queue and seek-discontinuity manager for compressed
 * passthrough WebCodecs video streams.
 *
 * Isolates frame ordering, backpressure (`maxInFlight`), and backward-seek
 * flushing from CanvasKit/WebGL rendering so the queue state machine is
 * directly unit-testable.
 */

export interface PassthroughFrame {
  readonly timestamp: number;
  close(): void;
}

export interface PassthroughPacket {
  isKeyframe: boolean;
  timestampUs: number;
  data: Uint8Array;
}

export interface ScheduledPresent {
  ptsUs: number;
  serverTimeMs: number;
  arrivalEpochMs: number;
}

export interface PassthroughDecoderLike {
  readonly state: string;
  readonly decodeQueueSize: number;
  configure(config: VideoDecoderConfig): void;
  decode(chunk: EncodedVideoChunk): void;
  flush(): Promise<void>;
  reset(): void;
  close(): void;
}

export const SEEK_BACKWARD_THRESHOLD_US = 250_000;
const PRESENT_SLACK_US = 8_000;
const MAX_PENDING_FRAMES = 6;
const MAX_ENCODED_QUEUE = 600;
const MAX_PENDING_PRESENTS = 240;

export class PassthroughVideoState<F extends PassthroughFrame = VideoFrame> {
  gotKeyframe = false;
  wantedPtsUs: number | null = null;
  hasPresented = false;
  pausedOffscreen = false;
  lastEncodedPtsUs: number | null = null;
  pendingFrames: F[] = [];
  encodedQueue: PassthroughPacket[] = [];
  pendingPresents: ScheduledPresent[] = [];

  readonly codec: string;
  readonly width: number;
  readonly height: number;
  readonly passthrough: boolean;
  readonly configSeq: number;
  readonly decoderConfig: VideoDecoderConfig;
  decoder: PassthroughDecoderLike;

  constructor(opts: {
    codec: string;
    width: number;
    height: number;
    passthrough: boolean;
    configSeq: number;
    decoderConfig: VideoDecoderConfig;
    decoder: PassthroughDecoderLike;
  }) {
    this.codec = opts.codec;
    this.width = opts.width;
    this.height = opts.height;
    this.passthrough = opts.passthrough;
    this.configSeq = opts.configSeq;
    this.decoderConfig = opts.decoderConfig;
    this.decoder = opts.decoder;
  }

  closeAllFrames(): void {
    for (const pf of this.pendingFrames) pf.close();
    this.pendingFrames.length = 0;
  }

  dispose(): void {
    this.closeAllFrames();
    this.encodedQueue.length = 0;
    this.pendingPresents.length = 0;
    if (this.decoder.state !== "closed") this.decoder.close();
  }

  /**
   * Flushes stale frames, packets, and scheduled presents when a same-codec
   * backward seek or loop jumps PTS earlier without re-sending ConfigureExternalVideo.
   */
  resetForBackwardSeek(newPtsUs: number, onKeyframeRequest?: () => void): void {
    this.closeAllFrames();
    this.encodedQueue.length = 0;
    this.pendingPresents = this.pendingPresents.filter(
      (p) => p.ptsUs <= newPtsUs + SEEK_BACKWARD_THRESHOLD_US * 2,
    );
    if (this.wantedPtsUs !== null && this.wantedPtsUs > newPtsUs + SEEK_BACKWARD_THRESHOLD_US * 2) {
      this.wantedPtsUs = null;
    }
    if (this.decoder.state === "configured") {
      try {
        this.decoder.reset();
        this.decoder.configure(this.decoderConfig);
      } catch {
        this.gotKeyframe = false;
        onKeyframeRequest?.();
      }
    }
  }

  /** Enqueues a compressed passthrough packet, detecting backward seek discontinuities. */
  enqueuePacket(pkt: PassthroughPacket, onKeyframeRequest?: () => void): boolean {
    if (
      pkt.isKeyframe &&
      this.lastEncodedPtsUs !== null &&
      pkt.timestampUs < this.lastEncodedPtsUs - SEEK_BACKWARD_THRESHOLD_US
    ) {
      this.resetForBackwardSeek(pkt.timestampUs, onKeyframeRequest);
    }
    this.lastEncodedPtsUs = pkt.timestampUs;
    this.encodedQueue.push(pkt);
    if (this.encodedQueue.length > MAX_ENCODED_QUEUE) {
      let lastKey = -1;
      for (let i = this.encodedQueue.length - 1; i >= 0; i--) {
        if (this.encodedQueue[i].isKeyframe) {
          lastKey = i;
          break;
        }
      }
      if (lastKey > 0) {
        this.encodedQueue.splice(0, lastKey);
      } else {
        this.encodedQueue.length = 0;
        this.gotKeyframe = false;
        onKeyframeRequest?.();
        return false;
      }
    }
    return true;
  }

  /** Queues a scheduled present, discarding stale pre-seek presents on backward jumps. */
  enqueuePresent(item: ScheduledPresent): void {
    if (
      this.pendingPresents.length > 0 &&
      item.ptsUs < this.pendingPresents[this.pendingPresents.length - 1].ptsUs - SEEK_BACKWARD_THRESHOLD_US
    ) {
      this.pendingPresents.length = 0;
    }
    this.pendingPresents.push(item);
    if (this.pendingPresents.length > MAX_PENDING_PRESENTS) {
      this.pendingPresents.shift();
    }
  }

  /** Accepts a decoded frame from VideoDecoder.output in ascending PTS order. */
  onDecodedFrame(frame: F, display: (f: F) => void, onKeyframeRequest?: () => void): void {
    if (!this.passthrough) {
      this.hasPresented = true;
      display(frame);
      return;
    }
    // Discard any stale frame leaking out from before a backward seek reset.
    const ts = frame.timestamp;
    if (this.lastEncodedPtsUs !== null && ts > this.lastEncodedPtsUs + SEEK_BACKWARD_THRESHOLD_US * 2) {
      frame.close();
      this.pump(onKeyframeRequest);
      return;
    }
    let insertAt = this.pendingFrames.length;
    while (insertAt > 0 && this.pendingFrames[insertAt - 1].timestamp > ts) {
      insertAt -= 1;
    }
    this.pendingFrames.splice(insertAt, 0, frame);
    // Keep the open VideoFrame ring small so hardware VideoDecoder surface pools
    // never stall waiting for close().
    while (this.pendingFrames.length > MAX_PENDING_FRAMES) {
      const evicted = this.pendingFrames.shift();
      if (!evicted) break;
      if (this.wantedPtsUs !== null && evicted.timestamp <= this.wantedPtsUs + PRESENT_SLACK_US) {
        this.hasPresented = true;
        if (evicted.timestamp + PRESENT_SLACK_US >= this.wantedPtsUs) this.wantedPtsUs = null;
        display(evicted);
      } else {
        evicted.close();
      }
    }
    if (this.wantedPtsUs !== null) {
      if (this.presentQueuedFrame(this.wantedPtsUs, display)) {
        this.wantedPtsUs = null;
      }
    } else if (!this.hasPresented) {
      const first = this.pendingFrames.shift();
      if (first) {
        this.hasPresented = true;
        display(first);
      }
    }
    this.pump(onKeyframeRequest);
  }

  /**
   * Presents the best decoded frame for `targetPtsUs`. Returns true when playback
   * has reached `targetPtsUs`. Evicts stale ahead-of-target frames if a backward
   * seek left the decoded ring blocked behind obsolete timestamps.
   */
  presentQueuedFrame(targetPtsUs: number, display: (f: F) => void): boolean {
    if (this.pendingFrames.length === 0) return false;

    let chosenIdx = -1;
    for (let i = 0; i < this.pendingFrames.length; i++) {
      if (this.pendingFrames[i].timestamp <= targetPtsUs + PRESENT_SLACK_US) {
        chosenIdx = i;
      } else {
        break;
      }
    }
    if (chosenIdx < 0) {
      const leadUs = this.pendingFrames[0].timestamp - targetPtsUs;
      if (leadUs > 0 && leadUs <= SEEK_BACKWARD_THRESHOLD_US) {
        chosenIdx = 0;
      } else {
        const seekKeyIdx = this.encodedQueue.findIndex(
          (q) => q.isKeyframe && q.timestampUs <= targetPtsUs + SEEK_BACKWARD_THRESHOLD_US,
        );
        if (leadUs > SEEK_BACKWARD_THRESHOLD_US && (seekKeyIdx >= 0 || this.pendingFrames.length >= 4)) {
          this.closeAllFrames();
          if (seekKeyIdx > 0) {
            this.encodedQueue.splice(0, seekKeyIdx);
          }
        }
        return false;
      }
    }

    for (let i = 0; i < chosenIdx; i++) {
      this.pendingFrames[i].close();
    }
    const chosen = this.pendingFrames[chosenIdx];
    this.pendingFrames.splice(0, chosenIdx + 1);
    this.hasPresented = true;
    const reached = chosen.timestamp + PRESENT_SLACK_US >= targetPtsUs;
    display(chosen);
    return reached;
  }

  /** Submits queued compressed packets to the decoder within the in-flight budget. */
  pump(onKeyframeRequest?: () => void): void {
    if (this.decoder.state !== "configured") return;
    const maxInFlight = this.wantedPtsUs !== null ? 5 : 4;
    while (
      this.encodedQueue.length > 0 &&
      this.pendingFrames.length + this.decoder.decodeQueueSize < maxInFlight
    ) {
      const next = this.encodedQueue.shift()!;
      try {
        this.decoder.decode(
          new EncodedVideoChunk({
            type: next.isKeyframe ? "key" : "delta",
            timestamp: next.timestampUs,
            data: next.data,
          }),
        );
      } catch {
        this.gotKeyframe = false;
        this.encodedQueue.length = 0;
        onKeyframeRequest?.();
        return;
      }
    }
  }
}
