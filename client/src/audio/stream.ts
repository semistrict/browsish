import { decodeServerMessage } from "../bvs/codec";
import { NoStreamError, readFrameStream } from "../transport/frame_stream";
import { siblingStreamUrl } from "../transport/media_url";
import type { BvsAudioPlayer } from "./player";

/** Sound follows the page's session and tab scope, but never its video, image or render queues. */
export class AudioStream {
  private readonly url: string | null;
  private readonly player: BvsAudioPlayer;
  private readonly onAudio: () => void;
  private controller: AbortController | null = null;
  private retry: number | null = null;
  private delay = 250;

  constructor(wsUrl: string, player: BvsAudioPlayer, onAudio: () => void) {
    this.url = siblingStreamUrl(wsUrl, "media-stream", { lane: "audio" });
    this.player = player;
    this.onAudio = onAudio;
  }

  setConnected(connected: boolean): void {
    if (!connected) {
      this.controller?.abort();
      this.controller = null;
      this.delay = 250;
      if (this.retry !== null) window.clearTimeout(this.retry);
      this.retry = null;
      return;
    }
    if (this.url && !this.controller) void this.listen(this.url);
  }

  private async listen(url: string): Promise<void> {
    const ctrl = new AbortController();
    this.controller = ctrl;
    try {
      await readFrameStream(url, ctrl.signal, (frame) => {
        if (ctrl.signal.aborted) return;
        this.delay = 250;
        if (!frame.byteLength) return;
        const msg = decodeServerMessage(frame);
        if (msg.kind !== "AudioChunk") return;
        this.player.enqueue(
          msg.streamId,
          msg.codec,
          msg.sampleRate,
          msg.channels,
          msg.timestampUs,
          msg.data,
          msg.serverTimeUs,
        );
        this.onAudio();
      }, (response) => {
        // A server that ignored the lane parameters still sends inline audio.
        if (response.headers.get("x-browsish-lane") !== "audio") ctrl.abort();
      }, "high");
    } catch (error) {
      if (error instanceof NoStreamError && [401, 403, 404, 405].includes(error.status)) return;
    }
    // A broken audio connection need not interrupt the page or its video.
    if (!ctrl.signal.aborted) {
      ctrl.abort();
      this.retry = window.setTimeout(() => {
        this.retry = null;
        void this.listen(url);
      }, this.delay);
      this.delay = Math.min(5000, this.delay * 2);
    }
  }
}
