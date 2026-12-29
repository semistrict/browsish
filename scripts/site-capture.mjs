#!/usr/bin/env node
/**
 * Long-term real-website record & offline replay lab for Browsish.
 *
 * Captures real interactive sites (YouTube, CNN, news, SPAs, MSE video/audio)
 * into local gitignored archives under `.local-captures/<name>/`, then replays
 * them 100% offline through real Browsish + relay + Linux network shaper to
 * measure page load, thumbnail waterfalls, responsiveness, and A/V playback.
 *
 * Usage:
 *   node scripts/site-capture.mjs record  <name> <url> [--flow page-load|youtube|interactive] [--bin ...]
 *   node scripts/site-capture.mjs replay  <name> [--profile good|mobile|800k|poor|distant] [--down-kbps N] [--rtt-ms N] [--loss F] [--flow ...] [--bin ...] [--client ...] [--screenshots dir] [--json file]
 *   node scripts/site-capture.mjs inspect <name>
 */

import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import process from "node:process";
import readline from "node:readline";
import { parseArgs } from "node:util";
import { cdpConnect, openTab, sleep, startBrowsish, startHeadlessChrome, waitFor } from "../tests/e2e/harness.mjs";
import { startRelay } from "../tests/slow_net/relay.mjs";
import { startShaper } from "../tests/slow_net/shaper.mjs";
import { connectRemotePageCdp, FLOWS, summarizeTelemetry, viewerTelemetryScript } from "../tests/sites/flows.mjs";
import { resolveCaptureDir, startSiteProxy } from "../tests/sites/proxy.mjs";

const PROFILES = {
  good: { rtt_ms: 30, down_kbps: 10_000, up_kbps: 5_000, loss: 0 },
  mobile: { rtt_ms: 80, down_kbps: 2_000, up_kbps: 1_000, loss: 0.01 },
  "800k": { rtt_ms: 80, down_kbps: 800, up_kbps: 400, loss: 0.005 },
  poor: { rtt_ms: 200, down_kbps: 400, up_kbps: 200, loss: 0.02 },
  distant: { rtt_ms: 250, down_kbps: 10_000, up_kbps: 5_000, loss: 0.005 },
};

const CAPTURES_ROOT = path.resolve(".local-captures");

function usage(code = 1) {
  console.error(`Usage:
  node scripts/site-capture.mjs record  <name> <url> [--flow page-load|youtube|interactive] [--bin path] [--client dir] [--port N]
  node scripts/site-capture.mjs replay  <name> [--profile 800k|mobile|poor|distant|good] [--down-kbps N] [--rtt-ms N] [--loss F] [--flow name] [--bin path] [--client dir] [--screenshots dir] [--json file]
  node scripts/site-capture.mjs inspect <name>`);
  process.exit(code);
}

const [cmd, ...rest] = process.argv.slice(2);
if (!cmd || cmd === "-h" || cmd === "--help") usage(0);

const { values: opts, positionals } = parseArgs({
  args: rest,
  allowPositionals: true,
  options: {
    flow: { type: "string" },
    bin: { type: "string", default: "target/release/browsish-chrome/chrome" },
    chrome: { type: "string", default: process.env.CHROME_BIN ?? "chrome" },
    client: { type: "string", default: "client/dist" },
    profile: { type: "string", default: "800k" },
    "down-kbps": { type: "string" },
    "up-kbps": { type: "string" },
    "rtt-ms": { type: "string" },
    loss: { type: "string" },
    screenshots: { type: "string" },
    json: { type: "string" },
    port: { type: "string", default: "4950" },
    "profile-dir": { type: "string" },
    "no-shaper": { type: "boolean", default: false },
    "settle-ms": { type: "string", default: "10000" },
  },
});

const name = positionals[0];
if (!name) usage(1);
let archiveDir;
try {
  archiveDir = resolveCaptureDir(name, CAPTURES_ROOT);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

async function cmdInspect() {
  const manifest = JSON.parse(await fsp.readFile(path.join(archiveDir, "manifest.json"), "utf8"));
  const byHost = new Map();
  let totalBytes = 0;
  let mediaEntries = 0;
  for (const e of manifest.entries) {
    totalBytes += e.bodyBytes || 0;
    const h = byHost.get(e.host) ?? { count: 0, bytes: 0 };
    h.count += 1;
    h.bytes += e.bodyBytes || 0;
    byHost.set(e.host, h);
    if ((e.headers?.["content-type"] ?? "").startsWith("video/") || (e.headers?.["content-type"] ?? "").startsWith("audio/") || e.path.includes("videoplayback")) {
      mediaEntries += 1;
    }
  }
  const topHosts = [...byHost.entries()]
    .sort((a, b) => b[1].bytes - a[1].bytes)
    .slice(0, 15)
    .map(([host, v]) => ({ host, requests: v.count, kib: Math.round(v.bytes / 1024) }));
  console.log(JSON.stringify({
    name,
    capturedAt: manifest.capturedAt,
    startUrl: manifest.startUrl,
    totalRequests: manifest.entries.length,
    totalMiB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
    mediaRequests: mediaEntries,
    actions: manifest.actions,
    topHosts,
  }, null, 2));
}

function makeLaneTracker(serverBase) {
  const laneBytes = { ws: 0, imageStream: 0, videoStream: 0, audioStream: 0, otherHttp: 0 };
  const intercept = (req, res) => {
    const u = new URL(req.url, serverBase);
    let bucket = "otherHttp";
    if (u.pathname === "/image-stream") bucket = "imageStream";
    else if (u.pathname === "/media-stream") {
      bucket = u.searchParams.get("lane") === "audio" ? "audioStream" : "videoStream";
    } else {
      return false;
    }
    const upstream = http.get(u, (from) => {
      res.writeHead(from.statusCode, from.headers);
      res.flushHeaders();
      from.on("data", (chunk) => {
        laneBytes[bucket] += chunk.length;
        res.write(chunk);
      });
      from.on("end", () => res.end());
    });
    upstream.on("error", () => res.destroy());
    res.on("close", () => upstream.destroy());
    return true;
  };
  return { laneBytes, intercept };
}

async function cmdRecord() {
  const startUrl = positionals[1];
  if (!startUrl) usage(1);
  const flowName = opts.flow ?? (startUrl.includes("youtube.com") ? "youtube" : "page-load");
  if (flowName !== "interactive" && !FLOWS[flowName]) {
    throw new Error(`Unknown flow "${flowName}". Available: ${Object.keys(FLOWS).join(", ")}, interactive`);
  }
  const basePort = Number(opts.port);

  await fsp.mkdir(CAPTURES_ROOT, { recursive: true });
  const stagingDir = await fsp.mkdtemp(path.join(CAPTURES_ROOT, `.staging-${name}-`));
  const caDir = path.join(CAPTURES_ROOT, "_ca");
  const proxy = await startSiteProxy({ mode: "record", dir: stagingDir, caDir, startUrl });
  const stops = [() => proxy.stop()];
  let succeeded = false;
  try {
    const server = await startBrowsish({
      bin: opts.bin,
      port: basePort,
      cdpPort: basePort + 1,
      clientDir: opts.client,
      profileDir: opts["profile-dir"],
      args: [
        ...proxy.chromiumFlags(),
        "--autoplay-policy=no-user-gesture-required",
      ],
    });
    stops.push(server.stop);

    if (flowName === "interactive") {
      console.log(`Recording "${name}" via proxy ${proxy.proxyUrl}`);
      console.log(`Open Browsish at: ${server.base}/?url=${encodeURIComponent(startUrl)}`);
      console.log(`Browse, click videos, play, then press Enter here to save the capture.`);
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      await new Promise((resolve) => rl.question("", () => { rl.close(); resolve(); }));
    } else {
      const flow = FLOWS[flowName];
      const chrome = await startHeadlessChrome({ bin: opts.chrome, cdpPort: basePort + 2 });
      stops.push(chrome.stop);
      const viewer = await openTab(chrome.cdp, `${server.base}/?bare=1&transport=ws&record=0&worker=0`);
      await waitFor("viewer connected", () => viewer.evaluate("!!window.__browsish?.getState().connected"), 20_000);
      for (const type of ["mousePressed", "mouseReleased"]) {
        await viewer.send("Input.dispatchMouseEvent", { type, x: 200, y: 200, button: "left", clickCount: 1 });
      }
      const serverCdp = await connectRemotePageCdp(basePort + 1, cdpConnect);
      stops.push(async () => serverCdp.close());
      await flow({
        viewer,
        serverCdp,
        startUrl,
        screenshotsDir: opts.screenshots,
        settleMs: Number(opts["settle-ms"]),
        recordAction: (a) => proxy.recordAction(a),
      });
    }
    succeeded = true;
  } finally {
    for (const stop of stops.reverse()) await stop();
    if (!succeeded) {
      await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  const backupDir = `${archiveDir}.old-${process.pid}-${Date.now()}`;
  let movedOld = false;
  try {
    await fsp.rename(archiveDir, backupDir);
    movedOld = true;
  } catch (err) {
    if (err?.code !== "ENOENT") {
      await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }
  try {
    await fsp.rename(stagingDir, archiveDir);
  } catch (err) {
    if (movedOld) {
      await fsp.rename(backupDir, archiveDir).catch(() => {});
    }
    await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  if (movedOld) {
    await fsp.rm(backupDir, { recursive: true, force: true }).catch(() => {});
  }
  await cmdInspect();
}

async function cmdReplay() {
  const basePort = Number(opts.port);
  const proxy = await startSiteProxy({ mode: "replay", dir: archiveDir });
  const stops = [() => proxy.stop()];
  const startUrl = proxy.manifest.startUrl;
  const flowName = opts.flow ?? (startUrl.includes("youtube.com") ? "youtube" : "page-load");
  const flow = FLOWS[flowName];
  if (!flow) throw new Error(`Unknown flow "${flowName}"`);

  const baseProfile = PROFILES[opts.profile] ?? PROFILES["800k"];
  const profile = {
    rtt_ms: opts["rtt-ms"] ? Number(opts["rtt-ms"]) : baseProfile.rtt_ms,
    down_kbps: opts["down-kbps"] ? Number(opts["down-kbps"]) : baseProfile.down_kbps,
    up_kbps: opts["up-kbps"] ? Number(opts["up-kbps"]) : baseProfile.up_kbps,
    loss: opts.loss ? Number(opts.loss) : baseProfile.loss,
    queue_ms: 300,
    seed: 42,
  };

  try {
    let shaper = null;
    if (!opts["no-shaper"]) {
      shaper = await startShaper(40, basePort + 3);
      stops.push(shaper.stop);
    }
    const server = await startBrowsish({
      bin: opts.bin,
      port: basePort,
      cdpPort: basePort + 1,
      clientDir: opts.client,
      profileDir: opts["profile-dir"],
      args: [
        ...proxy.chromiumFlags(),
        "--autoplay-policy=no-user-gesture-required",
      ],
    });
    stops.push(server.stop);

    const { laneBytes, intercept } = makeLaneTracker(server.base);
    const listenHost = shaper ? shaper.hostIp : "127.0.0.1";
    const relay = await startRelay({
      listenHost,
      listenPort: basePort + 2,
      serverPort: basePort,
      intercept,
    });
    stops.push(relay.stop);

    const viewerOrigin = `http://${listenHost}:${basePort + 2}`;
    const chrome = await startHeadlessChrome({
      bin: opts.chrome,
      cdpPort: basePort + 3,
      launcher: shaper ? shaper.launcher : [],
      args: [`--unsafely-treat-insecure-origin-as-secure=${viewerOrigin}`],
    });
    stops.push(chrome.stop);

    relay.hold("toViewer");
    const viewer = await openTab(chrome.cdp, `${viewerOrigin}/?bare=1&transport=ws&record=0&worker=0`);
    await waitFor("viewer assets", () => viewer.evaluate("!!window.__browsish"), 30_000);
    await viewer.evaluate(`(${viewerTelemetryScript})()`);
    if (shaper) await shaper.set(profile);
    relay.release("toViewer");
    await waitFor("viewer connected", () => viewer.evaluate("window.__browsish.getState().connected"), 20_000);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await viewer.send("Input.dispatchMouseEvent", { type, x: 200, y: 200, button: "left", clickCount: 1 });
    }
    if (shaper) {
      await waitFor("downlink measured", () => viewer.evaluate("window.__browsish.getState().downlinkKbps > 0"), 15_000);
    }

    relay.takeCounters();
    const navigatedAtMs = await viewer.evaluate("performance.now()");
    const serverCdp = await connectRemotePageCdp(basePort + 1, cdpConnect);
    stops.push(async () => serverCdp.close());

    await flow({
      viewer,
      serverCdp,
      startUrl,
      screenshotsDir: opts.screenshots,
      settleMs: Number(opts["settle-ms"]),
      replayActions: proxy.manifest.actions,
    });

    const wsCounters = relay.takeCounters();
    laneBytes.ws = Object.values(wsCounters.byType).reduce((s, v) => s + v.bytes, 0);
    const { probe, state } = await viewer.evaluate("({ probe: window.__siteProbe, state: window.__browsish.getState() })");
    const shaperCounters = shaper ? await shaper.counters() : null;
    const report = {
      name,
      flow: flowName,
      profile: shaper ? profile : "unshaped",
      ...summarizeTelemetry(probe, state, { navigatedAtMs, laneBytes, proxyStats: proxy.stats, shaperCounters }),
    };
    if (opts.json) {
      await fsp.writeFile(opts.json, JSON.stringify(report, null, 2) + "\n");
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    for (const stop of stops.reverse()) await stop();
  }
}

if (cmd === "inspect") await cmdInspect();
else if (cmd === "record") await cmdRecord();
else if (cmd === "replay") await cmdReplay();
else usage(1);
