// Google Cloud Storage implementation of @browsish/control-plane's ObjectStore.
// Supports recordings, problem reports (with customMetadata index), boot diagnostics,
// and HTTP Range downloads (`serveObjectDownload`).

import { Readable } from "node:stream";
import { Storage, type Bucket, type File } from "@google-cloud/storage";
import {
  parseHttpRangeHeader,
  type ObjectBody,
  type ObjectGetOptions,
  type ObjectHead,
  type ObjectListOptions,
  type ObjectListResult,
  type ObjectPutOptions,
  type ObjectRange,
  type ObjectStore,
} from "@browsish/control-plane/object_store";

function toWebStream(nodeStream: Readable): ReadableStream<Uint8Array> {
  return Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
}

async function toBuffer(
  value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | Blob | null,
): Promise<Buffer> {
  if (value === null) return Buffer.alloc(0);
  if (typeof value === "string") return Buffer.from(value, "utf8");
  if (value instanceof ArrayBuffer) return Buffer.from(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof Blob) {
    return Buffer.from(await value.arrayBuffer());
  }
  const reader = value.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function customMetaOf(raw: Record<string, unknown> | undefined): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, string> = {};
  let hasAny = false;
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined && v !== null) {
      out[k] = String(v);
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function isNotFoundError(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  return code === 404 || code === "404";
}

function headFromMetadata(key: string, meta: Record<string, unknown>): ObjectHead {
  const size = Number(meta.size ?? 0);
  const etag = typeof meta.etag === "string" ? meta.etag : undefined;
  const contentType = typeof meta.contentType === "string" ? meta.contentType : undefined;
  const customMetadata = customMetaOf(meta.metadata as Record<string, unknown> | undefined);
  return {
    key,
    size: Number.isFinite(size) ? size : 0,
    ...(etag ? { httpEtag: etag } : {}),
    ...(contentType ? { httpMetadata: { contentType } } : {}),
    ...(customMetadata ? { customMetadata } : {}),
  };
}

export class GcsObjectStore implements ObjectStore {
  private readonly bucket: Bucket;

  constructor(bucketName: string, storage?: Storage) {
    const client = storage ?? new Storage();
    this.bucket = client.bucket(bucketName);
  }

  private file(key: string): File {
    return this.bucket.file(key);
  }

  async head(key: string): Promise<ObjectHead | null> {
    try {
      const [meta] = await this.file(key).getMetadata();
      return headFromMetadata(key, meta as Record<string, unknown>);
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw err;
    }
  }

  async get(key: string, options?: ObjectGetOptions): Promise<ObjectBody | null> {
    const f = this.file(key);
    let meta: Record<string, unknown>;
    try {
      const [m] = await f.getMetadata();
      meta = m as Record<string, unknown>;
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw err;
    }

    const head = headFromMetadata(key, meta);
    let readOpts: { start?: number; end?: number } | undefined;
    let range: ObjectRange | undefined;

    if (options?.range && head.size > 0) {
      if (options.range instanceof Headers) {
        const parsed = parseHttpRangeHeader(options.range.get("range"), head.size);
        if (parsed) {
          readOpts = { start: parsed.start, end: parsed.start + parsed.length - 1 };
          range = parsed.range;
        }
      } else if ("suffix" in options.range) {
        const suffix = Math.min(options.range.suffix, head.size);
        const start = Math.max(0, head.size - suffix);
        readOpts = { start, end: head.size - 1 };
        range = { suffix };
      } else {
        const start = options.range.offset ?? 0;
        const length = options.range.length ?? Math.max(0, head.size - start);
        const end = length > 0 ? Math.min(head.size - 1, start + length - 1) : start;
        readOpts = { start, end };
        range = { offset: start, length: Math.max(0, end - start + 1) };
      }
    }

    const nodeStream = f.createReadStream(readOpts);
    const body = toWebStream(nodeStream);

    const readAll = async (): Promise<Uint8Array> => {
      const reader = body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.byteLength;
      }
      const out = new Uint8Array(total);
      let at = 0;
      for (const c of chunks) {
        out.set(c, at);
        at += c.byteLength;
      }
      return out;
    };

    return {
      ...head,
      body,
      ...(range ? { range } : {}),
      async arrayBuffer(): Promise<ArrayBuffer> {
        const bytes = await readAll();
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return copy.buffer;
      },
      async text() {
        return new TextDecoder().decode(await readAll());
      },
      async json<T = unknown>() {
        return JSON.parse(new TextDecoder().decode(await readAll())) as T;
      },
    };
  }

  async put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | Blob | null,
    options?: ObjectPutOptions,
  ): Promise<void> {
    const buf = await toBuffer(value);
    const metadata: Record<string, unknown> = {};
    if (options?.httpMetadata?.contentType) {
      metadata.contentType = options.httpMetadata.contentType;
    }
    if (options?.customMetadata) {
      metadata.metadata = { ...options.customMetadata };
    }
    await this.file(key).save(buf, {
      resumable: buf.byteLength > 8 * 1024 * 1024,
      metadata,
    });
  }

  async delete(keys: string | string[]): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys];
    await Promise.all(
      list.map((k) =>
        this.file(k)
          .delete({ ignoreNotFound: true })
          .catch((err) => {
            if (!isNotFoundError(err)) throw err;
          }),
      ),
    );
  }

  async list(options?: ObjectListOptions): Promise<ObjectListResult> {
    const maxResults = options?.limit ?? 1000;
    const [files, nextQuery] = await this.bucket.getFiles({
      prefix: options?.prefix,
      maxResults,
      autoPaginate: false,
      ...(options?.cursor ? { pageToken: options.cursor } : {}),
      ...(options?.startAfter && !options?.cursor ? { startOffset: `${options.startAfter}\x00` } : {}),
    });

    const objects: ObjectHead[] = files
      .filter((f) => !options?.startAfter || f.name > options.startAfter)
      .map((f) => headFromMetadata(f.name, (f.metadata ?? {}) as Record<string, unknown>));

    const nextPageToken =
      nextQuery && typeof (nextQuery as { pageToken?: unknown }).pageToken === "string"
        ? (nextQuery as { pageToken: string }).pageToken
        : undefined;

    return {
      objects,
      truncated: Boolean(nextPageToken),
      ...(nextPageToken ? { cursor: nextPageToken } : {}),
    };
  }
}
