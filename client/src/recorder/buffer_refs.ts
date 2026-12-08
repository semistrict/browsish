// Counts who holds each received frame (the mirror, a keyframe, the log), so the bytes a
// recording keeps alive are counted once however many parts of it hold a frame.

export class BufferRefs {
  private readonly counts = new Map<ArrayBuffer, number>();
  private total = 0;

  /** Bytes of the frames held at least once. */
  get bytes(): number {
    return this.total;
  }

  retain(buf: ArrayBuffer): void {
    const n = this.counts.get(buf) ?? 0;
    if (n === 0) this.total += buf.byteLength;
    this.counts.set(buf, n + 1);
  }

  release(buf: ArrayBuffer): void {
    const n = this.counts.get(buf);
    if (n === undefined) return;
    if (n > 1) {
      this.counts.set(buf, n - 1);
      return;
    }
    this.counts.delete(buf);
    this.total -= buf.byteLength;
  }

  clear(): void {
    this.counts.clear();
    this.total = 0;
  }
}
