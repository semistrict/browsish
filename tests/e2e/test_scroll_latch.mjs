#!/usr/bin/env node
// End-to-end test that a viewer scrolls what Chromium scrolls (docs/PROTOCOL.md, "Optimistic
// Local Scroll & Reconciliation"), on the layout of report R-AVUI6D4ZB8LUR: a phone-sized page
// with a horizontally scrolling, snapping card row. A viewer on a phone screen
//
//   1. swipes down the page with its finger starting on the row and drifting sideways, as a
//      thumb does: the swipe must scroll the page in Chromium, and the viewer must never jump
//      back (before the fix it scrolled the page alone, then snapped back 500 px);
//   2. turns a mouse wheel over the row with a little sideways delta: Chromium hands each such
//      event to the row, so the page must not move in the viewer either;
//   3. turns a mouse wheel over a box whose script cancels wheel events, as maps do: the viewer
//      cannot know, and scrolls the page at first, but must notice within a few packets that
//      Chromium does not follow and go back to it, not run ahead to the end of the gesture.
//
// Each time the viewer's flight recording (every frame it drew, with its scroll) shows whether
// it ever jumped, and it must end where Chromium is.
//
// Usage: node tests/e2e/test_scroll_latch.mjs --bin target/release/browsish-chrome/chrome \
//          [--chrome chrome] [--client-dir client/dist]
// (`chrome`: a Chrome for Testing to view with, .hotbed/steps/050-headless-chrome.sh;
// `--client-dir`: a web client build to serve instead of the one built into --bin)

import assert from "node:assert/strict";
import http from "node:http";
import { parseArgs } from "node:util";

import { api, evaluateInTab, openTab, sleep, startBrowsish, startHeadlessChrome, waitFor } from "./harness.mjs";

const { values: opts } = parseArgs({
  options: {
    bin: { type: "string" },
    chrome: { type: "string", default: process.env.CHROME_BIN ?? "chrome" },
    "client-dir": { type: "string" },
  },
});
assert.ok(opts.bin, "pass --bin (a Browsish Chrome bundle's chrome)");

const CARDS = Array.from(
  { length: 12 },
  (_, i) => `<div class=card style="background:hsl(${i * 30},70%,60%)">Card ${i}</div>`,
).join("");
const PAGE = `<!doctype html><html><head><meta name=viewport content="width=device-width">
<title>row</title><style>
body{margin:0;font:18px sans-serif}
.band{height:700px;background:linear-gradient(#e0e7ff,#fde68a)}
#row{display:flex;gap:10px;overflow-x:auto;scroll-snap-type:x mandatory;padding:10px}
.card{flex:0 0 85%;height:260px;scroll-snap-align:start;border-radius:14px;padding:16px;box-sizing:border-box}
#trap{height:300px;margin:10px;border-radius:14px;background:#334155;color:white;padding:16px}
</style></head><body><div class=band>top</div><div id=row>${CARDS}</div>
<div class=band>middle</div><div id=trap>wheel events stop here</div>
<div class=band>bottom</div><div class=band>end</div>
<script>document.getElementById("trap").addEventListener("wheel", (e) => e.preventDefault(), { passive: false });</script>
</body></html>`;

const site = http.createServer((_req, res) => {
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end(PAGE);
});
await new Promise((r) => site.listen(0, "127.0.0.1", r));
const siteUrl = `http://127.0.0.1:${site.address().port}/`;

/**
 * The frames a flight recording drew since `sinceMs` (wall clock), in order: when (wall clock),
 * which scene, and the document's scroll.
 */
function drawnFrames(base64, sinceMs) {
  const bytes = Buffer.from(base64, "base64");
  assert.equal(bytes.subarray(0, 4).toString("latin1"), "BRC1");
  const len = bytes.readUInt32LE(4);
  const { meta, log } = JSON.parse(bytes.subarray(8, 8 + len).toString("utf8"));
  const wall = (t) => meta.exportedAtMs - meta.exportedAtPerfMs + t;
  return log
    .filter((e) => e.kind === "draw" && e.print && wall(e.t) >= sinceMs)
    .map((e) => ({ t: wall(e.t), seq: e.print.frameSeq, x: e.print.scrollX, y: e.print.scrollY }));
}

/** The largest step back, against `direction` (+1: down), between frames the viewer drew. */
function largestStepBack(frames, direction) {
  let worst = 0;
  for (let i = 1; i < frames.length; i++) {
    worst = Math.max(worst, -direction * (frames[i].y - frames[i - 1].y));
  }
  return worst;
}

const browsish = await startBrowsish({
  bin: opts.bin,
  port: 4897,
  cdpPort: 9369,
  startUrl: siteUrl,
  clientDir: opts["client-dir"],
});
const viewerChrome = await startHeadlessChrome({ bin: opts.chrome, cdpPort: 9370 });
try {
  const viewer = await openTab(viewerChrome.cdp, `${browsish.base}/?hud=0`);
  await viewer.send("Emulation.setDeviceMetricsOverride", {
    width: 430,
    height: 775,
    deviceScaleFactor: 3,
    mobile: true,
  });
  await viewer.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  const state = () => viewer.evaluate("window.__browsish?.getState?.() ?? null");
  await waitFor("the viewer to draw the page", async () => (await state())?.url === siteUrl, 60_000);
  const { tabs } = await api(browsish.base, "/api/tabs");
  const tabId = tabs.find((t) => t.url === siteUrl)?.tab_id;
  assert.ok(tabId, "the page's tab");
  const inChromium = (expr) => evaluateInTab(browsish.base, tabId, expr);

  /**
   * Scrolls Chromium so element `id`'s top is `top` px down its view, waits for the viewer to
   * show it, and returns where 140 px into it is on the viewer's screen.
   */
  async function onScreen(id, top) {
    await inChromium(`document.getElementById("row").scrollLeft = 0; scrollTo(0, document.getElementById(${JSON.stringify(id)}).offsetTop - ${top})`);
    const y = await inChromium("scrollY");
    await waitFor("the viewer to catch up", async () => Math.abs((await state()).scrollY - y) < 1, 10_000);
    await sleep(500);
    // The page-to-screen mapping, from two points of the viewer's inverse one.
    const [a, b] = await viewer.evaluate("[window.__browsish.viewToPage(0, 100), window.__browsish.viewToPage(0, 300)]");
    const scale = (b.y - a.y) / 200;
    const rowMiddle = top + 140;
    return { x: 300, y: 100 + (rowMiddle - a.y) / scale, chromiumY: y };
  }

  /** The frames the viewer drew since `sinceMs` (wall clock). */
  async function recording(sinceMs) {
    const exported = await viewer.evaluate("window.__browsish.exportRecordingBase64()");
    assert.ok(exported.base64, `a recording: ${JSON.stringify(exported)}`);
    const frames = drawnFrames(exported.base64, sinceMs);
    assert.ok(frames.length > 10, `the viewer drew while it scrolled (${frames.length} frames)`);
    return frames;
  }

  // --- 1. A thumb's swipe down the page, starting on the row and drifting sideways ---
  const start = await onScreen("row", 250);
  const touch = (type, x, y) =>
    viewer.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchEnd" ? [] : [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }],
    });
  let fx = start.x;
  let fy = start.y;
  const swipeAt = Date.now();
  await touch("touchStart", fx, fy);
  for (let i = 0; i < 24; i++) {
    await sleep(16);
    fx -= 1.2; // drifting left: a row at its start can scroll that way
    fy -= 14;
    await touch("touchMove", fx, fy);
  }
  await touch("touchEnd", fx, fy);
  await sleep(3_000); // the fling runs out and the viewer settles
  const swipe = await recording(swipeAt);
  const swiped = await inChromium("({ y: scrollY, row: document.getElementById('row').scrollLeft })");
  const local = await state();
  const back = largestStepBack(swipe, +1);
  console.log(
    `swipe: Chromium scrolled ${(swiped.y - start.chromiumY).toFixed(0)} px (row at ${swiped.row}); ` +
      `viewer at ${local.scrollY.toFixed(1)} vs Chromium ${swiped.y}; largest step back ${back.toFixed(1)} px over ${swipe.length} frames`,
  );
  assert.ok(swiped.y - start.chromiumY > 150, "a vertical swipe over the row scrolls the page in Chromium");
  assert.ok(back <= 2, `the viewer never jumps back while the page scrolls down (stepped back ${back.toFixed(1)} px)`);
  assert.ok(Math.abs(local.scrollY - swiped.y) <= 2, "the viewer ends where Chromium is");

  // --- 2. A mouse wheel over the row with a little sideways delta ---
  const wheelAt = await onScreen("row", 250);
  const wheelStart = Date.now();
  for (let i = 0; i < 12; i++) {
    await viewer.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: wheelAt.x,
      y: wheelAt.y,
      deltaX: 2,
      deltaY: 30,
    });
    await sleep(20);
  }
  await sleep(2_000);
  const wheel = await recording(wheelStart);
  const wheeled = await inChromium("({ y: scrollY, row: document.getElementById('row').scrollLeft })");
  const ranAhead = Math.max(...wheel.map((f) => Math.abs(f.y - wheelAt.chromiumY)));
  const afterWheel = await state();
  console.log(
    `wheel: Chromium page moved ${(wheeled.y - wheelAt.chromiumY).toFixed(0)} px (row at ${wheeled.row}); ` +
      `the viewer's page ran up to ${ranAhead.toFixed(1)} px from it`,
  );
  assert.ok(Math.abs(wheeled.y - wheelAt.chromiumY) <= 1, "Chromium hands each event to the row, not the page");
  assert.ok(ranAhead <= 2, `the viewer does not scroll the page Chromium leaves still (ran ${ranAhead.toFixed(1)} px)`);
  assert.ok(Math.abs(afterWheel.scrollY - wheeled.y) <= 2, "the viewer ends where Chromium is");

  // --- 3. A mouse wheel over a box that cancels wheel events ---
  const trapAt = await onScreen("trap", 250);
  const trapStart = Date.now();
  for (let i = 0; i < 16; i++) {
    await viewer.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: trapAt.x,
      y: trapAt.y,
      deltaX: 0,
      deltaY: 30,
    });
    await sleep(20);
  }
  await sleep(2_000);
  const trapped = await recording(trapStart);
  const stayed = await inChromium("scrollY");
  const ahead = Math.max(...trapped.map((f) => f.y - trapAt.chromiumY));
  const afterTrap = await state();
  console.log(
    `cancelled wheel: Chromium page moved ${(stayed - trapAt.chromiumY).toFixed(0)} px; ` +
      `the viewer ran up to ${ahead.toFixed(1)} px ahead of it (the wheel asked for ${16 * 30} px)`,
  );
  assert.ok(Math.abs(stayed - trapAt.chromiumY) <= 1, "the page's script keeps Chromium's page still");
  // It learns of the gap a round trip and a scene after each packet, so it runs a few packets
  // ahead; before it watched for this, it ran the whole gesture ahead and jumped back at the end.
  assert.ok(ahead <= 16 * 30 / 2, `the viewer notices within a few packets (ran ${ahead.toFixed(1)} px ahead)`);
  assert.ok(Math.abs(afterTrap.scrollY - stayed) <= 2, "the viewer ends where Chromium is");

  console.log("scroll latch e2e: OK");
} finally {
  await viewerChrome.stop();
  await browsish.stop();
  site.close();
}
