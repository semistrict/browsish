#!/usr/bin/env node
/**
 * High-FPS frame recorder, contact-sheet grid builder, and transient-artifact
 * (e.g. black-flash) analyzer for Browsish and web pages.
 *
 * Captures rendered frames of `#surface` (via 60fps `MediaRecorder` on
 * `canvas.captureStream(60)` or lossless `MediaStreamTrackProcessor`) or full-page
 * frames (via CDP `Page.startScreencast`), optionally taps the read-only BVS `/ws`
 * wire stream to detect `DefineDisplayList` opCount churn, drives configurable
 * scroll/touch sequences, runs per-tile pixel analysis, and renders labeled
 * contact-sheet grids via Chrome's `OffscreenCanvas`.
 *
 * Usage:
 *   node scripts/record-frames.mjs --url http://127.0.0.1:4749/ --out /tmp/browsish-frames
 *
 * Options:
 *   --url <url>                 Page URL to open (required)
 *   --out <dir>                 Output directory (default: /tmp/browsish-frames-<ts>)
 *   --selector <css>            Canvas selector for track capture (default: #surface)
 *   --capture <mode>            Capture backend: recorder | track | screencast (default: recorder)
 *   --net <profile>             Set #net-select profile (direct|broadband|lte|3g|tiny|sat)
 *   --navigate <url>            Navigate via #url-input after connecting
 *   --cycles <n>                Number of scroll passes / bounce cycles (default: 1)
 *   --touch                     Use touch swipe/fling instead of mouseWheel
 *   --color-scheme <mode>       Emulate prefers-color-scheme: light | dark (optional)
 *   --width <px>                Viewport width (default: 1280)
 *   --height <px>               Viewport height (default: 800)
 *   --dpr <n>                   Device scale factor (default: 1)
 *   --settle-ms <ms>            Wait after connection before recording (default: 2500)
 *   --pre-ms <ms>               Record idle frames before scrolling (default: 300)
 *   --post-ms <ms>              Record idle frames after scrolling (default: 1000)
 *   --scroll-steps <n>          Number of wheel events per pass (default: 40)
 *   --scroll-delta <px>         deltaY per wheel event (default: 120)
 *   --scroll-interval-ms <ms>   Delay between wheel events (default: 32)
 *   --bounce                    Also scroll back up after scrolling down
 *   --max-frames <n>            Safety cap on stored frames (default: 400)
 *   --grid-cols <n>             Columns per contact-sheet grid (default: 4)
 *   --grid-rows <n>             Rows per contact-sheet grid (default: 5)
 *   --grid-tile-width <px>      Tile width in grid PNGs (default: 400)
 *   --dedupe                    Skip storing consecutive byte-identical frames
 *   --video                     Also emit slowed-down MP4 via ffmpeg
 *   --bvs-trace                 Tap read-only BVS /ws stream to log DL/Image/Evict events (default: true)
 *   --no-bvs-trace              Disable BVS /ws wire tap
 *   --assert-no-dl-churn        Exit non-zero if DisplayLists drop/restore opCount during scroll
 *   --assert-no-black-flash     Exit non-zero if transient black flash detected
 *   --chrome <path>             Path to Chrome executable
 */

import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import zlib from "node:zlib";

function parseArgs(argv) {
  const opts = {
    url: null,
    out: null,
    selector: "#surface",
    capture: "recorder",
    colorScheme: null,
    net: null,
    navigate: null,
    cycles: 1,
    touch: false,
    width: 1280,
    height: 800,
    dpr: 1,
    settleMs: 2500,
    preMs: 300,
    postMs: 1000,
    scrollSteps: 40,
    scrollDelta: 120,
    scrollIntervalMs: 32,
    bounce: false,
    maxFrames: 400,
    gridCols: 4,
    gridRows: 5,
    gridTileWidth: 400,
    dedupe: false,
    video: false,
    bvsTrace: true,
    assertNoDlChurn: false,
    assertNoBlackFlash: false,
    chrome: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[++i];
    };
    switch (a) {
      case "--url":
        opts.url = next();
        break;
      case "--out":
        opts.out = next();
        break;
      case "--selector":
        opts.selector = next();
        break;
      case "--capture":
        opts.capture = next();
        break;
      case "--color-scheme":
        opts.colorScheme = next();
        break;
      case "--net":
        opts.net = next();
        break;
      case "--navigate":
        opts.navigate = next();
        break;
      case "--cycles":
        opts.cycles = Number(next());
        break;
      case "--touch":
        opts.touch = true;
        break;
      case "--width":
        opts.width = Number(next());
        break;
      case "--height":
        opts.height = Number(next());
        break;
      case "--dpr":
        opts.dpr = Number(next());
        break;
      case "--settle-ms":
        opts.settleMs = Number(next());
        break;
      case "--pre-ms":
        opts.preMs = Number(next());
        break;
      case "--post-ms":
        opts.postMs = Number(next());
        break;
      case "--scroll-steps":
        opts.scrollSteps = Number(next());
        break;
      case "--scroll-delta":
        opts.scrollDelta = Number(next());
        break;
      case "--scroll-interval-ms":
        opts.scrollIntervalMs = Number(next());
        break;
      case "--bounce":
        opts.bounce = true;
        break;
      case "--max-frames":
        opts.maxFrames = Number(next());
        break;
      case "--grid-cols":
        opts.gridCols = Number(next());
        break;
      case "--grid-rows":
        opts.gridRows = Number(next());
        break;
      case "--grid-tile-width":
        opts.gridTileWidth = Number(next());
        break;
      case "--dedupe":
        opts.dedupe = true;
        break;
      case "--video":
        opts.video = true;
        break;
      case "--bvs-trace":
        opts.bvsTrace = true;
        break;
      case "--no-bvs-trace":
        opts.bvsTrace = false;
        break;
      case "--assert-no-dl-churn":
        opts.assertNoDlChurn = true;
        break;
      case "--assert-no-black-flash":
        opts.assertNoBlackFlash = true;
        break;
      case "--chrome":
        opts.chrome = next();
        break;
      case "-h":
      case "--help":
        console.log(fs.readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 39).join("\n"));
        process.exit(0);
      default:
        throw new Error(`Unknown argument: ${a}`);
    }
  }
  if (!opts.url) throw new Error("--url is required");
  if (!opts.out) {
    opts.out = path.join(os.tmpdir(), `browsish-frames-${Date.now()}`);
  }
  return opts;
}

function findChrome(custom) {
  const candidates = [
    custom,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error("Could not find Google Chrome / Chromium binary. Pass --chrome <path>.");
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", (err) => reject(err));
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id) {
          const p = this.pending.get(msg.id);
          if (p) {
            this.pending.delete(msg.id);
            if (msg.error) p.reject(new Error(`CDP ${p.method}: ${msg.error.message}`));
            else p.resolve(msg.result);
          }
        } else if (msg.method) {
          const hs = this.listeners.get(msg.method);
          if (hs) {
            for (const h of hs) h(msg.params);
          }
        }
      });
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, { awaitPromise = true, returnByValue = true } = {}) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise,
      returnByValue,
    });
    if (res.exceptionDetails) {
      const txt =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        JSON.stringify(res.exceptionDetails);
      throw new Error(`Page eval error: ${txt}`);
    }
    return res.result?.value;
  }

  close() {
    try {
      this.ws?.close();
    } catch {}
  }
}

/**
 * Start a tiny local HTTP receiver so the browser page can stream binary PNG
 * frames and rendered contact-sheet grids straight to disk over localhost POST.
 */
async function startFrameReceiver(framesDir, gridsDir) {
  const frames = [];
  const grids = [];
  const server = http.createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Frame-Meta, X-Grid-Name");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "POST" && req.url === "/frame") {
      const meta = JSON.parse(req.headers["x-frame-meta"] || "{}");
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const buf = Buffer.concat(chunks);
        const idx = meta.index;
        const filename = `frame_${String(idx).padStart(4, "0")}.png`;
        fs.writeFileSync(path.join(framesDir, filename), buf);
        frames.push({ ...meta, filename, bytes: buf.length });
        res.writeHead(200);
        res.end("ok");
      });
      return;
    }
    if (req.method === "POST" && req.url === "/grid") {
      const name = path.basename(String(req.headers["x-grid-name"] || "grid.png"));
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const buf = Buffer.concat(chunks);
        fs.mkdirSync(gridsDir, { recursive: true });
        const outPath = path.join(gridsDir, name);
        fs.writeFileSync(outPath, buf);
        grids.push(outPath);
        res.writeHead(200);
        res.end("ok");
      });
      return;
    }
    if (req.method === "POST" && req.url === "/video") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const buf = Buffer.concat(chunks);
        const outPath = path.join(path.dirname(framesDir), "capture.webm");
        fs.writeFileSync(outPath, buf);
        res.writeHead(200);
        res.end("ok");
      });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/frames/")) {
      const name = path.basename(req.url.slice("/frames/".length));
      const p = path.join(framesDir, name);
      if (fs.existsSync(p)) {
        res.writeHead(200, { "Content-Type": "image/png" });
        fs.createReadStream(p).pipe(res);
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, port, frames, grids };
}

/**
 * Analyze per-frame tile stats to flag sudden transient black rectangles
 * (e.g., an image area turning near-black for 1..N frames then recovering).
 */
function detectBlackFlashes(frames) {
  // Each frame has `tiles`: array of { blackRatio, meanLuma, pureBlackRatio }
  // across a cols x rows grid covering the canvas.
  const events = [];
  const flaggedFrameIndices = new Set();

  if (frames.length < 3) return { events, flaggedFrames: [] };

  // 1) Look for frame-level sudden spike in pure-black area that later drops back down.
  // 2) Also look at tile-level: a tile that jumps from pureBlackRatio < 0.15 to > 0.65
  //    and returns to < 0.25 within 15 frames (or even shifts down by 1-2 rows when scrolling).
  for (let i = 1; i < frames.length; i++) {
    const prev = frames[i - 1];
    const cur = frames[i];
    const blackDelta = cur.pureBlackRatio - prev.pureBlackRatio;
    const tileCols = cur.tileCols || 16;
    const tileRows = cur.tileRows || 10;

    // Count how many tiles are predominantly pure black (>= 70% pixels RGB < 8)
    // and check if the count of pure-black tiles jumped sharply and later drops.
    const prevBlackTiles = prev.tiles ? prev.tiles.filter((t) => t.pureBlackRatio >= 0.7).length : 0;
    const curBlackTiles = cur.tiles ? cur.tiles.filter((t) => t.pureBlackRatio >= 0.7).length : 0;
    const tileJump = curBlackTiles - prevBlackTiles;

    // Look ahead up to 20 frames (or ~1.5s) to see if those black tiles recover
    // (pureBlackRatio drops back down by at least 60% of the jump).
    if (blackDelta >= 0.015 || tileJump >= 2) {
      let peakIdx = i;
      let peakRatio = cur.pureBlackRatio;
      let peakTiles = curBlackTiles;
      let recoverIdx = -1;
      const baseRatio = prev.pureBlackRatio;
      const baseTiles = prevBlackTiles;
      for (let j = i; j < Math.min(frames.length, i + 25); j++) {
        const fj = frames[j];
        const bt = fj.tiles ? fj.tiles.filter((t) => t.pureBlackRatio >= 0.7).length : 0;
        if (fj.pureBlackRatio > peakRatio) {
          peakRatio = fj.pureBlackRatio;
          peakIdx = j;
        }
        if (bt > peakTiles) peakTiles = bt;
        if (
          j > i &&
          (fj.pureBlackRatio <= baseRatio + (peakRatio - baseRatio) * 0.45 ||
            (peakTiles - baseTiles >= 2 && bt <= baseTiles + Math.floor((peakTiles - baseTiles) * 0.4)))
        ) {
          recoverIdx = j;
          break;
        }
      }

      if (recoverIdx !== -1) {
        // Compute bounding box of pure-black tiles at peak frame
        const peakFrame = frames[peakIdx];
        let minC = tileCols,
          maxC = -1,
          minR = tileRows,
          maxR = -1;
        if (peakFrame.tiles) {
          for (let r = 0; r < tileRows; r++) {
            for (let c = 0; c < tileCols; c++) {
              const t = peakFrame.tiles[r * tileCols + c];
              if (t && t.pureBlackRatio >= 0.7) {
                if (c < minC) minC = c;
                if (c > maxC) maxC = c;
                if (r < minR) minR = r;
                if (r > maxR) maxR = r;
              }
            }
          }
        }
        const ev = {
          startFrame: frames[i].index,
          peakFrame: frames[peakIdx].index,
          recoverFrame: frames[recoverIdx].index,
          durationFrames: recoverIdx - i,
          durationMs: Math.round(frames[recoverIdx].tMs - frames[i].tMs),
          baseBlackRatio: Number(baseRatio.toFixed(4)),
          peakBlackRatio: Number(peakRatio.toFixed(4)),
          blackJumpRatio: Number((peakRatio - baseRatio).toFixed(4)),
          baseBlackTiles: baseTiles,
          peakBlackTiles: peakTiles,
          peakTileBBox: maxC >= 0 ? { minC, minR, maxC, maxR, tileCols, tileRows } : null,
        };
        // Avoid duplicate overlapping events
        const last = events[events.length - 1];
        if (!last || ev.startFrame >= last.recoverFrame) {
          events.push(ev);
          for (let k = i; k < recoverIdx; k++) {
            flaggedFrameIndices.add(frames[k].index);
          }
        }
      }
    }
  }

  // Also check for any frame with a contiguous block of >= 3 pure-black tiles (>= 85% pure black)
  // even if scrolling carried it offscreen before recovery.
  const largeBlackBlocks = [];
  for (const f of frames) {
    if (!f.tiles) continue;
    const cols = f.tileCols || 16;
    const rows = f.tileRows || 10;
    const visited = new Uint8Array(cols * rows);
    let maxCluster = 0;
    let bestBox = null;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        if (visited[idx] || f.tiles[idx].pureBlackRatio < 0.85) continue;
        const q = [[r, c]];
        visited[idx] = 1;
        let count = 0;
        let minC = c,
          maxC = c,
          minR = r,
          maxR = r;
        while (q.length) {
          const [cr, cc] = q.pop();
          count++;
          if (cc < minC) minC = cc;
          if (cc > maxC) maxC = cc;
          if (cr < minR) minR = cr;
          if (cr > maxR) maxR = cr;
          for (const [dr, dc] of [
            [1, 0],
            [-1, 0],
            [0, 1],
            [0, -1],
          ]) {
            const nr = cr + dr;
            const nc = cc + dc;
            if (nr >= 0 && nr < rows && nc >= 0 && nc < cols) {
              const ni = nr * cols + nc;
              if (!visited[ni] && f.tiles[ni].pureBlackRatio >= 0.85) {
                visited[ni] = 1;
                q.push([nr, nc]);
              }
            }
          }
        }
        if (count > maxCluster) {
          maxCluster = count;
          bestBox = { minC, minR, maxC, maxR };
        }
      }
    }
    if (maxCluster >= 3) {
      largeBlackBlocks.push({
        frame: f.index,
        tMs: Math.round(f.tMs),
        tiles: maxCluster,
        pureBlackRatio: Number(f.pureBlackRatio.toFixed(4)),
        bbox: bestBox,
      });
    }
  }

  return {
    events,
    flaggedFrames: [...flaggedFrameIndices].sort((a, b) => a - b),
    largeBlackBlocks,
  };
}

async function buildContactSheetsInChrome(cdp, receiverPort, frames, opts, flaggedSet) {
  const perGrid = opts.gridCols * opts.gridRows;
  const gridPlans = [];
  for (let start = 0; start < frames.length; start += perGrid) {
    const slice = frames.slice(start, start + perGrid).map((f) => ({
      index: f.index,
      tMs: Math.round(f.tMs),
      filename: f.filename,
      pureBlackRatio: f.pureBlackRatio,
      flagged: flaggedSet.has(f.index),
    }));
    const gridIdx = Math.floor(start / perGrid) + 1;
    gridPlans.push({
      name: `grid_${String(gridIdx).padStart(2, "0")}.png`,
      slice,
    });
  }

  return cdp.evaluate(`(async () => {
    const plans = ${JSON.stringify(gridPlans)};
    const cols = ${JSON.stringify(opts.gridCols)};
    const rows = ${JSON.stringify(opts.gridRows)};
    const tileW = ${JSON.stringify(opts.gridTileWidth)};
    const baseUrl = "http://127.0.0.1:${receiverPort}";
    const pad = 6;
    const headerH = 22;
    const written = [];

    for (const plan of plans) {
      const bitmaps = [];
      for (const item of plan.slice) {
        const resp = await fetch(baseUrl + "/frames/" + item.filename);
        const blob = await resp.blob();
        bitmaps.push(await createImageBitmap(blob));
      }
      if (!bitmaps.length) continue;
      const aspect = bitmaps[0].height / Math.max(1, bitmaps[0].width);
      const tileH = Math.round(tileW * aspect);
      const cellW = tileW + 4;
      const cellH = tileH + headerH + 4;
      const usedRows = Math.ceil(bitmaps.length / cols);
      const canvasW = pad + cols * (cellW + pad);
      const canvasH = pad + usedRows * (cellH + pad);

      const canvas = new OffscreenCanvas(canvasW, canvasH);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#0f172a";
      ctx.fillRect(0, 0, canvasW, canvasH);
      ctx.font = "bold 12px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.textBaseline = "middle";

      for (let k = 0; k < bitmaps.length; k++) {
        const item = plan.slice[k];
        const bm = bitmaps[k];
        const col = k % cols;
        const row = Math.floor(k / cols);
        const x = pad + col * (cellW + pad);
        const y = pad + row * (cellH + pad);

        ctx.fillStyle = item.flagged ? "#ef4444" : "#334155";
        ctx.fillRect(x, y, cellW, cellH);

        ctx.fillStyle = item.flagged ? "#991b1b" : "#111827";
        ctx.fillRect(x + 2, y + 2, tileW, headerH);

        ctx.fillStyle = "#f8fafc";
        const blk = (item.pureBlackRatio * 100).toFixed(1);
        const label = "#" + String(item.index).padStart(3, "0") + "  t=" + item.tMs + "ms  blk=" + blk + "%" + (item.flagged ? " [FLASH]" : "");
        ctx.fillText(label, x + 7, y + 2 + headerH / 2);

        ctx.drawImage(bm, x + 2, y + 2 + headerH, tileW, tileH);
        bm.close();
      }

      const outBlob = await canvas.convertToBlob({ type: "image/png" });
      await fetch(baseUrl + "/grid", {
        method: "POST",
        headers: { "Content-Type": "image/png", "X-Grid-Name": plan.name },
        body: outBlob,
      });
      written.push(plan.name);
    }
    return written;
  })()`);
}

function startBvsWireTap(pageUrl, width, height, dpr) {
  let wsUrl;
  let origin;
  try {
    const u = new URL(pageUrl);
    origin = u.origin;
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    u.pathname = u.pathname.replace(/\/$/, "") + "/ws";
    u.search = "";
    u.hash = "";
    wsUrl = u.toString();
  } catch {
    return null;
  }

  const events = [];
  const counts = {};
  let recordingT0 = 0;
  let connected = false;
  const ws = new WebSocket(wsUrl, {
    headers: { origin, "x-browsish-readonly": "1" },
  });
  ws.binaryType = "arraybuffer";
  ws.addEventListener("open", () => {
    connected = true;
    const name = Buffer.from("browsish-record-frames-tap");
    const payload = Buffer.alloc(14 + name.length);
    payload.writeFloatLE(width, 0);
    payload.writeFloatLE(height, 4);
    payload.writeFloatLE(dpr, 8);
    payload.writeUInt16LE(name.length, 12);
    name.copy(payload, 14);
    const env = Buffer.alloc(10 + payload.length);
    env.writeUInt16LE(0x4256, 0);
    env.writeUInt8(1, 2);
    env.writeUInt8(0x80, 3);
    env.writeUInt32LE(payload.length, 6);
    payload.copy(env, 10);
    ws.send(env);
  });
  ws.addEventListener("error", () => {});
  ws.addEventListener("message", (ev) => {
    const buf = Buffer.from(ev.data);
    if (buf.length < 10) return;
    const msgType = buf.readUInt8(3);
    const flags = buf.readUInt8(4);
    const payloadLen = buf.readUInt32LE(6);
    const raw = buf.subarray(10, 10 + payloadLen);
    let p;
    try {
      p = flags & 1 ? Buffer.from(zlib.zstdDecompressSync(raw)) : raw;
    } catch {
      return;
    }
    const typeNames = {
      1: "HelloAck",
      2: "DefineFont",
      3: "DefineImage",
      4: "DefineDisplayList",
      5: "EvictResources",
      6: "SceneFrame",
      7: "ExtTex",
      8: "A11y",
      9: "TabState",
    };
    const name = typeNames[msgType] || `0x${msgType.toString(16)}`;
    counts[name] = (counts[name] || 0) + 1;
    const now = Date.now();
    const tMs = recordingT0 ? now - recordingT0 : null;
    if (msgType === 3) {
      events.push({
        tMs,
        duringRecord: recordingT0 > 0,
        type: "DefineImage",
        id: p.readBigUInt64LE(0).toString(16),
        enc: p.readUInt8(8),
        w: p.readUInt32LE(9),
        h: p.readUInt32LE(13),
        bytes: payloadLen,
      });
    } else if (msgType === 4) {
      const id = p.readBigUInt64LE(0).toString(16);
      const bounds = [
        Math.round(p.readFloatLE(8)),
        Math.round(p.readFloatLE(12)),
        Math.round(p.readFloatLE(16)),
        Math.round(p.readFloatLE(20)),
      ];
      const opCount = p.readUInt32LE(24);
      events.push({
        tMs,
        duringRecord: recordingT0 > 0,
        type: "DefineDisplayList",
        id,
        bounds,
        opCount,
        bytes: payloadLen,
      });
    } else if (msgType === 5) {
      const fc = p.readUInt16LE(0);
      let off = 2 + fc * 8;
      const ic = p.readUInt16LE(off);
      off += 2;
      const images = [];
      for (let i = 0; i < ic; i++) {
        images.push(p.readBigUInt64LE(off).toString(16));
        off += 8;
      }
      const dc = p.readUInt16LE(off);
      off += 2;
      const displayLists = [];
      for (let i = 0; i < dc; i++) {
        displayLists.push(p.readBigUInt64LE(off).toString(16));
        off += 8;
      }
      events.push({ tMs, duringRecord: recordingT0 > 0, type: "EvictResources", fonts: fc, images, displayLists });
    } else if (msgType === 6) {
      const seq = Number(p.readBigUInt64LE(0));
      const snCount = p.readUInt16LE(32);
      let off = 34;
      let sy = 0;
      for (let i = 0; i < snCount; i++) {
        const scrollY = p.readFloatLE(off + 36);
        if (i === 0) sy = Math.round(scrollY);
        off += 40;
      }
      const lCount = p.readUInt16LE(off);
      events.push({ tMs, duringRecord: recordingT0 > 0, type: "SceneFrame", seq, sy, lCount });
    }
  });

  return {
    markRecordStart() {
      recordingT0 = Date.now();
    },
    stop() {
      try {
        ws.close();
      } catch {}
      // Analyze DisplayList opCount churn during active recording:
      // detect any DL whose opCount drops or rises during scroll (e.g., content-visibility:auto
      // stripping/restoring DrawImageRect ops as elements leave/enter viewport).
      const dlHistory = new Map();
      for (const e of events) {
        if (e.type !== "DefineDisplayList") continue;
        let hist = dlHistory.get(e.id);
        if (!hist) {
          hist = [];
          dlHistory.set(e.id, hist);
        }
        hist.push({ tMs: e.tMs, duringRecord: e.duringRecord, opCount: e.opCount, bounds: e.bounds });
      }
      const dlChurnEvents = [];
      for (const [id, hist] of dlHistory.entries()) {
        const during = hist.filter((h) => h.duringRecord);
        if (during.length === 0) continue;
        const allCounts = hist.map((h) => h.opCount);
        const minOps = Math.min(...allCounts);
        const maxOps = Math.max(...allCounts);
        if (maxOps > minOps) {
          dlChurnEvents.push({
            displayListId: id,
            bounds: hist[hist.length - 1].bounds,
            minOps,
            maxOps,
            updatesDuringRecord: during.length,
            sequence: hist.map((h) => (h.duringRecord ? `${h.opCount}@${h.tMs}ms` : `${h.opCount}@init`)),
          });
        }
      }
      const imagesDuringRecord = events.filter((e) => e.duringRecord && e.type === "DefineImage").length;
      const evictsDuringRecord = events.filter((e) => e.duringRecord && e.type === "EvictResources").length;
      const dlsDuringRecord = events.filter((e) => e.duringRecord && e.type === "DefineDisplayList").length;
      return {
        connected,
        counts,
        dlsDuringRecord,
        imagesDuringRecord,
        evictsDuringRecord,
        dlChurnEvents,
        events: events.filter((e) => e.duringRecord),
      };
    },
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const chromePath = findChrome(opts.chrome);

  fs.mkdirSync(opts.out, { recursive: true });
  const framesDir = path.join(opts.out, "frames");
  const gridsDir = path.join(opts.out, "grids");
  fs.mkdirSync(framesDir, { recursive: true });
  // Clean previous frames if reusing directory
  for (const f of fs.readdirSync(framesDir)) {
    if (f.endsWith(".png")) fs.unlinkSync(path.join(framesDir, f));
  }

  const receiver = await startFrameReceiver(framesDir, gridsDir);
  const cdpPort = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "browsish-rec-chrome-"));

  const chromeArgs = [
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${userDataDir}`,
    "--headless=new",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    `--window-size=${opts.width},${opts.height}`,
    "about:blank",
  ];

  const chromeProc = spawn(chromePath, chromeArgs, {
    stdio: ["ignore", "pipe", "pipe"],
  });

  const consoleLogs = [];
  const wheelEvents = [];
  let cdp = null;
  let bvsTap = null;

  try {
    // Wait for CDP endpoint
    let target = null;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      try {
        const list = await fetchJson(`http://127.0.0.1:${cdpPort}/json/list`);
        target = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (target) break;
      } catch {}
      await sleep(100);
    }
    if (!target) throw new Error("Timed out waiting for Chrome CDP");

    cdp = new CDPClient(target.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: opts.width,
      height: opts.height,
      deviceScaleFactor: opts.dpr,
      mobile: opts.touch,
    });
    if (opts.touch) {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    }

    if (opts.colorScheme === "light" || opts.colorScheme === "dark") {
      await cdp.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: opts.colorScheme }],
      });
    }

    cdp.on("Runtime.consoleAPICalled", (p) => {
      const text = (p.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
      consoleLogs.push({ t: Date.now(), type: p.type, text });
    });

    console.log(`[record-frames] Navigating to ${opts.url} (${opts.width}x${opts.height} @${opts.dpr}x)`);
    await cdp.send("Page.navigate", { url: opts.url });

    // Wait for canvas, Browsish connection, and CanvasKit boot
    const waitDeadline = Date.now() + 25000;
    while (Date.now() < waitDeadline) {
      const state = await cdp.evaluate(`(() => {
        const c = document.querySelector(${JSON.stringify(opts.selector)});
        const pill = document.getElementById("status-pill");
        const hud = document.getElementById("hud");
        return {
          ready: document.readyState,
          hasCanvas: Boolean(c && c.width > 0 && c.height > 0),
          canvasW: c ? c.width : 0,
          canvasH: c ? c.height : 0,
          pill: pill ? pill.textContent.trim() : "",
          hud: hud ? hud.textContent.trim() : "",
        };
      })()`);
      const hudReady = !state.hud || !/booting/i.test(state.hud);
      if (state.hasCanvas && hudReady && (!state.pill || /connected|live|ws|h3|wt/i.test(state.pill))) {
        console.log(`[record-frames] Ready: canvas=${state.canvasW}x${state.canvasH} status="${state.pill}"`);
        break;
      }
      await sleep(200);
    }

    if (opts.net) {
      const applied = await cdp.evaluate(`(() => {
        const sel = document.getElementById("net-select");
        if (!sel) return null;
        sel.value = ${JSON.stringify(opts.net)};
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        return sel.value;
      })()`);
      console.log(`[record-frames] Net profile set to: ${applied}`);
    }

    if (opts.navigate) {
      await cdp.evaluate(`(() => {
        const input = document.getElementById("url-input");
        const form = document.getElementById("url-form");
        if (!input || !form) throw new Error("URL bar not found");
        input.value = ${JSON.stringify(opts.navigate)};
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      })()`);
      console.log(`[record-frames] Navigated Browsish tab to: ${opts.navigate}`);
    }

    console.log(`[record-frames] Settling for ${opts.settleMs}ms...`);
    await sleep(opts.settleMs);
    const hudStart = await cdp.evaluate(`document.getElementById("hud")?.textContent || ""`);
    if (hudStart) console.log(`[record-frames] HUD: ${hudStart.replace(/\s+/g, " ").trim()}`);

    if (opts.bvsTrace) {
      bvsTap = startBvsWireTap(opts.url, opts.width, opts.height, opts.dpr);
      await sleep(150);
    }

    const screencastFrames = [];
    let recordingStartWall = Date.now();

    if (opts.capture === "recorder") {
      const started = await cdp.evaluate(`(() => {
        const canvas = document.querySelector(${JSON.stringify(opts.selector)});
        if (!canvas) throw new Error("Canvas selector not found: " + ${JSON.stringify(opts.selector)});
        const stream = canvas.captureStream(60);
        const mimeType = MediaRecorder.isTypeSupported("video/webm;codecs=vp8")
          ? "video/webm;codecs=vp8"
          : "video/webm";
        const mr = new MediaRecorder(stream, {
          mimeType,
          videoBitsPerSecond: 40_000_000,
        });
        const chunks = [];
        mr.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) chunks.push(e.data);
        };
        const stopped = new Promise((resolve) => {
          mr.onstop = () => resolve();
        });
        mr.start(100);
        window.__browsishMediaRec = { mr, stream, chunks, stopped, t0: performance.now(), mimeType };
        return { ok: true, canvasW: canvas.width, canvasH: canvas.height, mimeType };
      })()`);
      console.log(`[record-frames] MediaRecorder started (${started.mimeType}) on ${started.canvasW}x${started.canvasH}`);
    } else if (opts.capture === "screencast") {
      let scIdx = 0;
      const t0 = Date.now();
      cdp.on("Page.screencastFrame", async (p) => {
        // Ack immediately so Chrome doesn't stall next compositor frame
        cdp.send("Page.screencastFrameAck", { sessionId: p.sessionId }).catch(() => {});
        if (scIdx >= opts.maxFrames) return;
        const idx = scIdx++;
        const buf = Buffer.from(p.data, "base64");
        const filename = `frame_${String(idx).padStart(4, "0")}.png`;
        fs.writeFileSync(path.join(framesDir, filename), buf);
        screencastFrames.push({
          index: idx,
          tMs: Date.now() - t0,
          filename,
          bytes: buf.length,
          pureBlackRatio: 0,
          meanLuma: 0,
          tiles: [],
          tileCols: 16,
          tileRows: 10,
        });
      });
      await cdp.send("Page.startScreencast", {
        format: "png",
        everyNthFrame: 1,
      });
    } else {
      // Zero-drop 60fps canvas capture via MediaStreamTrackProcessor
      const started = await cdp.evaluate(`(() => {
        const canvas = document.querySelector(${JSON.stringify(opts.selector)});
        if (!canvas) throw new Error("Canvas selector not found: " + ${JSON.stringify(opts.selector)});
        if (typeof MediaStreamTrackProcessor === "undefined") {
          throw new Error("MediaStreamTrackProcessor not supported in this Chrome");
        }
        const stream = canvas.captureStream(60);
        const track = stream.getVideoTracks()[0];
        const processor = new MediaStreamTrackProcessor({ track });
        const reader = processor.readable.getReader();

        const state = {
          running: true,
          t0: performance.now(),
          rawCount: 0,
          storedCount: 0,
          droppedMax: 0,
          frames: [], // { index, tMs, pureBlackRatio, nearBlackRatio, meanLuma, tileCols, tileRows, tiles, imageData, width, height }
          lastHash: null,
          error: null,
        };
        window.__browsishRecorder = { state, track, reader, stream };

        const TILE_COLS = 16;
        const TILE_ROWS = 10;
        const maxFrames = ${JSON.stringify(opts.maxFrames)};
        const dedupe = ${JSON.stringify(opts.dedupe)};
        let workCanvas = null;
        let workCtx = null;

        (async () => {
          try {
            while (state.running) {
              const { value: frame, done } = await reader.read();
              if (done || !frame) break;
              const now = performance.now();
              state.rawCount++;
              try {
                const w = frame.displayWidth || frame.codedWidth;
                const h = frame.displayHeight || frame.codedHeight;
                if (!workCanvas || workCanvas.width !== w || workCanvas.height !== h) {
                  workCanvas = new OffscreenCanvas(w, h);
                  workCtx = workCanvas.getContext("2d", { willReadFrequently: true });
                }
                workCtx.drawImage(frame, 0, 0, w, h);
                const img = workCtx.getImageData(0, 0, w, h);
                const d = img.data;

                // Fast sample hash for optional dedupe + exact pixel/tile stats
                let hash = 2166136261 >>> 0;
                const step = 4; // sample every 2px in x and y? No, analyze every 2nd pixel in x & y (4x faster, still catches every 2x2 patch)
                let pureBlack = 0;
                let nearBlack = 0;
                let lumaSum = 0;
                let totalSampled = 0;

                const tileTotal = new Uint32Array(TILE_COLS * TILE_ROWS);
                const tilePureBlack = new Uint32Array(TILE_COLS * TILE_ROWS);
                const tileLuma = new Float64Array(TILE_COLS * TILE_ROWS);

                for (let y = 0; y < h; y += 2) {
                  const tr = Math.min(TILE_ROWS - 1, Math.floor((y * TILE_ROWS) / h));
                  const rowOff = y * w * 4;
                  for (let x = 0; x < w; x += 2) {
                    const off = rowOff + x * 4;
                    const r = d[off];
                    const g = d[off + 1];
                    const b = d[off + 2];
                    const a = d[off + 3];
                    const tc = Math.min(TILE_COLS - 1, Math.floor((x * TILE_COLS) / w));
                    const ti = tr * TILE_COLS + tc;
                    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
                    tileTotal[ti]++;
                    tileLuma[ti] += luma;
                    lumaSum += luma;
                    totalSampled++;
                    // Pure black (or transparent-over-black canvas background)
                    if ((r <= 6 && g <= 6 && b <= 6) || a <= 10) {
                      pureBlack++;
                      tilePureBlack[ti]++;
                    }
                    if (r <= 16 && g <= 16 && b <= 16) {
                      nearBlack++;
                    }
                    if (((x | y) & 15) === 0) {
                      hash = Math.imul(hash ^ ((r << 16) | (g << 8) | b), 16777619) >>> 0;
                    }
                  }
                }

                if (dedupe && state.lastHash === hash) {
                  continue;
                }
                state.lastHash = hash;

                if (state.storedCount >= maxFrames) {
                  state.droppedMax++;
                  continue;
                }

                const tiles = new Array(TILE_COLS * TILE_ROWS);
                for (let ti = 0; ti < tiles.length; ti++) {
                  const n = tileTotal[ti] || 1;
                  tiles[ti] = {
                    pureBlackRatio: Number((tilePureBlack[ti] / n).toFixed(4)),
                    meanLuma: Number((tileLuma[ti] / n).toFixed(1)),
                  };
                }

                const idx = state.storedCount++;
                // Capture PNG blob asynchronously on a dedicated OffscreenCanvas copy
                const pngCanvas = new OffscreenCanvas(w, h);
                const pngCtx = pngCanvas.getContext("2d");
                pngCtx.putImageData(img, 0, 0);
                const blobPromise = pngCanvas.convertToBlob({ type: "image/png" });

                state.frames.push({
                  index: idx,
                  rawFrame: state.rawCount,
                  tMs: Number((now - state.t0).toFixed(2)),
                  videoTimestampUs: frame.timestamp ?? null,
                  width: w,
                  height: h,
                  pureBlackRatio: Number((pureBlack / Math.max(1, totalSampled)).toFixed(5)),
                  nearBlackRatio: Number((nearBlack / Math.max(1, totalSampled)).toFixed(5)),
                  meanLuma: Number((lumaSum / Math.max(1, totalSampled)).toFixed(2)),
                  tileCols: TILE_COLS,
                  tileRows: TILE_ROWS,
                  tiles,
                  blobPromise,
                });
              } finally {
                frame.close();
              }
            }
          } catch (err) {
            state.error = String(err && err.stack ? err.stack : err);
          }
        })();
        return { ok: true, canvasW: canvas.width, canvasH: canvas.height };
      })()`);
      console.log(`[record-frames] Track recorder started on ${started.canvasW}x${started.canvasH}`);
    }

    recordingStartWall = Date.now();
    bvsTap?.markRecordStart();
    if (opts.preMs > 0) await sleep(opts.preMs);

    // Drive wheel scrolling over center of canvas
    const cx = Math.floor(opts.width / 2);
    const cy = Math.floor(opts.height / 2);
    console.log(
      `[record-frames] Scrolling down: ${opts.scrollSteps} steps x ${opts.scrollDelta}px every ${opts.scrollIntervalMs}ms` +
        (opts.bounce ? " (+ bounce back up)" : ""),
    );

    const doScrollPass = async (deltaY, label) => {
      if (opts.touch) {
        // Dispatch vertical touch swipe gestures (finger moves opposite to scroll direction)
        const swipes = Math.max(1, Math.round(opts.scrollSteps / 8));
        const swipeDist = Math.min(Math.floor(opts.height * 0.55), Math.abs(deltaY) * 6);
        const sign = deltaY > 0 ? -1 : 1; // scroll down => drag finger up
        for (let k = 0; k < swipes; k++) {
          const y0 = Math.floor(opts.height * (deltaY > 0 ? 0.72 : 0.28));
          const steps = 8;
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: [{ x: cx, y: y0, id: 1 }],
          });
          for (let s = 1; s <= steps; s++) {
            const y = Math.round(y0 + (sign * swipeDist * s) / steps);
            wheelEvents.push({ pass: label, step: k * steps + s, tMs: Date.now() - recordingStartWall, deltaY });
            await cdp.send("Input.dispatchTouchEvent", {
              type: "touchMove",
              touchPoints: [{ x: cx, y, id: 1 }],
            });
            await sleep(opts.scrollIntervalMs);
          }
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchEnd",
            touchPoints: [],
          });
          await sleep(180);
        }
        return;
      }
      for (let s = 0; s < opts.scrollSteps; s++) {
        const tMs = Date.now() - recordingStartWall;
        wheelEvents.push({ pass: label, step: s, tMs, deltaY });
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: cx,
          y: cy,
          deltaX: 0,
          deltaY,
        });
        await sleep(opts.scrollIntervalMs);
      }
    };

    for (let c = 0; c < opts.cycles; c++) {
      await doScrollPass(opts.scrollDelta, `down-${c}`);
      if (opts.bounce) {
        await sleep(300);
        await doScrollPass(-opts.scrollDelta, `up-${c}`);
        if (c + 1 < opts.cycles) await sleep(250);
      }
    }

    if (opts.postMs > 0) await sleep(opts.postMs);
    const bvsTrace = bvsTap ? bvsTap.stop() : null;
    bvsTap = null;

    let framesMeta = [];
    if (opts.capture === "recorder") {
      const recInfo = await cdp.evaluate(`(async () => {
        const rec = window.__browsishMediaRec;
        const durationMs = performance.now() - rec.t0;
        rec.mr.stop();
        await rec.stopped;
        for (const t of rec.stream.getTracks()) t.stop();
        const blob = new Blob(rec.chunks, { type: rec.mimeType });
        await fetch("http://127.0.0.1:${receiver.port}/video", {
          method: "POST",
          headers: { "Content-Type": rec.mimeType },
          body: blob,
        });
        return { bytes: blob.size, durationMs };
      })()`);
      const webmPath = path.join(opts.out, "capture.webm");
      console.log(`[record-frames] Recorded ${(recInfo.bytes / 1024).toFixed(1)} KiB WebM over ${Math.round(recInfo.durationMs)}ms; extracting frames...`);
      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-loglevel",
          "error",
          "-i",
          webmPath,
          "-fps_mode",
          "passthrough",
          "-start_number",
          "0",
          path.join(framesDir, "frame_%04d.png"),
        ],
        { stdio: "inherit" },
      );
      const ptsLines = execFileSync(
        "ffprobe",
        [
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-show_entries",
          "frame=best_effort_timestamp_time,pts_time",
          "-of",
          "csv=p=0",
          webmPath,
        ],
        { encoding: "utf8" },
      )
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);

      const pngFiles = fs
        .readdirSync(framesDir)
        .filter((f) => /^frame_\d+\.png$/.test(f))
        .sort();
      const rawList = pngFiles.slice(0, opts.maxFrames).map((filename, i) => {
        const ptsSec = parseFloat((ptsLines[i] || "0").split(",")[0]);
        return {
          index: i,
          filename,
          tMs: Number.isFinite(ptsSec) ? Number((ptsSec * 1000).toFixed(1)) : i * 16.7,
        };
      });

      // Analyze extracted PNGs inside Chrome's OffscreenCanvas (post-capture, zero impact on FPS)
      framesMeta = await cdp.evaluate(`(async () => {
        const list = ${JSON.stringify(rawList)};
        const dedupe = ${JSON.stringify(opts.dedupe)};
        const baseUrl = "http://127.0.0.1:${receiver.port}";
        const TILE_COLS = 16;
        const TILE_ROWS = 10;
        let canvas = null;
        let ctx = null;
        let lastHash = null;
        const out = [];
        for (const item of list) {
          const resp = await fetch(baseUrl + "/frames/" + item.filename);
          const blob = await resp.blob();
          const bm = await createImageBitmap(blob);
          const w = bm.width;
          const h = bm.height;
          if (!canvas || canvas.width !== w || canvas.height !== h) {
            canvas = new OffscreenCanvas(w, h);
            ctx = canvas.getContext("2d", { willReadFrequently: true });
          }
          ctx.drawImage(bm, 0, 0);
          bm.close();
          const d = ctx.getImageData(0, 0, w, h).data;
          let hash = 2166136261 >>> 0;
          let pureBlack = 0;
          let nearBlack = 0;
          let lumaSum = 0;
          let totalSampled = 0;
          const tileTotal = new Uint32Array(TILE_COLS * TILE_ROWS);
          const tilePureBlack = new Uint32Array(TILE_COLS * TILE_ROWS);
          const tileLuma = new Float64Array(TILE_COLS * TILE_ROWS);

          for (let y = 0; y < h; y += 2) {
            const tr = Math.min(TILE_ROWS - 1, Math.floor((y * TILE_ROWS) / h));
            const rowOff = y * w * 4;
            for (let x = 0; x < w; x += 2) {
              const off = rowOff + x * 4;
              const r = d[off];
              const g = d[off + 1];
              const b = d[off + 2];
              const a = d[off + 3];
              const tc = Math.min(TILE_COLS - 1, Math.floor((x * TILE_COLS) / w));
              const ti = tr * TILE_COLS + tc;
              const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
              tileTotal[ti]++;
              tileLuma[ti] += luma;
              lumaSum += luma;
              totalSampled++;
              if ((r <= 6 && g <= 6 && b <= 6) || a <= 10) {
                pureBlack++;
                tilePureBlack[ti]++;
              }
              if (r <= 16 && g <= 16 && b <= 16) nearBlack++;
              if (((x | y) & 15) === 0) {
                hash = Math.imul(hash ^ ((r << 16) | (g << 8) | b), 16777619) >>> 0;
              }
            }
          }
          if (dedupe && lastHash === hash) continue;
          lastHash = hash;
          const tiles = new Array(TILE_COLS * TILE_ROWS);
          for (let ti = 0; ti < tiles.length; ti++) {
            const n = tileTotal[ti] || 1;
            tiles[ti] = {
              pureBlackRatio: Number((tilePureBlack[ti] / n).toFixed(4)),
              meanLuma: Number((tileLuma[ti] / n).toFixed(1)),
            };
          }
          out.push({
            index: item.index,
            tMs: item.tMs,
            filename: item.filename,
            width: w,
            height: h,
            pureBlackRatio: Number((pureBlack / Math.max(1, totalSampled)).toFixed(5)),
            nearBlackRatio: Number((nearBlack / Math.max(1, totalSampled)).toFixed(5)),
            meanLuma: Number((lumaSum / Math.max(1, totalSampled)).toFixed(2)),
            tileCols: TILE_COLS,
            tileRows: TILE_ROWS,
            tiles,
          });
        }
        return out;
      })()`);
      console.log(`[record-frames] Extracted ${pngFiles.length} frames (${framesMeta.length} analyzed)`);
    } else if (opts.capture === "screencast") {
      await cdp.send("Page.stopScreencast");
      await sleep(200);
      framesMeta = screencastFrames;
    } else {
      // Stop recorder and flush PNGs to local HTTP receiver
      const summary = await cdp.evaluate(`(async () => {
        const rec = window.__browsishRecorder;
        rec.state.running = false;
        try { rec.track.stop(); } catch {}
        try { await rec.reader.cancel(); } catch {}

        const receiverUrl = "http://127.0.0.1:${receiver.port}/frame";
        const out = [];
        for (const f of rec.state.frames) {
          const blob = await f.blobPromise;
          const meta = {
            index: f.index,
            rawFrame: f.rawFrame,
            tMs: f.tMs,
            videoTimestampUs: f.videoTimestampUs,
            width: f.width,
            height: f.height,
            pureBlackRatio: f.pureBlackRatio,
            nearBlackRatio: f.nearBlackRatio,
            meanLuma: f.meanLuma,
            tileCols: f.tileCols,
            tileRows: f.tileRows,
          };
          await fetch(receiverUrl, {
            method: "POST",
            headers: {
              "Content-Type": "image/png",
              "X-Frame-Meta": JSON.stringify(meta),
            },
            body: blob,
          });
          out.push({ ...meta, tiles: f.tiles, filename: "frame_" + String(f.index).padStart(4, "0") + ".png" });
        }
        return {
          rawCount: rec.state.rawCount,
          storedCount: rec.state.storedCount,
          droppedMax: rec.state.droppedMax,
          error: rec.state.error,
          frames: out,
        };
      })()`);
      if (summary.error) console.error("[record-frames] Recorder error:", summary.error);
      console.log(
        `[record-frames] Captured ${summary.storedCount} frames (raw=${summary.rawCount}, droppedMax=${summary.droppedMax})`,
      );
      framesMeta = summary.frames;
    }

    if (framesMeta.length === 0) {
      throw new Error("No frames captured!");
    }

    const analysis = detectBlackFlashes(framesMeta);
    const flaggedSet = new Set(analysis.flaggedFrames);

    console.log(`[record-frames] Building contact-sheet grids (${opts.gridCols}x${opts.gridRows})...`);
    await buildContactSheetsInChrome(cdp, receiver.port, framesMeta, opts, flaggedSet);
    const gridFiles = receiver.grids;

    let videoFile = null;
    if (opts.video) {
      videoFile = path.join(opts.out, "playback_slow.mp4");
      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-loglevel",
          "error",
          "-framerate",
          "10",
          "-i",
          path.join(framesDir, "frame_%04d.png"),
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          videoFile,
        ],
        { stdio: "inherit" },
      );
    }

    const report = {
      url: opts.url,
      capture: opts.capture,
      viewport: { width: opts.width, height: opts.height, dpr: opts.dpr },
      totalFrames: framesMeta.length,
      durationMs: Math.round(framesMeta[framesMeta.length - 1].tMs - framesMeta[0].tMs),
      effectiveFps:
        framesMeta.length > 1
          ? Number(
              (
                ((framesMeta.length - 1) * 1000) /
                Math.max(1, framesMeta[framesMeta.length - 1].tMs - framesMeta[0].tMs)
              ).toFixed(1),
            )
          : 0,
      flashEvents: analysis.events,
      flaggedFrames: analysis.flaggedFrames,
      largeBlackBlocks: analysis.largeBlackBlocks,
      bvsTrace,
      gridFiles,
      videoFile,
      wheelEventsCount: wheelEvents.length,
      consoleLogs,
      frames: framesMeta.map(({ tiles, ...rest }) => rest),
    };

    const reportPath = path.join(opts.out, "analysis.json");
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));

    console.log("\n=== RECORDING SUMMARY ===");
    console.log(`Output dir:     ${opts.out}`);
    console.log(`Frames:         ${report.totalFrames} over ${report.durationMs}ms (~${report.effectiveFps} fps)`);
    console.log(`Grids:          ${gridFiles.length} (${gridFiles.join(", ")})`);
    console.log(`Flash events:   ${report.flashEvents.length}`);
    for (const ev of report.flashEvents) {
      console.log(
        `  - frames #${ev.startFrame}..#${ev.recoverFrame} (peak #${ev.peakFrame}, ${ev.durationFrames}f / ${ev.durationMs}ms): ` +
          `black ${(ev.baseBlackRatio * 100).toFixed(1)}% -> ${(ev.peakBlackRatio * 100).toFixed(1)}% ` +
          `(tiles ${ev.baseBlackTiles} -> ${ev.peakBlackTiles})`,
      );
    }
    console.log(`Large black blocks (>=3 tiles): ${report.largeBlackBlocks.length} frames`);
    if (report.largeBlackBlocks.length > 0) {
      const sample = report.largeBlackBlocks
        .slice(0, 10)
        .map((b) => `#${b.frame}(${b.tiles}t,${(b.pureBlackRatio * 100).toFixed(1)}%)`)
        .join(", ");
      console.log(`  sample: ${sample}`);
    }
    if (bvsTrace && bvsTrace.connected) {
      console.log(
        `BVS during rec: ${bvsTrace.dlsDuringRecord} DefineDL, ${bvsTrace.imagesDuringRecord} DefineImage, ` +
          `${bvsTrace.evictsDuringRecord} Evict, ${bvsTrace.dlChurnEvents.length} DL opCount-churn layers`,
      );
      for (const ch of bvsTrace.dlChurnEvents.slice(0, 10)) {
        console.log(
          `  - DL ${ch.displayListId} [${ch.bounds.join(",")}] ops ${ch.minOps}..${ch.maxOps}: ${ch.sequence.join(" -> ")}`,
        );
      }
    }
    console.log(`Analysis JSON:  ${reportPath}`);

    if (opts.assertNoDlChurn && bvsTrace && bvsTrace.dlChurnEvents.length > 0) {
      console.error(`\nFAIL: ${bvsTrace.dlChurnEvents.length} DisplayList(s) churned opCount (ops stripped/restored) during scroll!`);
      process.exitCode = 2;
    }
    if (opts.assertNoBlackFlash && (report.flashEvents.length > 0 || report.largeBlackBlocks.length > 0)) {
      console.error("\nFAIL: Transient black flash / black image block detected!");
      process.exitCode = 2;
    }
  } finally {
    bvsTap?.stop();
    cdp?.close();
    receiver.server.close();
    try {
      chromeProc.kill("SIGTERM");
    } catch {}
    await sleep(200);
    try {
      chromeProc.kill("SIGKILL");
    } catch {}
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
