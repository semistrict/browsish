// Hermetic HTTP/HTTPS MITM record-and-replay proxy for capturing and replaying
// real interactive websites (YouTube, CNN, news, SPAs, MSE video/audio) locally
// without touching system trust stores.
//
// Every dynamically minted leaf certificate shares one EC P-256 public key so a
// single Chromium `--ignore-certificate-errors-spki-list=<spki>` flag trusts
// every intercepted hostname.

import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";

const VOLATILE_QUERY_PARAMS = new Set([
  "_", "cb", "zx", "nocache", "cachebust", "t", "ts", "timestamp", "rand", "r",
  // YouTube / Google Video playback session & ABR churn parameters
  "rn", "rbuf", "cpn", "cver", "alr", "fallback_count", "srfvp", "ump",
  "ei", "ved", "pp", "expire", "sig", "lsig", "pot", "n", "ip", "sparams",
  "txp", "lmt", "fexp", "bui", "mh", "mm", "mn", "ms", "mv", "mvi", "pl",
  "initcwndbps", "vprv", "svpuc", "rqh", "gir", "clen", "dur", "fvip", "c",
  "mt", "ctier", "siu", "spc", "ns", "cnr", "lsparams",
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
  "fbclid", "gclid", "dclid", "msclkid",
]);

const CHROME_INTERNAL_HOST_PATTERNS = [
  /(^|\.)edgedl\.me\.gvt1\.com$/i,
  /(^|\.)redirector\.gvt1\.com$/i,
  /(^|\.)update\.googleapis\.com$/i,
  /(^|\.)clients\d+\.google\.com$/i,
  /(^|\.)content-autofill\.googleapis\.com$/i,
  /(^|\.)optimizationguide-pa\.googleapis\.com$/i,
  /(^|\.)safebrowsing\.googleapis\.com$/i,
  /(^|\.)accounts\.google\.com$/i,
];

const BEACON_HOST_PATTERNS = [
  /(^|\.)doubleclick\.net$/i,
  /(^|\.)googlesyndication\.com$/i,
  /(^|\.)google-analytics\.com$/i,
  /(^|\.)googletagmanager\.com$/i,
  /(^|\.)googleadservices\.com$/i,
  /(^|\.)scorecardresearch\.com$/i,
  /(^|\.)chartbeat\.(com|net)$/i,
  /(^|\.)optimizely\.com$/i,
  /(^|\.)demdex\.net$/i,
  /(^|\.)quantserve\.com$/i,
  /(^|\.)taboola\.com$/i,
  /(^|\.)outbrain\.com$/i,
];

const BEACON_PATH_PATTERNS = [
  /\/generate_204/i,
  /\/api\/stats\//i,
  /\/youtubei\/v1\/log_event/i,
  /\/ptracking/i,
  /\/pcs\/activeview/i,
  /\/pagead\//i,
  /\/collect(\?|$)/i,
  /\/beacon(\?|$)/i,
];

const HOP_BY_HOP_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
  "alt-svc",
]);

/** Canonicalizes a URL by dropping volatile tracking/session query parameters. */
export function normalizeUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  const kept = [];
  for (const [k, v] of u.searchParams.entries()) {
    if (VOLATILE_QUERY_PARAMS.has(k.toLowerCase())) continue;
    kept.push([k, v]);
  }
  kept.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  const qs = kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  return `${u.protocol}//${u.host}${u.pathname}${qs ? `?${qs}` : ""}`;
}

/** Extracts a stable semantic identity for JSON/GraphQL/Innertube POST bodies. */
export function semanticPostKey(pathname, bodyBuf) {
  if (!bodyBuf || bodyBuf.length === 0) return "";
  const text = bodyBuf.toString("utf8");
  try {
    const json = JSON.parse(text);
    if (json && typeof json === "object") {
      const pick = {};
      for (const key of [
        "videoId", "browseId", "continuation", "query", "params", "playlistId",
        "operationName", "id", "slug", "url", "pageId",
      ]) {
        if (json[key] !== undefined && json[key] !== null) pick[key] = json[key];
      }
      if (json.variables && typeof json.variables === "object") {
        pick.variables = json.variables;
      }
      if (Object.keys(pick).length > 0) {
        return JSON.stringify(pick);
      }
      // Fallback: pathname alone for telemetry-heavy POST payloads with no semantic ID.
      return pathname;
    }
  } catch {
    // Non-JSON body (e.g. binary protobuf / form data): hash small payloads, ignore large opaque blobs.
  }
  if (bodyBuf.length <= 256) {
    return crypto.createHash("sha256").update(bodyBuf).digest("hex").slice(0, 16);
  }
  return `bin:${pathname}`;
}

/** Extracts media asset identity + byte range from either HTTP Range header or YouTube `range=` query. */
export function parseMediaRange(rawUrl, rangeHeader) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  let start = null;
  let end = null;
  let via = null;

  const qRange = u.searchParams.get("range");
  if (qRange && /^\d+-\d+$/.test(qRange)) {
    const [a, b] = qRange.split("-").map(Number);
    start = a;
    end = b;
    via = "query";
  } else if (rangeHeader) {
    const m = String(rangeHeader).match(/bytes=(\d+)-(\d*)/i);
    if (m) {
      start = Number(m[1]);
      end = m[2] ? Number(m[2]) : null;
      via = "header";
    }
  }
  if (start === null) return null;

  // Group Google Video CDN edge hosts (rr1---sn-....googlevideo.com) together.
  const hostFamily = u.hostname.endsWith(".googlevideo.com") ? "*.googlevideo.com" : u.hostname;
  const id = u.searchParams.get("id") || u.searchParams.get("docid") || "";
  const itag = u.searchParams.get("itag") || "";
  const mime = u.searchParams.get("mime") || "";
  const assetKey = `${hostFamily}${u.pathname}|id=${id}|itag=${itag}|mime=${mime}`;
  return { assetKey, start, end, via };
}

export function isChromeBackgroundRequest(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return CHROME_INTERNAL_HOST_PATTERNS.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

export function isBeaconRequest(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (CHROME_INTERNAL_HOST_PATTERNS.some((re) => re.test(u.hostname))) return true;
    if (BEACON_HOST_PATTERNS.some((re) => re.test(u.hostname))) return true;
    if (BEACON_PATH_PATTERNS.some((re) => re.test(u.pathname))) return true;
  } catch {}
  return false;
}

/** Generates (or loads) a reusable EC P-256 leaf keypair + SPKI SHA-256 pin for Chromium. */
function ensureKeyMaterial(caDir) {
  fs.mkdirSync(caDir, { recursive: true });
  const keyPath = path.join(caDir, "leaf.key");
  const spkiPath = path.join(caDir, "spki.txt");
  if (!fs.existsSync(keyPath)) {
    execFileSync("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", keyPath], {
      stdio: "ignore",
    });
  }
  let spki;
  if (fs.existsSync(spkiPath)) {
    spki = fs.readFileSync(spkiPath, "utf8").trim();
  } else {
    const pubDer = execFileSync("openssl", ["pkey", "-in", keyPath, "-pubout", "-outform", "der"]);
    spki = crypto.createHash("sha256").update(pubDer).digest("base64");
    fs.writeFileSync(spkiPath, spki + "\n");
  }
  const keyPem = fs.readFileSync(keyPath, "utf8");
  return { keyPath, keyPem, spki };
}

function makeCertPool(caDir) {
  const { keyPath, keyPem, spki } = ensureKeyMaterial(caDir);
  const cache = new Map();
  const certDir = path.join(caDir, "certs");
  fs.mkdirSync(certDir, { recursive: true });

  function getContext(hostname) {
    const host = (hostname || "localhost").toLowerCase().replace(/[^a-z0-9.-]/g, "_");
    const existing = cache.get(host);
    if (existing) return existing;

    const certPath = path.join(certDir, `${host}.crt`);
    let certPem;
    if (fs.existsSync(certPath)) {
      certPem = fs.readFileSync(certPath, "utf8");
    } else {
      const san = net.isIP(hostname) ? `IP:${hostname}` : `DNS:${hostname}`;
      certPem = execFileSync(
        "openssl",
        [
          "req", "-x509", "-new",
          "-key", keyPath,
          "-sha256", "-days", "365",
          "-subj", `/CN=${hostname.slice(0, 60)}`,
          "-addext", `subjectAltName=${san}`,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      );
      fs.writeFileSync(certPath, certPem);
    }
    const ctx = tls.createSecureContext({ key: keyPem, cert: certPem });
    cache.set(host, ctx);
    return ctx;
  }

  return { spki, getContext };
}

function filterHeaders(rawHeaders) {
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    const lk = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lk)) continue;
    out[lk] = v;
  }
  return out;
}

function readStream(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on("data", (c) => chunks.push(c));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

function forwardUpstream(method, targetUrl, headers, bodyBuf) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const mod = u.protocol === "https:" ? https : http;
    const outHeaders = filterHeaders(headers);
    delete outHeaders["host"];
    if (bodyBuf.length > 0) outHeaders["content-length"] = String(bodyBuf.length);
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === "https:" ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers: outHeaders,
        timeout: 30_000,
      },
      async (res) => {
        try {
          const respBody = await readStream(res);
          resolve({
            status: res.statusCode ?? 502,
            statusText: res.statusMessage ?? "",
            headers: filterHeaders(res.headers),
            body: respBody,
          });
        } catch (err) {
          reject(err);
        }
      },
    );
    req.on("timeout", () => req.destroy(new Error(`upstream timeout: ${targetUrl}`)));
    req.on("error", reject);
    if (bodyBuf.length > 0) req.write(bodyBuf);
    req.end();
  });
}

/**
 * In-memory deterministic matcher for replay mode.
 */
export class ReplayMatcher {
  constructor(entries, loadBody) {
    this.loadBody = loadBody;
    this.exact = new Map();
    this.normalized = new Map();
    this.mediaRanges = new Map();
    this.cursor = new Map();

    for (const entry of entries) {
      const exactKey = `${entry.method}|${entry.url}|${entry.range ?? ""}|${entry.postKey ?? ""}`;
      pushMap(this.exact, exactKey, entry);

      const normKey = `${entry.method}|${entry.normalizedUrl}|${entry.range ?? ""}|${entry.postKey ?? ""}`;
      pushMap(this.normalized, normKey, entry);

      const mr = parseMediaRange(entry.url, entry.range);
      if (mr && entry.status >= 200 && entry.status < 300 && entry.bodyBytes > 0) {
        const end = mr.end ?? mr.start + entry.bodyBytes - 1;
        pushMap(this.mediaRanges, mr.assetKey, { entry, start: mr.start, end, via: mr.via });
      }
    }
  }

  #pickNext(bucketKey, list) {
    if (!list || list.length === 0) return null;
    const idx = this.cursor.get(bucketKey) ?? 0;
    const chosen = list[Math.min(idx, list.length - 1)];
    this.cursor.set(bucketKey, idx + 1);
    return chosen;
  }

  match(method, rawUrl, headers, bodyBuf) {
    const range = headers["range"] ?? "";
    let pathname = "/";
    try { pathname = new URL(rawUrl).pathname; } catch {}
    const postKey = method === "POST" || method === "PUT" ? semanticPostKey(pathname, bodyBuf) : "";

    // Tier 1: Exact match
    const exactKey = `${method}|${rawUrl}|${range}|${postKey}`;
    const exactHit = this.#pickNext(`e:${exactKey}`, this.exact.get(exactKey));
    if (exactHit) {
      return {
        tier: "exact",
        status: exactHit.status,
        headers: { ...exactHit.headers },
        body: this.loadBody(exactHit.bodySha256),
      };
    }

    // Tier 2: Normalized URL + semantic POST key
    const normUrl = normalizeUrl(rawUrl);
    const normKey = `${method}|${normUrl}|${range}|${postKey}`;
    const normHit = this.#pickNext(`n:${normKey}`, this.normalized.get(normKey));
    if (normHit) {
      return {
        tier: "normalized",
        status: normHit.status,
        headers: { ...normHit.headers },
        body: this.loadBody(normHit.bodySha256),
      };
    }

    // Tier 3: Byte-range media reconstruction (handles adaptive chunk boundary shifts)
    const mr = parseMediaRange(rawUrl, range);
    if (mr) {
      const segments = this.mediaRanges.get(mr.assetKey);
      if (segments && segments.length > 0) {
        const reqStart = mr.start;
        const reqEnd = mr.end;
        // Collect only segments that overlap [reqStart, reqEnd ?? Infinity], ordered by start.
        const candidates = segments
          .filter((s) => s.end >= reqStart && (reqEnd === null || s.start <= reqEnd))
          .sort((a, b) => a.start - b.start || b.end - a.end);
        // Assemble strictly contiguous bytes starting at reqStart; never fabricate a prefix
        // from a later segment or bridge a missing gap.
        let cursor = reqStart;
        const chunks = [];
        let templateEntry = null;
        let totalLength = "*";
        for (const seg of candidates) {
          if (seg.end < cursor) continue;
          if (seg.start > cursor) break;
          const full = this.loadBody(seg.entry.bodySha256);
          const sliceStart = cursor - seg.start;
          if (sliceStart >= full.length) break;
          const segEndExclusive = reqEnd === null
            ? full.length
            : Math.min(full.length, reqEnd - seg.start + 1);
          if (segEndExclusive <= sliceStart) break;
          if (!templateEntry) {
            templateEntry = seg.entry;
            const cr = seg.entry.headers?.["content-range"];
            const totalMatch = typeof cr === "string" ? cr.match(/\/(\d+)$/) : null;
            if (totalMatch) totalLength = totalMatch[1];
          }
          chunks.push(full.subarray(sliceStart, segEndExclusive));
          cursor += segEndExclusive - sliceStart;
          if (reqEnd !== null && cursor > reqEnd) break;
        }
        const assembledLen = cursor - reqStart;
        const complete = reqEnd === null || cursor > reqEnd;
        // For HTTP Range header requests, returning an honest contiguous prefix as 206 is valid;
        // for query-param range requests (e.g. YouTube `?range=a-b` returning 200), require full
        // coverage so truncated chunks cannot corrupt MSE.
        if (assembledLen > 0 && templateEntry && (complete || mr.via === "header")) {
          const body = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
          const outHeaders = { ...templateEntry.headers, "content-length": String(body.length) };
          if (mr.via === "header") {
            outHeaders["content-range"] = `bytes ${reqStart}-${reqStart + body.length - 1}/${totalLength}`;
          }
          return {
            tier: chunks.length === 1 && complete ? "range-slice" : "range-stitch",
            status: mr.via === "header" ? 206 : templateEntry.status,
            headers: outHeaders,
            body,
          };
        }
      }
    }

    // Tier 4: Beacons/ads return 204 so replay never hangs on third-party noise
    if (isBeaconRequest(rawUrl)) {
      return { tier: "beacon-204", status: 204, headers: { "content-length": "0" }, body: Buffer.alloc(0) };
    }

    return null;
  }
}

function pushMap(map, key, value) {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(value);
}

const SAFE_CAPTURE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Resolves a capture name to a direct child of `capturesRoot`, rejecting path
 * traversal (`..`, `.`, slashes), leading dots, and the reserved `_ca` directory.
 */
export function resolveCaptureDir(captureName, capturesRoot) {
  if (
    typeof captureName !== "string" ||
    !SAFE_CAPTURE_NAME.test(captureName) ||
    captureName === "." ||
    captureName === ".." ||
    captureName === "_ca"
  ) {
    throw new Error(
      `Invalid capture name "${captureName}": must be a single safe name (letters, digits, '.', '_', '-', not '_ca')`,
    );
  }
  const root = path.resolve(capturesRoot);
  const resolved = path.resolve(root, captureName);
  if (path.dirname(resolved) !== root || resolved === root) {
    throw new Error(`Capture name "${captureName}" escapes captures root`);
  }
  return resolved;
}

/**
 * Starts a local HTTP/HTTPS MITM proxy in either `"record"` or `"replay"` mode.
 */
export async function startSiteProxy({
  mode,
  dir,
  caDir = path.resolve(dir, "..", "_ca"),
  listenHost = "127.0.0.1",
  listenPort = 0,
  startUrl = "",
} = {}) {
  if (mode !== "record" && mode !== "replay") {
    throw new Error(`Invalid proxy mode: ${mode}`);
  }
  const bodiesDir = path.join(dir, "bodies");
  const manifestPath = path.join(dir, "manifest.json");
  const certPool = makeCertPool(caDir);

  let manifest = {
    version: 1,
    capturedAt: new Date().toISOString(),
    startUrl,
    actions: [],
    entries: [],
  };
  let matcher = null;
  const bodyCache = new Map();

  if (mode === "record") {
    await fsp.mkdir(bodiesDir, { recursive: true });
  } else {
    manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
    const loadBody = (sha) => {
      if (!sha) return Buffer.alloc(0);
      let buf = bodyCache.get(sha);
      if (!buf) {
        buf = fs.readFileSync(path.join(bodiesDir, sha));
        bodyCache.set(sha, buf);
      }
      return buf;
    };
    matcher = new ReplayMatcher(manifest.entries, loadBody);
  }

  const stats = {
    requests: 0,
    hits: 0,
    byTier: {},
    misses: [],
    recordedBytes: 0,
  };

  async function handleHttp(req, res, scheme, defaultHost) {
    stats.requests += 1;
    const rawUrl = req.url.startsWith("http://") || req.url.startsWith("https://")
      ? req.url
      : `${scheme}://${req.headers.host || defaultHost}${req.url}`;
    const method = (req.method || "GET").toUpperCase();
    const bodyBuf = await readStream(req);

    if (mode === "replay") {
      const hit = matcher.match(method, rawUrl, req.headers, bodyBuf);
      if (hit) {
        stats.hits += 1;
        stats.byTier[hit.tier] = (stats.byTier[hit.tier] ?? 0) + 1;
        const outHeaders = filterHeaders(hit.headers);
        outHeaders["content-length"] = String(hit.body.length);
        res.writeHead(hit.status, outHeaders);
        res.end(hit.body);
        return;
      }
      if (stats.misses.length < 200) {
        stats.misses.push({ method, url: rawUrl, range: req.headers["range"] ?? "" });
      }
      res.writeHead(404, { "content-type": "text/plain", "content-length": "9" });
      res.end("not found");
      return;
    }

    // Record mode: short-circuit Chrome internal background component updates so archives
    // stay focused on the target website (never recording 150 MB SODA/model downloads).
    if (isChromeBackgroundRequest(rawUrl)) {
      res.writeHead(204, { "content-length": "0" });
      res.end();
      return;
    }

    // Forward upstream and store response
    const t0 = Date.now();
    try {
      const upstream = await forwardUpstream(method, rawUrl, req.headers, bodyBuf);
      const timingMs = Date.now() - t0;
      const sha = upstream.body.length > 0
        ? crypto.createHash("sha256").update(upstream.body).digest("hex")
        : "";
      if (sha && !bodyCache.has(sha)) {
        const dst = path.join(bodiesDir, sha);
        if (!fs.existsSync(dst)) {
          await fsp.writeFile(dst, upstream.body);
        }
        bodyCache.set(sha, true);
      }
      let pathname = "/";
      let host = defaultHost;
      try {
        const u = new URL(rawUrl);
        pathname = u.pathname;
        host = u.host;
      } catch {}
      manifest.entries.push({
        id: manifest.entries.length + 1,
        method,
        url: rawUrl,
        host,
        path: pathname,
        normalizedUrl: normalizeUrl(rawUrl),
        range: req.headers["range"] ?? "",
        postKey: method === "POST" || method === "PUT" ? semanticPostKey(pathname, bodyBuf) : "",
        status: upstream.status,
        headers: upstream.headers,
        bodySha256: sha,
        bodyBytes: upstream.body.length,
        timingMs,
      });
      stats.recordedBytes += upstream.body.length;
      const outHeaders = filterHeaders(upstream.headers);
      outHeaders["content-length"] = String(upstream.body.length);
      res.writeHead(upstream.status, outHeaders);
      res.end(upstream.body);
    } catch (err) {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end(`proxy upstream error: ${err.message}`);
    }
  }

  const mitmServers = new Set();
  const sockets = new Set();

  const proxy = http.createServer((req, res) => {
    void handleHttp(req, res, "http", req.headers.host || "localhost");
  });

  proxy.on("connection", (sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });

  proxy.on("connect", (req, clientSocket, head) => {
    const [hostname, portStr] = (req.url || "").split(":");
    const targetPort = Number(portStr) || 443;
    const hostHeader = targetPort === 443 ? hostname : `${hostname}:${targetPort}`;

    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");

    const tlsSocket = new tls.TLSSocket(clientSocket, {
      isServer: true,
      secureContext: certPool.getContext(hostname),
    });
    sockets.add(tlsSocket);
    tlsSocket.on("close", () => sockets.delete(tlsSocket));
    tlsSocket.on("error", () => tlsSocket.destroy());

    const inner = http.createServer((innerReq, innerRes) => {
      void handleHttp(innerReq, innerRes, "https", hostHeader);
    });
    mitmServers.add(inner);
    inner.emit("connection", tlsSocket);
    if (head && head.length > 0) {
      clientSocket.unshift(head);
    }
    tlsSocket.on("close", () => mitmServers.delete(inner));
  });

  await new Promise((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(listenPort, listenHost, resolve);
  });
  const addr = proxy.address();
  const proxyUrl = `http://${listenHost}:${addr.port}`;

  return {
    port: addr.port,
    proxyUrl,
    spki: certPool.spki,
    manifest,
    stats,
    /** Chromium flags to route all non-loopback HTTP/HTTPS through this proxy cleanly. */
    chromiumFlags() {
      return [
        `--proxy-server=${proxyUrl}`,
        `--proxy-bypass-list=127.0.0.1,localhost,<-loopback>`,
        `--ignore-certificate-errors-spki-list=${certPool.spki}`,
        "--disable-quic",
      ];
    },
    recordAction(action) {
      manifest.actions.push({ atMs: Date.now(), ...action });
    },
    async save() {
      if (mode !== "record") return;
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    },
    async stop() {
      if (mode === "record") await this.save();
      for (const s of sockets) s.destroy();
      for (const s of mitmServers) s.close();
      await new Promise((resolve) => proxy.close(resolve));
    },
  };
}
