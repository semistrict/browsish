// Off-thread image decoder: runs createImageBitmap in a dedicated Web Worker when executing on
// the browser main thread (so WebKit's PNG/JPEG decode never stalls frames), and falls back to
// direct createImageBitmap inside OffscreenWorker (where Chrome/Firefox already decode on a
// native thread pool) or when Worker creation is unavailable.

type DecodeRes =
  | { id: number; ok: true; bitmap: ImageBitmap }
  | { id: number; ok: false };

interface PendingDecode {
  resolve: (bitmap: ImageBitmap) => void;
  reject: (err: Error) => void;
}

export class OffThreadImageDecoder {
  private worker: Worker | null = null;
  private workerFailed = false;
  private nextId = 1;
  private readonly pending = new Map<number, PendingDecode>();
  private readonly useWorker: boolean;

  constructor(preferWorker: boolean) {
    this.useWorker =
      preferWorker &&
      typeof Worker === "function" &&
      typeof createImageBitmap === "function";
  }

  private ensureWorker(): Worker | null {
    if (!this.useWorker || this.workerFailed) return null;
    if (this.worker) return this.worker;
    try {
      const w = new Worker(new URL("./image_decode_worker.ts", import.meta.url), {
        type: "module",
      });
      w.addEventListener("message", (ev: MessageEvent<DecodeRes>) => {
        const msg = ev.data;
        const entry = this.pending.get(msg.id);
        if (!entry) {
          if (msg.ok) msg.bitmap.close();
          return;
        }
        this.pending.delete(msg.id);
        if (msg.ok) entry.resolve(msg.bitmap);
        else entry.reject(new Error("Image decode failed"));
      });
      w.addEventListener("error", () => {
        this.failWorker();
      });
      this.worker = w;
      return w;
    } catch {
      this.workerFailed = true;
      return null;
    }
  }

  private failWorker(): void {
    this.workerFailed = true;
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // ignore
      }
      this.worker = null;
    }
    for (const entry of this.pending.values()) {
      entry.reject(new Error("Image decode worker terminated"));
    }
    this.pending.clear();
  }

  decode(bytes: Uint8Array, mime: string): Promise<ImageBitmap> {
    const copy = new Uint8Array(bytes);
    const w = this.ensureWorker();
    if (!w) {
      return createImageBitmap(new Blob([copy], { type: mime }));
    }
    const id = this.nextId++;
    return new Promise<ImageBitmap>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        w.postMessage({ id, data: copy.buffer, mime }, [copy.buffer]);
      } catch {
        this.pending.delete(id);
        createImageBitmap(new Blob([bytes.slice()], { type: mime })).then(resolve, reject);
      }
    });
  }

  dispose(): void {
    this.failWorker();
  }
}
