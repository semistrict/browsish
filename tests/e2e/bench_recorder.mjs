#!/usr/bin/env node
// What the flight recorder (docs/RECORDING.md) costs a viewer. A headless Chrome views the
// synthetic server's heavy pages while scrolling them, with recording on and with `?record=0`, in
// alternating rounds, and compares frame pacing, the renderer's CPU time, and the recorder's own
// accounting (time per frame and per keyframe, bytes held) from the stats HUD.
//
// Usage: node tests/e2e/bench_recorder.mjs --server target/debug/browsish-server \
//          [--client-dir client/dist] [--chrome chrome] [--rounds 3] [--seconds 8] [--json out.json]
//          [--pages browsish://stress,browsish://torture]
// Software WebGL (SwiftShader) makes drawing slower than on a real GPU, which leaves the
// recorder a smaller share of a frame than this measures against; its own times do not depend
// on the GPU.

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { parseArgs } from "node:util";

import { cdpConnect, openTab, sleep, spawnGroup, startHeadlessChrome, waitFor } from "./harness.mjs";

const { values: opts } = parseArgs({
  options: {
    server: { type: "string" },
    "client-dir": { type: "string", default: "client/dist" },
    chrome: { type: "string", default: process.env.CHROME_BIN ?? "chrome" },
    port: { type: "string", default: "4882" },
    "cdp-port": { type: "string", default: "9352" },
    rounds: { type: "string", default: "3" },
    seconds: { type: "string", default: "8" },
    json: { type: "string" },
    pages: { type: "string", default: "browsish://stress,browsish://torture" },
  },
});
assert.ok(opts.server, "pass --server (a browsish-server binary)");
const rounds = Number(opts.rounds);
const seconds = Number(opts.seconds);

const PAGES = opts.pages.split(",");

const base = `http://127.0.0.1:${opts.port}`;
const server = spawnGroup(opts.server, [
  "--synthetic",
  "--client-dir", opts["client-dir"],
  "--listen", `127.0.0.1:${opts.port}`,
]);
const stops = [server.stop];

/** CPU seconds Chrome's renderer and GPU processes have used so far. */
async function cpuSeconds(browser) {
  const { processInfo } = await browser.send("SystemInfo.getProcessInfo");
  let renderer = 0;
  let gpu = 0;
  for (const p of processInfo) {
    if (p.type === "renderer") renderer += p.cpuTime;
    else if (p.type === "GPU") gpu += p.cpuTime;
  }
  return { renderer, gpu };
}

/** One run: `page` scrolled for `seconds`, recording or not. */
async function run(chrome, browser, page, record) {
  // `session=takeover`: the tab before this one may not have let go of its seat yet.
  const viewer = await openTab(chrome.cdp, `${base}/?hud=0&session=takeover${record ? "" : "&record=0"}`);
  try {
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
    await viewer.evaluate(`window.__browsish.navigate(${JSON.stringify(page)})`);
    await waitFor(page, async () => (await state())?.url === page, 15_000);
    await sleep(1_500); // past the page's first resources, and the recorder's first keyframe
    await viewer.evaluate("window.__browsishBench.reset()");
    const cpu0 = await cpuSeconds(browser);
    const started = Date.now();
    let direction = 1;
    let sent = 0;
    // Frames composited per second, sampled while scrolling (the HUD's count of the last second).
    const fpsSamples = [];
    let nextSample = started + 1_000;
    while (Date.now() - started < seconds * 1000) {
      if (Date.now() >= nextSample) {
        fpsSamples.push((await viewer.evaluate("window.__browsishBench.snapshot()")).fps);
        nextSample += 1_000;
      }
      await viewer.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: 640,
        y: 500,
        deltaX: 0,
        deltaY: 60 * direction,
      });
      if (++sent % 60 === 0) direction = -direction;
      await sleep(16);
    }
    const wallS = (Date.now() - started) / 1000;
    const cpu1 = await cpuSeconds(browser);
    // The stats HUD's numbers arrive every 150 ms: let the last window land.
    await sleep(1_200);
    const bench = await viewer.evaluate("window.__browsishBench.snapshot()");
    return {
      page,
      record,
      fps: fpsSamples.reduce((a, b) => a + b, 0) / Math.max(1, fpsSamples.length),
      renderP95Ms: bench.renderP95Ms,
      renderMaxMs: bench.renderMaxMs,
      renderJank: bench.renderJankFrames,
      mainP95Ms: bench.mainP95Ms,
      peakCompileMs: bench.peakCompileMs,
      rendererCpu: (cpu1.renderer - cpu0.renderer) / wallS,
      gpuCpu: (cpu1.gpu - cpu0.gpu) / wallS,
      recorder: bench.recorder,
    };
  } finally {
    await viewer.send("Page.close").catch(() => {});
    viewer.close();
  }
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};
const fmt = (n, d = 2) => (typeof n === "number" ? n.toFixed(d) : "-");

try {
  await waitFor("browsish-server", async () => (await fetch(`${base}/healthz`)).ok, 60_000);
  const chrome = await startHeadlessChrome({ bin: opts.chrome, cdpPort: Number(opts["cdp-port"]) });
  stops.push(chrome.stop);
  const version = await (await fetch(`${chrome.cdp}/json/version`)).json();
  const browser = await cdpConnect(version.webSocketDebuggerUrl);

  const results = [];
  for (let round = 0; round < rounds; round++) {
    for (const page of PAGES) {
      // Alternate which goes first, so warm-up and drift fall on both alike.
      const order = round % 2 === 0 ? [true, false] : [false, true];
      for (const record of order) {
        const r = await run(chrome, browser, page, record);
        results.push(r);
        console.log(
          `${page.padEnd(18)} record=${record ? "on " : "off"} fps ${fmt(r.fps, 0)} ` +
            `render p95 ${fmt(r.renderP95Ms)} max ${fmt(r.renderMaxMs)} jank ${r.renderJank} ` +
            `main p95 ${fmt(r.mainP95Ms)} cpu ${fmt(r.rendererCpu)}+${fmt(r.gpuCpu)} ` +
            (r.recorder
              ? `| rec ${fmt(r.recorder.msPerFrame, 3)} ms/f peak ${fmt(r.recorder.peakFrameMs)} ` +
                `kf ${fmt(r.recorder.peakKeyframeMs)} ms ${fmt(r.recorder.heldBytes / 1048576, 1)} MB ` +
                `${fmt(r.recorder.spanMs / 1000, 1)} s`
              : ""),
        );
      }
    }
  }
  browser.close();

  console.log("\nmedians over rounds:");
  for (const page of PAGES) {
    for (const record of [true, false]) {
      const rs = results.filter((r) => r.page === page && r.record === record);
      const m = (f) => median(rs.map(f));
      console.log(
        `${page.padEnd(18)} record=${record ? "on " : "off"} fps ${fmt(m((r) => r.fps), 0)} ` +
          `render p95 ${fmt(m((r) => r.renderP95Ms))} jank ${m((r) => r.renderJank)} ` +
          `main p95 ${fmt(m((r) => r.mainP95Ms))} renderer cpu ${fmt(m((r) => r.rendererCpu))} ` +
          (record
            ? `| rec ${fmt(m((r) => r.recorder?.msPerFrame ?? 0), 3)} ms/f, ` +
              `peak ${fmt(m((r) => r.recorder?.peakFrameMs ?? 0))} ms, ` +
              `keyframe ${fmt(m((r) => r.recorder?.peakKeyframeMs ?? 0))} ms, ` +
              `${fmt(m((r) => (r.recorder?.heldBytes ?? 0) / 1048576), 1)} MB`
            : ""),
      );
    }
  }
  if (opts.json) await fs.writeFile(opts.json, JSON.stringify(results, null, 2));
  for (const r of results.filter((r) => r.record)) {
    assert.ok(r.recorder && r.recorder.unavailable === null, `recording ran: ${JSON.stringify(r.recorder)}`);
  }
} finally {
  for (const stop of stops.reverse()) await stop();
}
