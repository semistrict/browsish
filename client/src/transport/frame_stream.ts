// Streamed HTTP responses of BVS frames: what does not travel on the WebSocket, so that it holds
// nothing there up (`/media-stream`, `/image-stream`).

const MAX_FRAME_BYTES = 16 * 1024 * 1024;

/** The server answered, but not with a stream. */
export class NoStreamError extends Error {
  readonly status: number;

  constructor(url: string, status: number) {
    super(`${new URL(url).pathname}: HTTP ${status}`);
    this.status = status;
  }
}

/**
 * Reads the `[len: u32 LE][frame]`s at `url` until the server ends the stream. `onFrame` gets an
 * empty frame when the server only says that the stream is alive.
 */
export async function readFrameStream(
  url: string,
  signal: AbortSignal,
  onFrame: (frame: ArrayBuffer) => void,
  onResponse?: (response: Response) => void,
  priority: RequestPriority = "auto",
): Promise<void> {
  const res = await fetch(url, { cache: "no-store", credentials: "same-origin", signal, priority });
  if (!res.ok || !res.body) throw new NoStreamError(url, res.status);
  onResponse?.(res);
  const reader = res.body.getReader();
  const header = new Uint8Array(4);
  let headerFill = 0;
  let frame: Uint8Array<ArrayBuffer> | null = null;
  let frameFill = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      let at = 0;
      while (at < value.length) {
        if (!frame) {
          const part = value.subarray(at, at + header.length - headerFill);
          header.set(part, headerFill);
          headerFill += part.length;
          at += part.length;
          if (headerFill < header.length) break;
          const length = new DataView(header.buffer).getUint32(0, true);
          if (length > MAX_FRAME_BYTES) throw new RangeError(`Streamed frame too large: ${length}`);
          headerFill = 0;
          frame = new Uint8Array(length);
          frameFill = 0;
        }
        const part = value.subarray(at, at + frame.length - frameFill);
        frame.set(part, frameFill);
        frameFill += part.length;
        at += part.length;
        if (frameFill < frame.length) break;
        const whole = frame.buffer;
        frame = null;
        onFrame(whole);
      }
    }
  } finally {
    reader.releaseLock();
  }
}
