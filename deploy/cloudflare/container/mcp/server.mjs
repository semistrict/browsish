import http from "node:http";
import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createConnection } = require("@playwright/mcp");

const PORT = Number(process.env.BROWSISH_MCP_PORT || 4748);
const HOST = process.env.BROWSISH_MCP_HOST || "0.0.0.0";
const CDP_ENDPOINT = process.env.BROWSISH_CDP_ENDPOINT || "http://127.0.0.1:9222";
const BROWSISH_HTTP = process.env.BROWSISH_HTTP_ENDPOINT || "http://127.0.0.1:4747";
const OUTPUT_DIR = process.env.BROWSISH_MCP_OUTPUT_DIR || "/tmp/playwright-mcp";
const RECORDINGS_DIR = path.join(OUTPUT_DIR, "recordings");
const FFMPEG_BIN = process.env.BROWSISH_FFMPEG_BIN || "/usr/local/bin/ffmpeg";
const RECORDING_ID_RE = /^[a-zA-Z0-9._-]{4,80}$/;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_INLINE_SNAPSHOT_CHARS = 48_000;

let connectionPromise = null;
let cachedServer = null;
let callQueue = Promise.resolve();
let activeRecording = null;
const completedRecordings = new Map();

function enqueue(fn) {
  const next = callQueue.then(fn, fn);
  callQueue = next.catch(() => {});
  return next;
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function waitForCdpReady(timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${CDP_ENDPOINT}/json/version`, {
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) {
        const data = await res.json();
        if (data && typeof data.webSocketDebuggerUrl === "string") {
          return data;
        }
      }
      lastErr = new Error(`CDP /json/version returned ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await sleep(200);
  }
  throw new Error(
    `Timed out waiting for Chromium CDP at ${CDP_ENDPOINT}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
  );
}

async function ensureBrowsishTabOpen() {
  try {
    const listRes = await fetch(`${BROWSISH_HTTP}/api/tabs`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!listRes.ok) return;
    const listData = await listRes.json();
    const tabs = Array.isArray(listData?.tabs) ? listData.tabs : [];
    if (tabs.length > 0) return;

    const createRes = await fetch(`${BROWSISH_HTTP}/api/tabs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(5000),
    });
    await createRes.body?.cancel();

    // Wait briefly for the new page target to appear in Chrome's CDP target list.
    for (let i = 0; i < 20; i++) {
      try {
        const targetsRes = await fetch(`${CDP_ENDPOINT}/json/list`, {
          signal: AbortSignal.timeout(1000),
        });
        if (targetsRes.ok) {
          const targets = await targetsRes.json();
          if (Array.isArray(targets) && targets.some((t) => t?.type === "page")) {
            return;
          }
        }
      } catch {
        // retry
      }
      await sleep(100);
    }
  } catch {
    // Non-fatal: Playwright can still open its own tab if needed.
  }
}

async function resetConnection() {
  const old = cachedServer;
  cachedServer = null;
  connectionPromise = null;
  if (old && typeof old.close === "function") {
    await old.close().catch(() => {});
  }
}

async function getServer() {
  if (cachedServer) return cachedServer;
  if (connectionPromise) return connectionPromise;

  connectionPromise = (async () => {
    await fs.mkdir(OUTPUT_DIR, { recursive: true });
    process.chdir(OUTPUT_DIR);
    const server = await createConnection({
      browser: {
        cdpEndpoint: CDP_ENDPOINT,
        cdpTimeout: 30_000,
      },
      capabilities: ["core", "vision"],
      imageResponses: "allow",
      outputDir: OUTPUT_DIR,
      ignoreRoots: true,
      sharedBrowserContext: true,
    });
    cachedServer = server;
    return server;
  })().finally(() => {
    connectionPromise = null;
  });

  return connectionPromise;
}

function isTransientDisconnect(err) {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("econnrefused") ||
    msg.includes("econnreset") ||
    msg.includes("target page, context or browser has been closed") ||
    msg.includes("browser has been closed") ||
    msg.includes("connection closed") ||
    msg.includes("websocket is closed") ||
    msg.includes("socket hang up") ||
    msg.includes("session closed")
  );
}

function mimeFromExt(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  return "image/png";
}

async function maybeAttachSavedScreenshot(result) {
  if (!result || result.isError || !Array.isArray(result.content)) {
    return result;
  }
  const hasImage = result.content.some((c) => c && c.type === "image" && typeof c.data === "string");
  if (hasImage) return result;

  // If Playwright saved a screenshot file without attaching an inline image block,
  // try to read the saved file from OUTPUT_DIR and attach it so remote MCP clients can see it.
  for (const item of result.content) {
    if (!item || item.type !== "text" || typeof item.text !== "string") continue;
    const match = item.text.match(/([^\s"'`()]+\.(?:png|jpe?g|webp))/i);
    if (!match) continue;
    const rawPath = match[1];
    const candidate = path.isAbsolute(rawPath) ? rawPath : path.resolve(OUTPUT_DIR, rawPath);
    const resolvedOut = path.resolve(OUTPUT_DIR);
    if (!candidate.startsWith(resolvedOut + path.sep) && candidate !== resolvedOut) {
      continue;
    }
    try {
      const data = await fs.readFile(candidate);
      if (data.byteLength > 0 && data.byteLength <= 15 * 1024 * 1024) {
        return {
          ...result,
          content: [
            ...result.content,
            {
              type: "image",
              data: data.toString("base64"),
              mimeType: mimeFromExt(candidate),
            },
          ],
        };
      }
    } catch {
      // ignore
    }
  }
  return result;
}

async function inlineLocalArtifactLinks(result) {
  if (!result || !Array.isArray(result.content)) {
    return result;
  }
  const resolvedOut = path.resolve(OUTPUT_DIR);
  const updatedContent = [];
  for (const item of result.content) {
    if (!item || item.type !== "text" || typeof item.text !== "string") {
      updatedContent.push(item);
      continue;
    }
    const linkRe = /^-\s+\[Snapshot\]\(([^)\r\n]+\.yml)\)\s*$/gm;
    let text = item.text;
    const matches = Array.from(text.matchAll(linkRe));
    for (const match of matches) {
      const rawPath = match[1].trim();
      const candidate = path.isAbsolute(rawPath)
        ? path.resolve(rawPath)
        : path.resolve(OUTPUT_DIR, rawPath);
      if (!candidate.startsWith(resolvedOut + path.sep) && candidate !== resolvedOut) {
        continue;
      }
      try {
        const yaml = await fs.readFile(candidate, "utf8");
        const body =
          yaml.length > MAX_INLINE_SNAPSHOT_CHARS
            ? `${yaml.slice(0, MAX_INLINE_SNAPSHOT_CHARS)}\n# ... truncated (${yaml.length} chars total; use browser_snapshot with depth/target or browser_find)`
            : yaml;
        text = text.replace(match[0], `\`\`\`yaml\n${body.trimEnd()}\n\`\`\``);
      } catch {
        // leave original line if unreadable
      }
    }
    updatedContent.push({ ...item, text });
  }
  return { ...result, content: updatedContent };
}

async function callPlaywrightToolOnce(name, rawArgs) {
  await waitForCdpReady();
  if (name !== "browser_close") {
    await ensureBrowsishTabOpen();
  }

  const server = await getServer();
  const handler = server._requestHandlers?.get("tools/call");
  if (typeof handler !== "function") {
    throw new Error("Playwright MCP server is missing tools/call handler");
  }

  const args =
    rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? { ...rawArgs }
      : {};

  // Ensure default scale="css" for browser_take_screenshot if caller omitted it.
  if (name === "browser_take_screenshot" && args.scale === undefined) {
    args.scale = "css";
  }

  // Restrict any explicit filename to a basename inside OUTPUT_DIR (which is cwd).
  if (typeof args.filename === "string" && args.filename.trim()) {
    args.filename = path.basename(args.filename.trim());
  }

  let result = await handler(
    {
      method: "tools/call",
      params: { name, arguments: args },
    },
    {},
  );

  if (name === "browser_take_screenshot") {
    result = await maybeAttachSavedScreenshot(result);
  }
  result = await inlineLocalArtifactLinks(result);

  if (name === "browser_close") {
    await resetConnection();
  }

  return result;
}

async function callPlaywrightTool(name, args) {
  return enqueue(async () => {
    try {
      const result = await callPlaywrightToolOnce(name, args);
      if (result?.isError && Array.isArray(result.content)) {
        const text = result.content
          .filter((c) => c?.type === "text" && typeof c.text === "string")
          .map((c) => c.text)
          .join("\n");
        if (isTransientDisconnect(text)) {
          await resetConnection();
          return await callPlaywrightToolOnce(name, args);
        }
      }
      return result;
    } catch (err) {
      if (isTransientDisconnect(err)) {
        await resetConnection();
        return await callPlaywrightToolOnce(name, args);
      }
      throw err;
    }
  });
}

async function listPlaywrightTools() {
  const server = await getServer();
  const handler = server._requestHandlers?.get("tools/list");
  if (typeof handler !== "function") {
    throw new Error("Playwright MCP server is missing tools/list handler");
  }
  return handler({ method: "tools/list", params: {} }, {});
}

// ---------------------------------------------------------------------------
// CDP Screencast -> FFmpeg Video Recorder
// ---------------------------------------------------------------------------

async function pickActivePageTarget() {
  const res = await fetch(`${CDP_ENDPOINT}/json/list`, {
    signal: AbortSignal.timeout(2000),
  });
  if (!res.ok) {
    throw new Error(`CDP /json/list returned ${res.status}`);
  }
  const targets = await res.json();
  if (!Array.isArray(targets)) {
    throw new Error("Invalid CDP /json/list response");
  }
  const pages = targets.filter(
    (t) => t && t.type === "page" && typeof t.webSocketDebuggerUrl === "string",
  );
  const preferred =
    pages.find((t) => typeof t.url === "string" && !t.url.startsWith("chrome-extension://")) ||
    pages[0];
  if (!preferred) {
    throw new Error("No active browser page target found for video recording");
  }
  return preferred;
}

function openCdpPageSocket(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let nextId = 1;
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { ws.close(); } catch {}
        reject(new Error("Timed out connecting to CDP page WebSocket"));
      }
    }, 10_000);

    const api = {
      ws,
      onEvent: null,
      onClose: null,
      send(method, params = {}) {
        const id = nextId++;
        return new Promise((res, rej) => {
          if (ws.readyState !== WebSocket.OPEN) {
            rej(new Error("CDP WebSocket is not open"));
            return;
          }
          pending.set(id, { res, rej });
          ws.send(JSON.stringify({ id, method, params }));
        });
      },
      sendNoWait(method, params = {}) {
        if (ws.readyState !== WebSocket.OPEN) return;
        const id = nextId++;
        ws.send(JSON.stringify({ id, method, params }));
      },
      close() {
        for (const [, p] of pending) {
          p.rej(new Error("CDP socket closed"));
        }
        pending.clear();
        try { ws.close(); } catch {}
      },
    };

    ws.addEventListener("open", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(api);
      }
    });

    ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8"));
      } catch {
        return;
      }
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) {
          rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          res(msg.result);
        }
      } else if (typeof msg.method === "string" && typeof api.onEvent === "function") {
        api.onEvent(msg.method, msg.params || {});
      }
    });

    ws.addEventListener("error", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error("CDP page WebSocket connection error"));
      }
    });

    ws.addEventListener("close", () => {
      for (const [, p] of pending) {
        p.rej(new Error("CDP WebSocket closed"));
      }
      pending.clear();
      if (typeof api.onClose === "function") {
        api.onClose();
      }
    });
  });
}

async function startVideoRecording(params) {
  if (activeRecording) {
    const err = new Error(
      `A recording (${activeRecording.recordingId}) is already in progress on this browser instance. Stop it first.`,
    );
    err.statusCode = 409;
    throw err;
  }

  const recordingId =
    typeof params?.recordingId === "string" && RECORDING_ID_RE.test(params.recordingId.trim())
      ? params.recordingId.trim()
      : `rec_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const format = params?.format === "webm" ? "webm" : "mp4";
  const contentType = format === "webm" ? "video/webm" : "video/mp4";
  const fps = Math.max(5, Math.min(30, Math.round(Number(params?.fps) || 15)));
  const quality = Math.max(30, Math.min(100, Math.round(Number(params?.quality) || 80)));
  const maxWidth =
    typeof params?.maxWidth === "number" && Number.isFinite(params.maxWidth)
      ? Math.max(320, Math.min(3840, Math.round(params.maxWidth)))
      : undefined;
  const maxHeight =
    typeof params?.maxHeight === "number" && Number.isFinite(params.maxHeight)
      ? Math.max(240, Math.min(2160, Math.round(params.maxHeight)))
      : undefined;
  const maxDurationSec = Math.max(
    5,
    Math.min(900, Math.round(Number(params?.maxDurationSec) || 300)),
  );

  await waitForCdpReady();
  await ensureBrowsishTabOpen();
  await fs.mkdir(RECORDINGS_DIR, { recursive: true });

  const target = await pickActivePageTarget();
  const outPath = path.join(RECORDINGS_DIR, `${recordingId}.${format}`);

  const ffmpegArgs =
    format === "webm"
      ? [
          "-y",
          "-loglevel",
          "error",
          "-f",
          "image2pipe",
          "-vcodec",
          "mjpeg",
          "-r",
          String(fps),
          "-i",
          "pipe:0",
          "-vf",
          "scale=trunc(iw/2)*2:trunc(ih/2)*2",
          "-c:v",
          "libvpx",
          "-deadline",
          "realtime",
          "-cpu-used",
          "8",
          "-b:v",
          "1M",
          outPath,
        ]
      : [
          "-y",
          "-loglevel",
          "error",
          "-f",
          "image2pipe",
          "-vcodec",
          "mjpeg",
          "-r",
          String(fps),
          "-i",
          "pipe:0",
          "-vf",
          "scale=trunc(iw/2)*2:trunc(ih/2)*2",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          "-movflags",
          "+faststart",
          outPath,
        ];

  const ffmpegProc = spawn(FFMPEG_BIN, ffmpegArgs, {
    stdio: ["pipe", "ignore", "pipe"],
  });
  let ffmpegStderr = "";
  ffmpegProc.stderr?.on("data", (chunk) => {
    if (ffmpegStderr.length < 8192) {
      ffmpegStderr += chunk.toString("utf8");
    }
  });
  ffmpegProc.stdin?.on("error", () => {
    // Ignore EPIPE when stopping early.
  });

  const ffmpegExitPromise = new Promise((resolve) => {
    ffmpegProc.on("close", (code, signal) => resolve({ code, signal }));
    ffmpegProc.on("error", (err) => resolve({ code: -1, error: err }));
  });

  const rec = {
    recordingId,
    format,
    contentType,
    fps,
    quality,
    maxWidth,
    maxHeight,
    maxDurationSec,
    outPath,
    startedAt: Date.now(),
    targetUrl: target.url || "",
    targetTitle: target.title || "",
    ffmpegProc,
    ffmpegExitPromise,
    getStderr: () => ffmpegStderr,
    cdp: null,
    latestFrame: null,
    framesWritten: 0,
    cdpFramesReceived: 0,
    stdinBackpressured: false,
    pumpTimer: null,
    autoStopTimer: null,
    stopping: false,
    stopPromise: null,
  };

  async function attachTarget(targetWsUrl) {
    const cdp = await openCdpPageSocket(targetWsUrl);
    rec.cdp = cdp;
    cdp.onEvent = (method, evParams) => {
      if (method === "Page.screencastFrame" && typeof evParams.data === "string") {
        cdp.sendNoWait("Page.screencastFrameAck", { sessionId: evParams.sessionId });
        rec.latestFrame = Buffer.from(evParams.data, "base64");
        rec.cdpFramesReceived++;
      }
    };
    cdp.onClose = () => {
      if (rec.stopping || activeRecording !== rec) return;
      // Attempt to re-attach if the page/tab switched mid-recording.
      setTimeout(async () => {
        if (rec.stopping || activeRecording !== rec) return;
        try {
          const nextTarget = await pickActivePageTarget();
          await attachTarget(nextTarget.webSocketDebuggerUrl);
        } catch {
          // Will continue repeating last known frame until stopped.
        }
      }, 250);
    };

    await cdp.send("Page.enable");
    // Capture an immediate first frame so static pages still record smoothly.
    try {
      const initial = await cdp.send("Page.captureScreenshot", {
        format: "jpeg",
        quality: rec.quality,
      });
      if (initial && typeof initial.data === "string") {
        rec.latestFrame = Buffer.from(initial.data, "base64");
      }
    } catch {
      // Non-fatal; screencast frames will arrive shortly.
    }
    await cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality: rec.quality,
      everyNthFrame: 1,
      ...(rec.maxWidth ? { maxWidth: rec.maxWidth } : {}),
      ...(rec.maxHeight ? { maxHeight: rec.maxHeight } : {}),
    });
  }

  try {
    await attachTarget(target.webSocketDebuggerUrl);
  } catch (err) {
    try { ffmpegProc.kill("SIGKILL"); } catch {}
    await fs.unlink(outPath).catch(() => {});
    throw err;
  }

  const writeFrame = (buf) => {
    if (rec.stopping || !rec.ffmpegProc.stdin || rec.ffmpegProc.stdin.destroyed) return;
    if (rec.stdinBackpressured) return;
    const ok = rec.ffmpegProc.stdin.write(buf);
    rec.framesWritten++;
    if (!ok) {
      rec.stdinBackpressured = true;
      rec.ffmpegProc.stdin.once("drain", () => {
        rec.stdinBackpressured = false;
      });
    }
  };

  if (rec.latestFrame) {
    writeFrame(rec.latestFrame);
  }

  const intervalMs = Math.max(33, Math.round(1000 / fps));
  rec.pumpTimer = setInterval(() => {
    if (rec.latestFrame) {
      writeFrame(rec.latestFrame);
    }
  }, intervalMs);

  rec.autoStopTimer = setTimeout(() => {
    if (activeRecording === rec && !rec.stopping) {
      void stopVideoRecording(rec.recordingId).catch(() => {});
    }
  }, maxDurationSec * 1000);

  activeRecording = rec;
  return {
    ok: true,
    recordingId: rec.recordingId,
    format: rec.format,
    contentType: rec.contentType,
    fps: rec.fps,
    quality: rec.quality,
    maxDurationSec: rec.maxDurationSec,
    startedAt: rec.startedAt,
    targetUrl: rec.targetUrl,
    targetTitle: rec.targetTitle,
  };
}

function getVideoRecordingStatus() {
  if (!activeRecording) {
    return { active: false };
  }
  return {
    active: true,
    recording: {
      recordingId: activeRecording.recordingId,
      format: activeRecording.format,
      contentType: activeRecording.contentType,
      fps: activeRecording.fps,
      startedAt: activeRecording.startedAt,
      elapsedMs: Math.max(0, Date.now() - activeRecording.startedAt),
      framesWritten: activeRecording.framesWritten,
      cdpFramesReceived: activeRecording.cdpFramesReceived,
      targetUrl: activeRecording.targetUrl,
    },
  };
}

async function stopVideoRecording(expectedId) {
  const rec = activeRecording;
  if (!rec) {
    // If the recording already auto-stopped, return its finalized metadata if present.
    if (expectedId && completedRecordings.has(expectedId)) {
      return completedRecordings.get(expectedId).meta;
    }
    const err = new Error("No video recording is currently active on this browser instance");
    err.statusCode = 404;
    throw err;
  }
  if (expectedId && rec.recordingId !== expectedId) {
    const err = new Error(
      `Active recording is "${rec.recordingId}", not "${expectedId}"`,
    );
    err.statusCode = 409;
    throw err;
  }
  if (rec.stopPromise) {
    return rec.stopPromise;
  }

  rec.stopping = true;
  rec.stopPromise = (async () => {
    if (rec.pumpTimer) {
      clearInterval(rec.pumpTimer);
      rec.pumpTimer = null;
    }
    if (rec.autoStopTimer) {
      clearTimeout(rec.autoStopTimer);
      rec.autoStopTimer = null;
    }

    // Grab one final screenshot if we haven't captured any frame yet.
    if (!rec.latestFrame && rec.cdp) {
      try {
        const snap = await rec.cdp.send("Page.captureScreenshot", {
          format: "jpeg",
          quality: rec.quality,
        });
        if (snap && typeof snap.data === "string") {
          rec.latestFrame = Buffer.from(snap.data, "base64");
        }
      } catch {
        // ignore
      }
    }

    if (rec.cdp) {
      await rec.cdp.send("Page.stopScreencast").catch(() => {});
      rec.cdp.close();
      rec.cdp = null;
    }

    if (rec.ffmpegProc.stdin && !rec.ffmpegProc.stdin.destroyed) {
      if (rec.framesWritten < 2 && rec.latestFrame) {
        while (rec.framesWritten < 2) {
          rec.ffmpegProc.stdin.write(rec.latestFrame);
          rec.framesWritten++;
        }
      }
      rec.ffmpegProc.stdin.end();
    }

    const exitRes = await Promise.race([
      rec.ffmpegExitPromise,
      sleep(30_000).then(() => ({ timeout: true })),
    ]);
    if (exitRes.timeout) {
      try { rec.ffmpegProc.kill("SIGKILL"); } catch {}
      throw new Error("Timed out finalizing video encoding in ffmpeg");
    }
    if (exitRes.code !== 0) {
      await fs.unlink(rec.outPath).catch(() => {});
      throw new Error(
        `ffmpeg exited with code ${exitRes.code}: ${rec.getStderr().trim() || "unknown error"}`,
      );
    }

    const stat = await fs.stat(rec.outPath);
    const endedAt = Date.now();
    const meta = {
      ok: true,
      recordingId: rec.recordingId,
      format: rec.format,
      contentType: rec.contentType,
      fps: rec.fps,
      sizeBytes: stat.size,
      durationMs: Math.max(0, endedAt - rec.startedAt),
      framesWritten: rec.framesWritten,
      cdpFramesReceived: rec.cdpFramesReceived,
      startedAt: rec.startedAt,
      endedAt,
    };

    completedRecordings.set(rec.recordingId, {
      filePath: rec.outPath,
      contentType: rec.contentType,
      meta,
    });
    return meta;
  })().finally(() => {
    if (activeRecording === rec) {
      activeRecording = null;
    }
  });

  return rec.stopPromise;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

const httpServer = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/healthz") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && url.pathname === "/tools") {
      const result = await listPlaywrightTools();
      sendJson(res, 200, result);
      return;
    }

    if (req.method === "POST" && url.pathname === "/call") {
      const body = await readJsonBody(req);
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      if (!name) {
        sendJson(res, 400, {
          isError: true,
          content: [{ type: "text", text: "Missing tool name" }],
        });
        return;
      }
      const result = await callPlaywrightTool(name, body.arguments ?? {});
      sendJson(res, 200, result);
      return;
    }

    if (req.method === "POST" && url.pathname === "/recording/start") {
      const body = await readJsonBody(req);
      const result = await startVideoRecording(body);
      sendJson(res, 200, result);
      return;
    }

    if (req.method === "GET" && url.pathname === "/recording/status") {
      sendJson(res, 200, getVideoRecordingStatus());
      return;
    }

    if (req.method === "POST" && url.pathname === "/recording/stop") {
      const body = await readJsonBody(req);
      const expectedId =
        typeof body?.recordingId === "string" && body.recordingId.trim()
          ? body.recordingId.trim()
          : undefined;
      const result = await stopVideoRecording(expectedId);
      sendJson(res, 200, result);
      return;
    }

    const fileMatch = /^\/recording\/file\/([a-zA-Z0-9._-]+)$/.exec(url.pathname);
    if (fileMatch) {
      const recId = fileMatch[1];
      const entry = completedRecordings.get(recId);
      if (req.method === "GET") {
        if (!entry) {
          sendJson(res, 404, { error: "Recording file not found" });
          return;
        }
        const stat = await fs.stat(entry.filePath);
        res.writeHead(200, {
          "Content-Type": entry.contentType,
          "Content-Length": stat.size,
          "Cache-Control": "no-store",
        });
        const stream = createReadStream(entry.filePath);
        stream.on("error", () => {
          if (!res.headersSent) {
            sendJson(res, 500, { error: "Failed to read recording file" });
          } else {
            res.destroy();
          }
        });
        stream.pipe(res);
        return;
      }
      if (req.method === "DELETE") {
        if (entry) {
          completedRecordings.delete(recId);
          await fs.unlink(entry.filePath).catch(() => {});
        }
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    const status =
      typeof err?.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 600
        ? err.statusCode
        : 500;
    const message = err instanceof Error ? err.message : String(err);
    sendJson(res, status, {
      error: message,
      isError: true,
      content: [{ type: "text", text: `Playwright MCP bridge error: ${message}` }],
    });
  }
});

httpServer.listen(PORT, HOST, () => {
  console.error(`browsish-mcp-bridge listening on http://${HOST}:${PORT} -> ${CDP_ENDPOINT}`);
});

async function shutdown() {
  if (activeRecording) {
    try {
      if (activeRecording.pumpTimer) clearInterval(activeRecording.pumpTimer);
      if (activeRecording.autoStopTimer) clearTimeout(activeRecording.autoStopTimer);
      activeRecording.cdp?.close();
      activeRecording.ffmpegProc?.kill("SIGTERM");
    } catch {}
    activeRecording = null;
  }
  httpServer.close();
  await resetConnection();
  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
