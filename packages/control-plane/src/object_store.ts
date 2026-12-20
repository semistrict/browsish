// Platform-neutral object storage interface satisfied structurally by Cloudflare R2Bucket
// and implemented for Google Cloud Storage in deploy/gcp/.

export type ObjectRange =
  | { offset?: number; length?: number }
  | { suffix: number };

export interface ObjectHead {
  readonly key: string;
  readonly size: number;
  readonly httpEtag?: string;
  readonly httpMetadata?: {
    readonly contentType?: string;
  };
  readonly customMetadata?: Record<string, string>;
}

export interface ObjectBody extends ObjectHead {
  readonly body: ReadableStream<Uint8Array> | null;
  readonly range?: ObjectRange;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
}

export interface ObjectGetOptions {
  range?: Headers | ObjectRange;
}

export interface ObjectPutOptions {
  httpMetadata?: {
    contentType?: string;
  };
  customMetadata?: Record<string, string>;
}

export interface ObjectListOptions {
  prefix?: string;
  limit?: number;
  cursor?: string;
  startAfter?: string;
  include?: ("httpMetadata" | "customMetadata")[];
}

export interface ObjectListResult {
  readonly objects: readonly ObjectHead[];
  readonly truncated: boolean;
  readonly cursor?: string;
}

export interface ObjectStore {
  head(key: string): Promise<ObjectHead | null>;
  get(key: string, options?: ObjectGetOptions): Promise<ObjectBody | null>;
  put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | Blob | null,
    options?: ObjectPutOptions,
  ): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: ObjectListOptions): Promise<ObjectListResult>;
}

/**
 * Parses an HTTP `Range: bytes=...` header into an `ObjectRange`.
 * Returns null if the header is missing or malformed.
 */
export function parseHttpRangeHeader(
  rangeHeader: string | null | undefined,
  totalSize: number,
): { start: number; length: number; range: ObjectRange } | null {
  if (!rangeHeader) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (!rawStart && !rawEnd) return null;
  if (!rawStart) {
    const suffix = Math.min(Number(rawEnd), totalSize);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    const start = Math.max(0, totalSize - suffix);
    return { start, length: totalSize - start, range: { suffix } };
  }
  const start = Number(rawStart);
  if (!Number.isFinite(start) || start < 0 || start >= totalSize) return null;
  const end = rawEnd ? Math.min(Number(rawEnd), totalSize - 1) : totalSize - 1;
  if (!Number.isFinite(end) || end < start) return null;
  const length = end - start + 1;
  return { start, length, range: { offset: start, length } };
}

interface StoredEntry {
  bytes: Uint8Array;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
  httpEtag: string;
}

/** In-memory ObjectStore implementation for unit and integration tests. */
export class MemoryObjectStore implements ObjectStore {
  private readonly entries = new Map<string, StoredEntry>();
  private seq = 0;

  async head(key: string): Promise<ObjectHead | null> {
    const entry = this.entries.get(key);
    if (!entry) return null;
    return {
      key,
      size: entry.bytes.byteLength,
      httpEtag: entry.httpEtag,
      httpMetadata: entry.httpMetadata,
      customMetadata: entry.customMetadata,
    };
  }

  async get(key: string, options?: ObjectGetOptions): Promise<ObjectBody | null> {
    const entry = this.entries.get(key);
    if (!entry) return null;

    let slice = entry.bytes;
    let range: ObjectRange | undefined;
    if (options?.range) {
      if (options.range instanceof Headers) {
        const parsed = parseHttpRangeHeader(options.range.get("range"), entry.bytes.byteLength);
        if (parsed) {
          slice = entry.bytes.subarray(parsed.start, parsed.start + parsed.length);
          range = parsed.range;
        }
      } else if ("suffix" in options.range) {
        const suffix = Math.min(options.range.suffix, entry.bytes.byteLength);
        const start = Math.max(0, entry.bytes.byteLength - suffix);
        slice = entry.bytes.subarray(start);
        range = { suffix };
      } else {
        const start = options.range.offset ?? 0;
        const length = options.range.length ?? Math.max(0, entry.bytes.byteLength - start);
        slice = entry.bytes.subarray(start, start + length);
        range = { offset: start, length: slice.byteLength };
      }
    }

    const copied = new Uint8Array(slice);
    return {
      key,
      size: entry.bytes.byteLength,
      httpEtag: entry.httpEtag,
      httpMetadata: entry.httpMetadata,
      customMetadata: entry.customMetadata,
      range,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(copied);
          controller.close();
        },
      }),
      async arrayBuffer() {
        return copied.buffer.slice(copied.byteOffset, copied.byteOffset + copied.byteLength);
      },
      async text() {
        return new TextDecoder().decode(copied);
      },
      async json<T = unknown>() {
        return JSON.parse(new TextDecoder().decode(copied)) as T;
      },
    };
  }

  async put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | Blob | null,
    options?: ObjectPutOptions,
  ): Promise<void> {
    let bytes: Uint8Array;
    if (value === null) {
      bytes = new Uint8Array(0);
    } else if (typeof value === "string") {
      bytes = new TextEncoder().encode(value);
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value.slice(0));
    } else if (ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    } else if (value instanceof Blob) {
      bytes = new Uint8Array(await value.arrayBuffer());
    } else {
      const reader = value.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        chunks.push(chunk);
        total += chunk.byteLength;
      }
      bytes = new Uint8Array(total);
      let at = 0;
      for (const c of chunks) {
        bytes.set(c, at);
        at += c.byteLength;
      }
    }
    this.seq += 1;
    this.entries.set(key, {
      bytes,
      httpMetadata: options?.httpMetadata ? { ...options.httpMetadata } : undefined,
      customMetadata: options?.customMetadata ? { ...options.customMetadata } : undefined,
      httpEtag: `"mem-${this.seq}"`,
    });
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const k of Array.isArray(keys) ? keys : [keys]) {
      this.entries.delete(k);
    }
  }

  async list(options?: ObjectListOptions): Promise<ObjectListResult> {
    const prefix = options?.prefix ?? "";
    const limit = options?.limit ?? 1000;
    const after = options?.cursor ?? options?.startAfter;
    const sorted = [...this.entries.keys()]
      .filter((k) => k.startsWith(prefix) && (!after || k > after))
      .sort();
    const pageKeys = sorted.slice(0, limit);
    const truncated = sorted.length > limit;
    const objects: ObjectHead[] = pageKeys.map((key) => {
      const entry = this.entries.get(key)!;
      return {
        key,
        size: entry.bytes.byteLength,
        httpEtag: entry.httpEtag,
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata,
      };
    });
    return {
      objects,
      truncated,
      ...(truncated ? { cursor: pageKeys[pageKeys.length - 1] } : {}),
    };
  }
}
