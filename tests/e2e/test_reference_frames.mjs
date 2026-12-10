#!/usr/bin/env node
// End-to-end test of Chromium's side of a problem report (docs/RECORDING.md, "Chromium's
// side"): while a viewer watches a busy page, the browser keeps small JPEGs of the tab tagged
// with the scenes the viewer was sent; Report freezes them, with a burst after the press and
// Chromium's full-size screenshot; a still page is left alone, and the viewer's mismatch watch
// finds it drawn right. Then it measures what keeping them costs Chromium's CPU, against the
// same browser with BROWSISH_REFERENCE_FRAMES=0.
//
// Usage: node tests/e2e/test_reference_frames.mjs --bin target/release/browsish-chrome/chrome \
//          [--chrome chrome] [--seconds 15]
// (`chrome`: a Chrome for Testing to view with, .hotbed/steps/050-headless-chrome.sh)

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import { parseArgs } from "node:util";

import { openTab, sleep, startBrowsish, startHeadlessChrome, waitFor } from "./harness.mjs";

const { values: opts } = parseArgs({
  options: {
    bin: { type: "string" },
    chrome: { type: "string", default: process.env.CHROME_BIN ?? "chrome" },
    seconds: { type: "string", default: "15" },
  },
});
assert.ok(opts.bin, "pass --bin (a Browsish Chrome bundle's chrome)");
const SECONDS = Number(opts.seconds);
// As the Cloudflare container runs it (container/entrypoint.sh): Chromium rasterizes, so its
// screenshots show the page.
process.env.BROWSISH_ENABLE_RASTER = "1";

const BUSY = `<!doctype html><html><head><title>busy</title><style>
body{margin:0;font:16px sans-serif;background:#0b1020;color:#cbd5e1}
.card{margin:12px;padding:16px;border-radius:12px;background:linear-gradient(90deg,#1e293b,#334155);animation:pulse 1.2s ease-in-out infinite alternate}
@keyframes pulse{from{transform:translateX(0)}to{transform:translateX(40px)}}
</style></head><body><canvas id=c width=1200 height=400></canvas>
${Array.from({ length: 30 }, (_, i) => `<div class=card>Card ${i}: ${"lorem ipsum dolor sit amet ".repeat(8)}</div>`).join("")}
<script>
const c=document.getElementById("c"),x=c.getContext("2d");const P=Array.from({length:400},()=>({x:Math.random()*1200,y:Math.random()*400,vx:Math.random()*4-2,vy:Math.random()*4-2}));
function f(){x.fillStyle="#0b1020";x.fillRect(0,0,1200,400);for(const p of P){p.x=(p.x+p.vx+1200)%1200;p.y=(p.y+p.vy+400)%400;x.fillStyle="hsl("+(p.x/3)+",80%,60%)";x.fillRect(p.x,p.y,6,6);}requestAnimationFrame(f);}f();
</script></body></html>`;
const STILL = `<!doctype html><html><head><title>still</title></head><body style="margin:0;font:16px sans-serif">
${Array.from({ length: 30 }, (_, i) => `<p>Paragraph ${i}: ${"lorem ipsum dolor sit amet ".repeat(10)}</p>`).join("")}</body></html>`;

const site = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end(req.url.startsWith("/still") ? STILL : BUSY);
});
await new Promise((r) => site.listen(0, "127.0.0.1", r));
const siteUrl = `http://127.0.0.1:${site.address().port}`;

/** CPU seconds used so far by the processes whose command line holds `needle`. */
function cpuSeconds(needle) {
  let ticks = 0;
  for (const pid of fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    try {
      if (!fs.readFileSync(`/proc/${pid}/cmdline`, "latin1").includes(needle)) continue;
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "latin1");
      const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      ticks += Number(f[11]) + Number(f[12]);
    } catch {}
  }
  return ticks / 100;
}

/** The frames of a chromium.brf. */
function parseBrf(bytes) {
  assert.equal(bytes.subarray(0, 4).toString("latin1"), "BRF1");
  const len = bytes.readUInt32LE(4);
  const manifest = JSON.parse(bytes.subarray(8, 8 + len).toString("utf8"));
  let at = 8 + len;
  return {
    ...manifest,
    frames: manifest.frames.map((f) => {
      const jpeg = bytes.subarray(at, at + f.bytes);
      at += f.bytes;
      return { ...f, jpeg };
    }),
  };
}

/** A Browsish Chrome on the busy page with a viewer watching it. */
async function watched(port, cdpPort, viewerCdpPort) {
  const browsish = await startBrowsish({ bin: opts.bin, port, cdpPort, startUrl: `${siteUrl}/` });
  const viewerChrome = await startHeadlessChrome({ bin: opts.chrome, cdpPort: viewerCdpPort });
  const viewer = await openTab(viewerChrome.cdp, `${browsish.base}/?hud=0`);
  await viewer.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  const state = () => viewer.evaluate("window.__browsish?.getState?.() ?? null");
  await waitFor("the viewer to draw", async () => (await state())?.frameSeq > 0, 60_000);
  return {
    base: browsish.base,
    state,
    navigate: (url) => viewer.evaluate(`window.__browsish.navigate(${JSON.stringify(url)})`),
    evaluate: (expr) => viewer.evaluate(expr),
    /** A PNG of what the viewer shows (its whole page), base64. */
    screenshot: async () => (await viewer.send("Page.captureScreenshot", { format: "png" })).data,
    stop: async () => {
      await viewerChrome.stop();
      await browsish.stop();
    },
  };
}

/** Chromium's CPU, as a share of one core, over `SECONDS` of the busy page being watched. */
async function cpuWhileWatching() {
  const c0 = cpuSeconds(opts.bin);
  const t0 = Date.now();
  await sleep(SECONDS * 1000);
  return (cpuSeconds(opts.bin) - c0) / ((Date.now() - t0) / 1000);
}

try {
  // --- Chromium's frames of a moment ---
  delete process.env.BROWSISH_REFERENCE_FRAMES;
  let b = await watched(4895, 9365, 9366);
  try {
    await sleep(5_000); // the ring fills while the viewer watches
    const pressedSeq = (await b.state()).frameSeq;
    const freeze = await (await fetch(`${b.base}/api/reference-frames`, { method: "POST" })).json();
    assert.match(freeze.id, /^[0-9a-f]+-[0-9a-f]+$/);
    const started = Date.now();
    const res = await fetch(`${b.base}/api/reference-frames/${freeze.id}`);
    assert.equal(res.status, 200);
    assert.ok(Date.now() - started >= 2_000, "the fetch waits for the burst after the press");
    const set = parseBrf(Buffer.from(await res.arrayBuffer()));
    const seqs = set.frames.map((f) => f.sceneSeq);
    console.log(
      `frozen: ${set.frames.length} frames, scenes ${seqs[0]}..${seqs.at(-1)} (viewer at ${pressedSeq} when pressed), ` +
        `${(set.frames.reduce((n, f) => n + f.bytes, 0) / 1024).toFixed(0)} KB`,
    );
    assert.ok(set.frames.length >= 10, "a few a second before the press, more after");
    assert.ok(seqs.every((s, i) => i === 0 || s >= seqs[i - 1]), "in scene order");
    assert.ok(seqs.some((s) => s <= pressedSeq) && seqs.some((s) => s > pressedSeq), "before and after the press");
    const before = set.frames.filter((f) => f.atMs < set.pressedAtMs);
    const after = set.frames.filter((f) => f.atMs >= set.pressedAtMs);
    const span = (fs) => (fs.length > 1 ? (fs.at(-1).atMs - fs[0].atMs) / 1000 : 1);
    console.log(`  ${(before.length / span(before)).toFixed(1)} fps before the press, ${(after.length / span(after)).toFixed(1)} fps in the burst`);
    assert.ok(after.length / span(after) > before.length / span(before), "the burst captures faster");
    for (const f of set.frames) {
      assert.ok(f.jpeg[0] === 0xff && f.jpeg[1] === 0xd8, "a JPEG");
      assert.ok(f.width > 0 && f.height > 0, `sized: ${f.width}x${f.height}`);
    }
    const png = await fetch(`${b.base}/api/reference-frames/${freeze.id}/reference.png`);
    assert.equal(png.status, 200);
    assert.equal(Buffer.from(await png.arrayBuffer()).subarray(1, 4).toString(), "PNG", "Chromium's screenshot at the press");
    assert.equal((await fetch(`${b.base}/api/reference-frames/0-0`)).status, 404);

    // A still page is left alone: nothing redraws it.
    await b.navigate(`${siteUrl}/still`);
    await waitFor("the still page", async () => (await b.state())?.url?.includes("/still"), 15_000);
    await sleep(3_000);
    const s0 = (await b.state()).frameSeq;
    await sleep(6_000);
    const s1 = (await b.state()).frameSeq;
    console.log(`still page: ${s1 - s0} scenes in 6 s`);
    assert.ok(s1 - s0 <= 2, "keeping frames does not make a still page redraw");

    // A freeze's burst of screenshots leaves what viewers see alone. (A screenshot with a scaled
    // clip made Chromium draw the page small for a frame, which viewers saw as flicker.)
    const still = await b.screenshot();
    const burst = fetch(`${b.base}/api/reference-frames`, { method: "POST" }).then((r) => r.json());
    const seen = new Set([still]);
    const burstStart = Date.now();
    while (Date.now() - burstStart < 4_500) seen.add(await b.screenshot());
    assert.match((await burst).id, /-/);
    console.log(`during a freeze's burst on the still page, the viewer showed ${seen.size} distinct picture(s)`);
    assert.equal(seen.size, 1, "the viewer's picture never changes while Chromium is captured");

    // The mismatch watch compares what the viewer drew with Chromium's frame once the page is
    // still: Browsish draws this page right, so it finds nothing.
    const watch = await waitFor("a mismatch check", async () => {
      const w = (await b.state())?.mismatchWatch;
      return w?.checks > 0 ? w : null;
    }, 45_000);
    console.log(`mismatch watch: ${JSON.stringify(watch)}`);
    assert.equal(watch.suspected, false, "no mismatch on a page drawn right");
    assert.ok(watch.lastDifferingCells <= 2, "Chromium's frame and the viewer's drawing agree");
    assert.equal(await b.evaluate(`document.getElementById("btn-report").classList.contains("suspect")`), false);

    // Back on the busy page for the cost.
    await b.navigate(`${siteUrl}/`);
    await waitFor("the busy page", async () => !(await b.state())?.url?.includes("/still"), 15_000);
    await sleep(2_000);
  } catch (err) {
    await b.stop();
    throw err;
  }

  // --- What it costs ---
  const cores = os.cpus().length;
  const on = [];
  const off = [];
  on.push(await cpuWhileWatching());
  await b.stop();
  process.env.BROWSISH_REFERENCE_FRAMES = "0";
  b = await watched(4896, 9367, 9368);
  await sleep(2_000);
  off.push(await cpuWhileWatching());
  await b.stop();
  delete process.env.BROWSISH_REFERENCE_FRAMES;
  b = await watched(4897, 9369, 9370);
  await sleep(2_000);
  on.push(await cpuWhileWatching());
  await b.stop();
  process.env.BROWSISH_REFERENCE_FRAMES = "0";
  b = await watched(4898, 9371, 9372);
  await sleep(2_000);
  off.push(await cpuWhileWatching());
  await b.stop();
  const pct = (xs) => xs.map((x) => `${((x / cores) * 100).toFixed(1)}%`).join(", ");
  console.log(`Chromium CPU on the busy page, of ${cores} vCPU: keeping frames ${pct(on)}; not keeping them ${pct(off)}`);

  console.log("reference frames e2e: OK");
} finally {
  site.close();
}
