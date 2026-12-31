// Streams an object-store object (R2 or GCS) to a signed download link: HEAD, Range requests,
// CORS for any origin (the link is the credential), inline or as an attachment (`?download=1`).

import type { ObjectStore } from "./object_store.ts";

const NOT_FOUND_HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

/** The answer to a download link's CORS preflight. */
export function downloadPreflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Headers": "Range",
    },
  });
}

/** An R2 object a signed link names, and how to serve it. */
export interface SignedDownload {
  key: string;
  contentType: string;
  filename: string;
  /** Always download, never show: content from someone else's page. */
  attachment?: boolean;
}

export async function serveObjectDownload(
  request: Request,
  bucket: ObjectStore,
  file: SignedDownload,
): Promise<Response> {
  const { key } = file;
  if (request.method === "OPTIONS") return downloadPreflight();
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed\n", { status: 405 });
  }
  const url = new URL(request.url);
  const disposition =
    file.attachment || url.searchParams.get("download") === "1" ? "attachment" : "inline";
  const safeFilename = file.filename.replace(/["\\\r\n]/g, "_");
  const headers = new Headers({
    "Content-Type": file.contentType,
    "Content-Disposition": `${disposition}; filename="${safeFilename}"`,
    "Accept-Ranges": "bytes",
    "Cache-Control": key.startsWith("reports/") ? "no-store" : "private, max-age=300",
    "Referrer-Policy": "no-referrer",
    "Access-Control-Allow-Origin": "*",
    // Files are data, never a page of this site: no sniffing into HTML, no scripts if opened.
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox",
  });

  if (request.method === "HEAD") {
    const head = await bucket.head(key);
    if (!head) return new Response("Not found\n", { status: 404, headers: NOT_FOUND_HEADERS });
    headers.set("Content-Length", String(head.size));
    if (head.httpEtag) headers.set("ETag", head.httpEtag);
    return new Response(null, { status: 200, headers });
  }

  const hasRange = Boolean(request.headers.get("range"));
  const obj = await bucket.get(key, hasRange ? { range: request.headers } : undefined);
  if (!obj || !obj.body) return new Response("Not found\n", { status: 404, headers: NOT_FOUND_HEADERS });
  if (obj.httpEtag) headers.set("ETag", obj.httpEtag);

  if (hasRange && obj.range) {
    const total = obj.size;
    let start = 0;
    let length = total;
    if ("offset" in obj.range && typeof obj.range.offset === "number") {
      start = obj.range.offset;
      length = typeof obj.range.length === "number" ? obj.range.length : Math.max(0, total - start);
    } else if ("suffix" in obj.range && typeof obj.range.suffix === "number") {
      length = Math.min(obj.range.suffix, total);
      start = Math.max(0, total - length);
    }
    const end = length > 0 ? start + length - 1 : 0;
    headers.set("Content-Range", `bytes ${start}-${end}/${total}`);
    headers.set("Content-Length", String(length));
    return new Response(obj.body, { status: 206, headers });
  }

  headers.set("Content-Length", String(obj.size));
  return new Response(obj.body, { status: 200, headers });
}

export const serveR2Download = serveObjectDownload;
