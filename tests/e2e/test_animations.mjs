#!/usr/bin/env node
// End-to-end test that what Chromium's compositor paints by itself reaches a viewer while it
// changes: background-color and clip-path animations, which run off the main thread, and CSS
// paint() images. A box whose colour animates used to be missing until the animation ended.
//
// Usage: node tests/e2e/test_animations.mjs --bin target/release/browsish-chrome/browsish

import assert from "node:assert/strict";
import http from "node:http";
import { parseArgs } from "node:util";

import { api, decodePng, startBrowsish, startViewerBrowser, viewerState, waitFor } from "./harness.mjs";

const { values: opts } = parseArgs({
  options: {
    bin: { type: "string" },
    port: { type: "string", default: "4921" },
    "cdp-port": { type: "string", default: "9391" },
    "viewer-port": { type: "string", default: "4922" },
    "viewer-cdp-port": { type: "string", default: "9392" },
  },
});
assert.ok(opts.bin, "pass --bin");

const PAGE_COLOR = [255, 255, 221];
const GREEN = [0, 128, 0];

/** Boxes 100px square, 20px apart. Animations take 200 s and start halfway: they stay mid-way. */
const BOXES = ["plain", "rounded", "many-cornered", "clipped", "painted"];
const html = `<!doctype html><title>Animations</title><style>
  body { margin: 0; background: rgb(${PAGE_COLOR}) }
  div { position: absolute; top: 20px; width: 100px; height: 100px }
  @keyframes fade { from { background-color: #fff } to { background-color: #00f } }
  @keyframes cut { from { clip-path: inset(0 0 0 0) } to { clip-path: inset(0 100% 0 0) } }
  #plain, #rounded, #many-cornered { animation: fade 200s linear -100s }
  #rounded { border-radius: 12px }
  #many-cornered { border-radius: 4px 30px 8px 20px }
  #clipped { background: rgb(${GREEN}); animation: cut 200s linear -100s }
  #painted { background: paint(flat) }
  ${BOXES.map((id, i) => `#${id} { left: ${20 + 120 * i}px }`).join("\n")}
</style>${BOXES.map((id) => `<div id="${id}"></div>`).join("")}
<script>CSS.paintWorklet.addModule("/flat.js")</script>`;
const flat = `registerPaint("flat", class {
  paint(ctx, size) { ctx.fillStyle = "rgb(${GREEN})"; ctx.fillRect(0, 0, size.width, size.height); }
});`;

const pages = http.createServer((req, res) => {
  const script = req.url === "/flat.js";
  res.writeHead(200, { "Content-Type": script ? "text/javascript" : "text/html; charset=utf-8" });
  res.end(script ? flat : html);
});
await new Promise((resolve) => pages.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${pages.address().port}/`;

const inner = await startBrowsish({ bin: opts.bin, port: opts.port, cdpPort: opts["cdp-port"] });
const viewers = await startViewerBrowser({
  bin: opts.bin,
  port: opts["viewer-port"],
  cdpPort: opts["viewer-cdp-port"],
});
let failed = false;
try {
  const { tab_id: tab } = await api(inner.base, "/api/tabs", { method: "POST", body: { url } });
  const viewer = await viewers.open(`${inner.base}/?worker=1&hud=0`);
  await waitFor("the page shown", async () => (await viewerState(viewer)).activeTabId === tab);
  const view = await viewer.locator("#viewport-wrap").boundingBox();

  /** The colour the viewer shows at (`x`, `y`) of box `id`. */
  const colorAt = async (id, x, y) => {
    const clip = { x: view.x + 20 + 120 * BOXES.indexOf(id) + x, y: view.y + 20 + y, width: 1, height: 1 };
    const { pixels } = decodePng(await viewer.screenshot({ clip }));
    return [...pixels.subarray(0, 3)];
  };
  const shows = (what, id, x, y, expected) => {
    let seen;
    return waitFor(what, async () => expected((seen = await colorAt(id, x, y)))).catch((err) => {
      throw new Error(`${err.message}; it shows rgb(${seen})`);
    });
  };
  const like = (color) => (seen) => seen.every((v, i) => Math.abs(v - color[i]) <= 3);

  await shows("the page's own colour", "plain", 110, 50, like(PAGE_COLOR));
  for (const id of ["plain", "rounded", "many-cornered"]) {
    const midway = ([r, g, b]) => b >= 252 && Math.abs(r - g) <= 3 && r > 20 && r < 130;
    await shows(`the ${id} box midway between white and blue`, id, 50, 50, midway);
    const [before] = await colorAt(id, 50, 50);
    await shows(`the ${id} box bluer than it was`, id, 50, 50, ([r]) => r < before);
  }
  await shows("a rounded corner cut off", "rounded", 1, 1, like(PAGE_COLOR));
  await shows("the clipped box's left", "clipped", 10, 50, like(GREEN));
  await shows("nothing where the clip has cut", "clipped", 90, 50, like(PAGE_COLOR));
  await shows("the paint() image", "painted", 50, 50, like(GREEN));

  console.log("PASS animations e2e");
} catch (err) {
  failed = true;
  console.error("FAIL", err);
} finally {
  await viewers.stop();
  await inner.stop();
  pages.close();
}
process.exit(failed ? 1 : 0);
