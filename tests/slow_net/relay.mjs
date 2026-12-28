// The Cloudflare hop between browsish-server and a viewer, as far as a slow viewer can tell
// (`proxyWebSocket` and the `/media-stream` and `/image-stream` routes in deploy/cloudflare/src/index.ts): WebSocket
// frames are taken from the server as fast as it sends them and buffered without limit, so the
// server never notices that a viewer lags; streamed HTTP responses pass the viewer's
// backpressure on.

import http from "node:http";

const WS_HEADER_MAX = 10;
const BVS_TYPE_OFFSET = 3;

/** Counts the BVS messages in a server-to-client (unmasked) WebSocket byte stream, by type. */
class BvsCounter {
  byType = {};
  #head = Buffer.alloc(0);
  #skip = 0;

  push(chunk) {
    let rest = chunk;
    while (rest.length > 0) {
      if (this.#skip > 0) {
        const n = Math.min(this.#skip, rest.length);
        this.#skip -= n;
        rest = rest.subarray(n);
        continue;
      }
      // Enough of the frame to read its header and the BVS type; the rest is skipped unread.
      const take = Math.min(rest.length, WS_HEADER_MAX + BVS_TYPE_OFFSET + 1);
      const head = Buffer.concat([this.#head, rest.subarray(0, take)]);
      const frame = BvsCounter.#parse(head);
      if (!frame) {
        this.#head = head;
        rest = rest.subarray(take);
        continue;
      }
      const usedFromRest = Math.min(rest.length, frame.length - this.#head.length);
      this.#skip = frame.length - this.#head.length - usedFromRest;
      this.#head = Buffer.alloc(0);
      rest = rest.subarray(usedFromRest);
      if (frame.type !== null) {
        const counted = (this.byType[frame.type] ??= { messages: 0, bytes: 0 });
        counted.messages += 1;
        counted.bytes += frame.length;
      }
    }
  }

  /** The frame `head` starts with: its whole length and BVS type, or null if `head` is too short. */
  static #parse(head) {
    if (head.length < 2) return null;
    const short = head[1] & 0x7f;
    const headerLength = short === 127 ? 10 : short === 126 ? 4 : 2;
    if (head.length < headerLength) return null;
    const payload =
      short === 127 ? Number(head.readBigUInt64BE(2)) : short === 126 ? head.readUInt16BE(2) : short;
    const length = headerLength + payload;
    const isBvs = (head[0] & 0x0f) === 2 && payload > BVS_TYPE_OFFSET;
    if (isBvs && head.length <= headerLength + BVS_TYPE_OFFSET) return null;
    return { length, type: isBvs ? head[headerLength + BVS_TYPE_OFFSET] : null };
  }
}

/** `url` (a path and query) without the query parameters `names`. */
function withoutParams(url, names) {
  if (names.length === 0) return url;
  const parsed = new URL(url, "http://relay");
  for (const name of names) parsed.searchParams.delete(name);
  return parsed.pathname + parsed.search;
}

/**
 * Relays `listenHost:listenPort` to 127.0.0.1:`serverPort`. The server never sees the query
 * parameters `without`, so a viewer that offers something is served as one that does not.
 * `intercept(req, res)` may answer an HTTP request itself, and then returns true.
 */
export async function startRelay({ listenHost, listenPort, serverPort, without = [], intercept = () => false }) {
  let counter = new BvsCounter();
  let maxBacklog = 0;
  /** What is kept from crossing, in order, while held; null when all may pass. */
  const held = { toViewer: null, toServer: null };
  const cross = (direction, deliver) => {
    if (held[direction]) held[direction].push(deliver);
    else deliver();
  };
  const release = (direction) => {
    const waiting = held[direction] ?? [];
    held[direction] = null;
    for (const deliver of waiting) deliver();
  };
  const sockets = new Set();
  const track = (socket) => {
    sockets.add(socket);
    socket.setNoDelay(true);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
  };
  const upstreamRequest = (req) =>
    http.request({
      host: "127.0.0.1",
      port: serverPort,
      method: req.method,
      path: withoutParams(req.url, without),
      headers: req.headers,
    });

  const relay = http.createServer((req, res) => {
    if (intercept(req, res)) return;
    const upstream = upstreamRequest(req);
    upstream.on("response", (from) => {
      res.writeHead(from.statusCode, from.headers);
      res.flushHeaders();
      from.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  relay.on("connection", track);
  relay.on("upgrade", (req, viewer, head) => {
    const upstream = upstreamRequest(req);
    upstream.on("error", () => viewer.destroy());
    upstream.on("response", () => viewer.destroy());
    upstream.on("upgrade", (res, server, first) => {
      track(server);
      const headers = [];
      for (let i = 0; i < res.rawHeaders.length; i += 2) {
        headers.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}\r\n`);
      }
      viewer.write(`HTTP/1.1 101 Switching Protocols\r\n${headers.join("")}\r\n`);
      const toViewer = (chunk) => {
        if (chunk.length === 0) return;
        counter.push(chunk);
        cross("toViewer", () => viewer.write(chunk));
        maxBacklog = Math.max(maxBacklog, viewer.writableLength);
      };
      toViewer(first);
      server.on("data", toViewer);
      server.write(head);
      viewer.on("data", (chunk) => cross("toServer", () => server.write(chunk)));
      // Upgraded HTTP sockets allow half-open connections. Forward FIN even
      // when a viewer quits without sending a WebSocket close frame.
      viewer.on("end", () => server.end());
      server.on("end", () => viewer.end());
      server.on("close", () => viewer.destroy());
      viewer.on("close", () => server.destroy());
    });
    upstream.end();
  });
  await new Promise((resolve, reject) => {
    relay.once("error", reject);
    relay.listen(listenPort, listenHost, resolve);
  });

  return {
    /** Keeps what the WebSockets carry in `direction` (`toViewer`, `toServer`) until `release`. */
    hold(direction) {
      held[direction] ??= [];
    },
    release,
    /** Breaks every connection there is now, with what was held on it. */
    drop() {
      for (const direction of Object.keys(held)) held[direction] &&= [];
      for (const socket of sockets) socket.destroy();
    },
    /** What crossed since the last call: messages by BVS type, and the longest backlog. */
    takeCounters() {
      const counters = { byType: counter.byType, maxBacklogBytes: maxBacklog };
      counter.byType = {};
      maxBacklog = 0;
      return counters;
    },
    stop: () =>
      new Promise((resolve) => {
        relay.close(resolve);
        for (const socket of sockets) socket.destroy();
      }),
  };
}
