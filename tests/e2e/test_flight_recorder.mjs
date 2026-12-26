#!/usr/bin/env node
// End-to-end test of the flight recorder and "Report a problem" (docs/RECORDING.md): a viewer
// scrolls an animated synthetic page and its image-decoding torture page, exports the recording
// of its last seconds, and the replay viewer runs it again with every frame drawing the scene and
// scroll offset the live viewer drew, and the same pixels on every run. Then the viewer reports a
// problem, which this server (no reports endpoint) hands back as a zip.
//
// Usage: node tests/e2e/test_flight_recorder.mjs --server target/debug/browsish-server \
//          [--client-dir client/dist] [--chrome chrome] [--out /tmp/flight.brec]
// (hotbed workspaces have Chrome for Testing as `chrome`: .hotbed/steps/050-headless-chrome.sh)

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import { parseArgs } from "node:util";

import { openTab, sleep, spawnGroup, startHeadlessChrome, waitFor } from "./harness.mjs";

const { values: opts } = parseArgs({
  options: {
    server: { type: "string" },
    "client-dir": { type: "string", default: "client/dist" },
    chrome: { type: "string", default: process.env.CHROME_BIN ?? "chrome" },
    port: { type: "string", default: "4881" },
    "cdp-port": { type: "string", default: "9351" },
    out: { type: "string" },
  },
});
assert.ok(opts.server, "pass --server (a browsish-server binary)");

const base = `http://127.0.0.1:${opts.port}`;
const server = spawnGroup(opts.server, [
  "--synthetic",
  "--client-dir", opts["client-dir"],
  "--listen", `127.0.0.1:${opts.port}`,
]);
const stops = [server.stop];
let recordingServer;

try {
  await waitFor("browsish-server", async () => (await fetch(`${base}/healthz`)).ok, 60_000);
  const chrome = await startHeadlessChrome({ bin: opts.chrome, cdpPort: Number(opts["cdp-port"]) });
  stops.push(chrome.stop);

  const viewer = await openTab(chrome.cdp, `${base}/?hud=0`);
  await viewer.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const state = () => viewer.evaluate("window.__browsish?.getState?.() ?? null");
  await waitFor("the viewer to draw", async () => {
    const s = await state();
    return s?.connected && s.frameSeq > 0;
  }, 30_000);

  /** In `tab`: how much of a base64 PNG is opaque, and how many colours it has. */
  const pngStats = (tab, base64) =>
    tab.evaluate(`(async () => {
      const bitmap = await createImageBitmap(await (await fetch("data:image/png;base64,${base64}")).blob());
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      const px = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
      let opaque = 0;
      const colors = new Set();
      for (let i = 0; i < px.length; i += 4) {
        if (px[i + 3] === 255) opaque++;
        colors.add((px[i] << 16) | (px[i + 1] << 8) | px[i + 2]);
      }
      return { width: bitmap.width, height: bitmap.height, opaque: opaque / (px.length / 4), colors: colors.size };
    })()`);
  /** Asserts a screenshot shows the page: opaque everywhere, and not one flat colour. */
  const assertShowsPage = async (tab, base64, what) => {
    const stats = await pngStats(tab, base64);
    assert.equal(stats.opaque, 1, `${what} is opaque: ${JSON.stringify(stats)}`);
    assert.ok(stats.colors > 50, `${what} shows the page: ${JSON.stringify(stats)}`);
  };

  /** Wheel events over the page, one per display frame. */
  const scroll = async (deltaY, steps) => {
    for (let i = 0; i < steps; i++) {
      await viewer.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: 640,
        y: 500,
        deltaX: 0,
        deltaY,
      });
      await sleep(16);
    }
  };

  await scroll(60, 30);
  await viewer.evaluate(`window.__browsish.navigate("browsish://torture")`);
  await waitFor("the torture page", async () => (await state())?.url === "browsish://torture", 15_000);
  await sleep(1_000); // image bursts decode asynchronously every 300 ms
  await scroll(80, 40);
  await scroll(-50, 20);
  await sleep(500);

  await assertShowsPage(viewer, await viewer.evaluate("window.__browsish.capturePngBase64()"), "the viewer's screenshot");

  const exported = await viewer.evaluate("window.__browsish.exportRecordingBase64()");
  assert.ok(exported.base64, `no recording: ${JSON.stringify(exported)}`);
  const bytes = Buffer.from(exported.base64, "base64");
  if (opts.out) await fs.writeFile(opts.out, bytes);
  console.log(`recording: ${(bytes.length / 1024).toFixed(0)} KB${opts.out ? ` -> ${opts.out}` : ""}`);

  // The replay viewer fetches it like a report's recording: by URL.
  recordingServer = http.createServer((_req, res) => {
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Access-Control-Allow-Origin": "*",
    });
    res.end(bytes);
  });
  await new Promise((r) => recordingServer.listen(0, "127.0.0.1", r));
  const recordingUrl = `http://127.0.0.1:${recordingServer.address().port}/flight.brec`;

  const replay = await openTab(chrome.cdp, `${base}/replay.html`);
  await waitFor("the replay viewer", () => replay.evaluate("!!window.__browsishReplay"), 15_000);
  const info = await replay.evaluate(`window.__browsishReplay.load(${JSON.stringify(recordingUrl)})`);
  console.log(`replaying ${info.frames} frames, ${info.entries} log entries, ${info.durationMs.toFixed(0)} ms, from ${info.settled ? "a settled" : "an unsettled"} keyframe`);
  assert.ok(info.durationMs >= 3_000, "the recording covers the last seconds");

  const frames = await replay.evaluate("window.__browsishReplay.frames()");
  const drawn = frames.filter((f) => f.drew);
  const scrollYs = new Set(drawn.map((f) => Math.round(f.drew.scrollY)));
  const scenes = new Set(drawn.map((f) => f.drew.frameSeq));
  assert.ok(drawn.length > 20, `frames drawn: ${drawn.length}`);
  assert.ok(scrollYs.size > 10, `the scrolling is in the recording (${scrollYs.size} offsets)`);
  assert.ok(scenes.size > 5, `the animation is in the recording (${scenes.size} scenes)`);

  const divergences = await replay.evaluate("window.__browsishReplay.verify()");
  assert.deepEqual(divergences, [], "every replayed frame drew what the live viewer drew");

  // The same frame, reached twice (the second time by restarting from the keyframe), has
  // the same pixels.
  const mid = drawn[Math.floor(drawn.length / 2)].index;
  const pngAt = async (n) => {
    await replay.evaluate(`window.__browsishReplay.seekFrame(${n})`);
    return (await replay.evaluate("window.__browsishReplay.frame()")).pngBase64;
  };
  const first = await pngAt(mid);
  await pngAt(0);
  const again = await pngAt(mid);
  await assertShowsPage(replay, first, "the replayed frame");
  assert.equal(again, first, "replaying a frame again draws the same pixels");

  // What painted a region of that frame: layers, and the drawing operations in them.
  const painters = await replay.evaluate("window.__browsishReplay.painters([100, 100, 400, 300])");
  const ops = painters.flatMap((p) => p.ops ?? []);
  console.log(`painters: ${painters.length} layers, ${ops.length} operations, e.g. ${ops[0]?.what}`);
  assert.ok(painters.length > 0 && ops.length > 0, `something paints the region: ${JSON.stringify(painters).slice(0, 400)}`);
  assert.ok(ops.every((o) => o.bounds === null || (o.bounds[2] > 100 && o.bounds[0] < 400)), "the operations reach it");

  // "Report a problem" (Alt+B) captures the moment; a server without the reports endpoint (this
  // one) offers the report as a zip of its files instead. The viewer's tab went to the background
  // when the replay's opened: bring it back.
  await viewer.send("Page.bringToFront");
  await waitFor("the viewer to reconnect", async () => (await state())?.connected, 15_000);
  // Hidden, the viewer drew nothing while the page's traffic kept arriving; past the recorder's
  // limit it starts over, at a keyframe the next frames cut.
  await waitFor("the recorder to start over", () =>
    viewer.evaluate("window.__browsish.exportRecordingBase64().then((r) => !!r.base64)"),
  15_000);
  // A few seconds to report on: the animated page, scrolled.
  await viewer.evaluate(`window.__browsish.navigate("browsish://demo")`);
  await waitFor("the demo page", async () => (await state())?.url === "browsish://demo", 15_000);
  await scroll(60, 40);
  await scroll(-60, 40);
  await sleep(1_000);
  await viewer.send("Input.dispatchKeyEvent", { type: "rawKeyDown", modifiers: 1, code: "KeyB", key: "b", windowsVirtualKeyCode: 66 });
  await viewer.send("Input.dispatchKeyEvent", { type: "keyUp", modifiers: 1, code: "KeyB", key: "b", windowsVirtualKeyCode: 66 });
  await waitFor("the report dialog", () =>
    viewer.evaluate(`!!document.querySelector("#report-backdrop.open") &&
      /recording covers the seconds before you pressed Report/.test(document.querySelector("#report-dialog").textContent)`),
  15_000);
  // The dialog plays those seconds back on a canvas of its own: wait for it to reach the end.
  const player = () =>
    viewer.evaluate(`(() => {
      const slider = document.querySelector("#report-dialog input[type=range]");
      const controls = document.querySelector(".report-player-controls");
      return {
        shown: !!slider && !controls.hidden,
        value: Number(slider?.value),
        max: Number(slider?.max),
        message: document.querySelector(".report-stage-msg")?.textContent,
        still: !document.querySelector(".report-still")?.hidden,
      };
    })()`);
  // It plays at the recording's pace where it can; drawn in software on the page's own thread
  // (headless Chrome), it runs slower. What must hold: it keeps going until the end.
  let played = null;
  let lastPlayer = null;
  let progressAt = Date.now();
  const startedAt = Date.now();
  while (!played) {
    const p = await player();
    if (p.shown && p.max >= 20 && p.value === p.max) played = p;
    if (p.value !== lastPlayer?.value || p.max !== lastPlayer?.max) progressAt = Date.now();
    lastPlayer = p;
    assert.ok(Date.now() - progressAt < 15_000, `the instant replay stopped advancing: ${JSON.stringify(p)}`);
    assert.ok(Date.now() - startedAt < 180_000, `the instant replay never reached its end: ${JSON.stringify(p)}`);
    if (!played) await sleep(250);
  }
  console.log(`instant replay played through in ${((Date.now() - startedAt) / 1000).toFixed(1)} s`);
  console.log(`instant replay: ${played.max + 1} frames`);
  // Scrub back to the middle and mark a region of that frame.
  await viewer.evaluate(`(() => {
    const slider = document.querySelector("#report-dialog input[type=range]");
    slider.value = String(Math.floor(${played.max} / 2));
    slider.dispatchEvent(new Event("input"));
  })()`);
  const stage = await viewer.evaluate(`(() => {
    const r = document.querySelector(".report-stage .mark-layer").getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  })()`);
  const at = (fx, fy) => ({ x: stage.x + stage.w * fx, y: stage.y + stage.h * fy });
  const from = at(0.25, 0.25);
  const to = at(0.5, 0.5);
  await viewer.send("Input.dispatchMouseEvent", { type: "mousePressed", ...from, button: "left", buttons: 1, clickCount: 1 });
  for (let i = 1; i <= 5; i++) {
    const x = from.x + ((to.x - from.x) * i) / 5;
    const y = from.y + ((to.y - from.y) * i) / 5;
    await viewer.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
  }
  await viewer.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...to, button: "left", buttons: 0, clickCount: 1 });
  await waitFor("the mark", () =>
    viewer.evaluate(`/Marked the frame at/.test(document.querySelector(".report-mark-info").textContent)`),
  5_000);
  await viewer.evaluate(`(() => {
    document.querySelector("#report-dialog textarea").value = "the cards jitter while scrolling";
    [...document.querySelectorAll("#report-dialog button")].find((b) => b.textContent === "Send").click();
  })()`);
  const wanted = [
    "report.json",
    "screenshot.png",
    "recording.brec.gz",
    "marked.png",
    "the cards jitter while scrolling",
    '"shape": "box"',
    '"drawIndex"',
  ];
  const zip = await waitFor("the report download", () =>
    viewer.evaluate(`(async () => {
      const link = document.querySelector("#report-dialog .report-status a[download]");
      if (!link) return null;
      const bytes = new Uint8Array(await (await fetch(link.href)).arrayBuffer());
      // Stored (uncompressed) zip: names and report.json are plain bytes in it.
      const text = new TextDecoder("latin1").decode(bytes);
      return { size: bytes.length, missing: ${JSON.stringify(wanted)}.filter((w) => !text.includes(w)) };
    })()`),
  30_000);
  assert.deepEqual(zip.missing, [], "the report zip holds its files and the note");
  console.log(`report zip: ${(zip.size / 1024).toFixed(0)} KB`);

  console.log("flight recorder e2e: OK");
} finally {
  recordingServer?.close();
  for (const stop of stops.reverse()) await stop();
}
