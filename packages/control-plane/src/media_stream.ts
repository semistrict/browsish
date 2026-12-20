// Adaptive last-mile HTTP/3 media stream transformer for Cloudflare Edge Workers.
//
// Reads length-prefixed `[len:u32 LE][bvs_envelope]` media frames from the fast
// Container -> DO -> Edge Worker backbone and feeds them into a backpressure-driven
// ReadableStream served over HTTP/3 (QUIC) to the user's browser.
//
// When the user's last-mile connection lags behind the container, the Edge Worker
// sheds video cleanly in O(1) by inspecting BVS header byte 3 (msg_type) and
// byte 5 (media_flags) without decompressing or parsing payloads:
//   - Level 1 (mild lag):     drop temporal_layer >= 2 discardable frames (60 -> 30 fps)
//   - Level 2 (moderate lag): drop temporal_layer >= 1 discardable frames (30 -> 15 fps)
//   - Level 3 (severe lag):   evict stale delta frames and wait for next keyframe
// ConfigureExternalVideo and AudioChunk are preserved so decoding and audio stay intact.

const BVS_HEADER_LEN = 10;
const MSG_UPDATE_EXTERNAL_TEXTURE = 0x0b;
const MSG_AUDIO_CHUNK = 0x0c;
const MSG_CONFIGURE_EXTERNAL_VIDEO = 0x14;
const MSG_PRESENT_EXTERNAL_TEXTURE = 0x15;

const MEDIA_FLAG_TEMPORAL_MASK = 0x03;
const MEDIA_FLAG_KEYFRAME = 1 << 2;
const MEDIA_FLAG_PASSTHROUGH = 1 << 3;
const MEDIA_FLAG_DISCARDABLE = 1 << 4;

const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_QUEUED_AUDIO = 64;

export interface AdaptiveMediaOptions {
  softQueueFrames?: number;
  medQueueFrames?: number;
  hardQueueFrames?: number;
  passthroughHardFrames?: number;
  softQueueBytes?: number;
  medQueueBytes?: number;
  hardQueueBytes?: number;
  passthroughHardBytes?: number;
  onStats?: (stats: AdaptiveMediaStats) => void;
}

export interface AdaptiveMediaStats {
  forwardedFrames: number;
  droppedLayer2: number;
  droppedLayer1: number;
  droppedDelta: number;
  coalescedPresents: number;
}

interface QueuedFrame {
  wire: Uint8Array;
  msgType: number;
  mediaFlags: number;
  surfaceIdKey: string | null;
}

function readSurfaceIdKey(envelope: Uint8Array): string | null {
  if (envelope.byteLength < BVS_HEADER_LEN + 8) return null;
  const dv = new DataView(envelope.buffer, envelope.byteOffset + BVS_HEADER_LEN, 8);
  return `${dv.getUint32(0, true)}:${dv.getUint32(4, true)}`;
}

export function createAdaptiveMediaStream(
  upstream: ReadableStream<Uint8Array>,
  opts: AdaptiveMediaOptions = {},
): ReadableStream<Uint8Array> {
  const softFrames = opts.softQueueFrames ?? 12;
  const medFrames = opts.medQueueFrames ?? 24;
  const hardFrames = opts.hardQueueFrames ?? 48;
  const passthroughHardFrames = opts.passthroughHardFrames ?? 300;
  const softBytes = opts.softQueueBytes ?? 256 * 1024;
  const medBytes = opts.medQueueBytes ?? 512 * 1024;
  const hardBytes = opts.hardQueueBytes ?? 1024 * 1024;
  const passthroughHardBytes = opts.passthroughHardBytes ?? 8 * 1024 * 1024;

  const stats: AdaptiveMediaStats = {
    forwardedFrames: 0,
    droppedLayer2: 0,
    droppedLayer1: 0,
    droppedDelta: 0,
    coalescedPresents: 0,
  };

  const queue: QueuedFrame[] = [];
  let queuedBytes = 0;
  let queuedVideoFrames = 0;
  let queuedVideoBytes = 0;
  let queuedAudio = 0;
  // Per-surface keyframe gating after severe congestion so we never feed broken deltas.
  const awaitingKeyframe = new Set<string>();
  let downstreamCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  let upstreamDone = false;
  let closed = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  const dropQueueItemAt = (idx: number) => {
    const [removed] = queue.splice(idx, 1);
    if (!removed) return;
    queuedBytes -= removed.wire.byteLength;
    if (removed.msgType === MSG_AUDIO_CHUNK) queuedAudio -= 1;
    if (removed.msgType === MSG_UPDATE_EXTERNAL_TEXTURE) {
      queuedVideoFrames -= 1;
      queuedVideoBytes -= removed.wire.byteLength;
    }
  };

  const flushDownstream = () => {
    if (!downstreamCtrl || closed) return;
    while (queue.length > 0 && (downstreamCtrl.desiredSize ?? 0) > 0) {
      const next = queue.shift()!;
      queuedBytes -= next.wire.byteLength;
      if (next.msgType === MSG_AUDIO_CHUNK) queuedAudio -= 1;
      if (next.msgType === MSG_UPDATE_EXTERNAL_TEXTURE) {
        queuedVideoFrames -= 1;
        queuedVideoBytes -= next.wire.byteLength;
      }
      try {
        downstreamCtrl.enqueue(next.wire);
        stats.forwardedFrames += 1;
      } catch {
        closed = true;
        return;
      }
    }
    if (upstreamDone && queue.length === 0 && !closed) {
      closed = true;
      opts.onStats?.(stats);
      try {
        downstreamCtrl.close();
      } catch {
        // already closed
      }
    }
  };

  const enqueueFrame = (wire: Uint8Array, envelope: Uint8Array) => {
    if (closed) return;

    // 0-byte keepalive packet: forward only when queue is empty.
    if (envelope.byteLength === 0) {
      if (queue.length === 0) {
        queue.push({ wire, msgType: 0, mediaFlags: 0, surfaceIdKey: null });
        queuedBytes += wire.byteLength;
        flushDownstream();
      }
      return;
    }

    const msgType = envelope.byteLength >= BVS_HEADER_LEN ? envelope[3] : 0;
    const mediaFlags = envelope.byteLength >= BVS_HEADER_LEN ? envelope[5] : 0;
    const surfaceKey =
      msgType === MSG_UPDATE_EXTERNAL_TEXTURE ||
      msgType === MSG_CONFIGURE_EXTERNAL_VIDEO ||
      msgType === MSG_PRESENT_EXTERNAL_TEXTURE
        ? readSurfaceIdKey(envelope)
        : null;

    if (msgType === MSG_CONFIGURE_EXTERNAL_VIDEO) {
      // Never drop video decoder configs; clear any stale keyframe gate on reconfigure.
      if (surfaceKey) awaitingKeyframe.delete(surfaceKey);
      queue.push({ wire, msgType, mediaFlags, surfaceIdKey: surfaceKey });
      queuedBytes += wire.byteLength;
      flushDownstream();
      return;
    }

    if (msgType === MSG_AUDIO_CHUNK) {
      if (queuedAudio >= MAX_QUEUED_AUDIO) {
        const oldestAudioIdx = queue.findIndex((f) => f.msgType === MSG_AUDIO_CHUNK);
        if (oldestAudioIdx >= 0) dropQueueItemAt(oldestAudioIdx);
      }
      queue.push({ wire, msgType, mediaFlags, surfaceIdKey: null });
      queuedBytes += wire.byteLength;
      queuedAudio += 1;
      flushDownstream();
      return;
    }

    if (msgType === MSG_PRESENT_EXTERNAL_TEXTURE && surfaceKey) {
      // Coalesce back-to-back queued present ticks for the same surface.
      for (let i = queue.length - 1; i >= 0; i--) {
        if (
          queue[i].msgType === MSG_PRESENT_EXTERNAL_TEXTURE &&
          queue[i].surfaceIdKey === surfaceKey
        ) {
          dropQueueItemAt(i);
          stats.coalescedPresents += 1;
          break;
        }
      }
      queue.push({ wire, msgType, mediaFlags, surfaceIdKey: surfaceKey });
      queuedBytes += wire.byteLength;
      flushDownstream();
      return;
    }

    if (msgType === MSG_UPDATE_EXTERNAL_TEXTURE) {
      const temporalLayer = mediaFlags & MEDIA_FLAG_TEMPORAL_MASK;
      const isKeyframe = (mediaFlags & MEDIA_FLAG_KEYFRAME) !== 0;
      const isPassthrough = (mediaFlags & MEDIA_FLAG_PASSTHROUGH) !== 0;
      const isDiscardable = (mediaFlags & MEDIA_FLAG_DISCARDABLE) !== 0;
      const gateKey = surfaceKey ?? "default";

      if (awaitingKeyframe.has(gateKey)) {
        if (!isKeyframe) {
          stats.droppedDelta += 1;
          return;
        }
        awaitingKeyframe.delete(gateKey);
      }

      // Passthrough MSE streams (e.g. YouTube AV1/VP9) have 5-10s GOPs, so only
      // trigger keyframe-gating under extreme backlog; never drop mid-GOP on a
      // normal GOP replay burst or transient jitter.
      const effHardFrames = isPassthrough ? passthroughHardFrames : hardFrames;
      const effHardBytes = isPassthrough ? passthroughHardBytes : hardBytes;
      const hardCongested =
        queuedVideoFrames >= effHardFrames || queuedVideoBytes >= effHardBytes;
      const medCongested =
        queuedVideoFrames >= medFrames || queuedVideoBytes >= medBytes;
      const softCongested =
        queuedVideoFrames >= softFrames || queuedVideoBytes >= softBytes;

      if (hardCongested) {
        if (isKeyframe) {
          for (let i = queue.length - 1; i >= 0; i--) {
            if (
              queue[i].msgType === MSG_UPDATE_EXTERNAL_TEXTURE &&
              (queue[i].surfaceIdKey ?? "default") === gateKey
            ) {
              dropQueueItemAt(i);
              stats.droppedDelta += 1;
            }
          }
        } else {
          awaitingKeyframe.add(gateKey);
          stats.droppedDelta += 1;
          return;
        }
      } else if (medCongested && isDiscardable && temporalLayer >= 1) {
        if (temporalLayer >= 2) stats.droppedLayer2 += 1;
        else stats.droppedLayer1 += 1;
        return;
      } else if (softCongested && isDiscardable && temporalLayer >= 2) {
        stats.droppedLayer2 += 1;
        return;
      }
    }

    queue.push({ wire, msgType, mediaFlags, surfaceIdKey: surfaceKey });
    queuedBytes += wire.byteLength;
    if (msgType === MSG_UPDATE_EXTERNAL_TEXTURE) {
      queuedVideoFrames += 1;
      queuedVideoBytes += wire.byteLength;
    }
    flushDownstream();
  };

  const pumpUpstream = async () => {
    reader = upstream.getReader();
    let carry = new Uint8Array(0);
    try {
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        let buf: Uint8Array;
        if (carry.byteLength === 0) {
          buf = value;
        } else {
          buf = new Uint8Array(carry.byteLength + value.byteLength);
          buf.set(carry, 0);
          buf.set(value, carry.byteLength);
        }

        let offset = 0;
        while (offset + 4 <= buf.byteLength) {
          const dv = new DataView(buf.buffer, buf.byteOffset + offset, 4);
          const frameLen = dv.getUint32(0, true);
          if (frameLen > MAX_FRAME_BYTES) {
            throw new Error(`media stream frame too large: ${frameLen}`);
          }
          const totalLen = 4 + frameLen;
          if (offset + totalLen > buf.byteLength) break;

          const wire = buf.slice(offset, offset + totalLen);
          const envelope = wire.subarray(4);
          enqueueFrame(wire, envelope);
          offset += totalLen;
        }

        carry = offset < buf.byteLength ? buf.slice(offset) : new Uint8Array(0);
      }
      upstreamDone = true;
      flushDownstream();
    } catch (err) {
      if (!closed) {
        closed = true;
        opts.onStats?.(stats);
        try {
          downstreamCtrl?.error(err);
        } catch {
          // ignore
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  };

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        downstreamCtrl = controller;
        void pumpUpstream();
      },
      pull() {
        flushDownstream();
      },
      cancel() {
        closed = true;
        queue.length = 0;
        queuedBytes = 0;
        queuedVideoFrames = 0;
        queuedVideoBytes = 0;
        opts.onStats?.(stats);
        void reader?.cancel().catch(() => {});
      },
    },
    new CountQueuingStrategy({ highWaterMark: 4 }),
  );
}
