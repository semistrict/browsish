#!/usr/bin/env node
// End-to-end test of how the Browsish client presents extension popups and side panels:
// as Chrome does, over and beside the live page instead of replacing it.
//
// A second Browsish instance plays the user's browser: it opens the client of the
// instance under test, and the test drives that client with real clicks and keys over
// the outer instance's DevTools port, while it checks the surfaces through the inner
// instance's HTTP API and per-tab CDP endpoints. It checks that:
//   - a toolbar click shows the popup as a bubble hanging from its toolbar button, at
//     the popup's real size, rendered, while the page stays the page;
//   - clicks and keys in the bubble reach the popup;
//   - a click outside, Escape, or the toolbar button again close it;
//   - the side panel docks beside the page, at its real size, and the page narrows;
//   - the side panel's close button closes it and the page widens again;
//   - the main-thread renderer shows popups too, and every viewer keeps showing the page;
//   - the browser menu offers to connect a password manager, and opens one once connected.
//
// Usage (needs `npm install` in deploy/cloudflare/container/mcp, for Playwright):
//   node tests/e2e/test_extension_surfaces.mjs --bin target/release/browsish-chrome/browsish

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { inflateSync } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { api, evaluateInTab, startBrowsish, startFixtureServer, waitFor } from "./harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const mcpDir = path.resolve(here, "../../deploy/cloudflare/container/mcp");
const fixtureSrc = path.join(here, "fixtures/extensions/activetab-fixture");
const FIXTURE_ID = "hmaofbgpjonamenppkpekefbacnbpmll";

const requireMcp = createRequire(path.join(mcpDir, "package.json"));
const playwright = await import(pathToFileURL(requireMcp.resolve("playwright")).href);
const { chromium } = playwright.default ?? playwright;

const { values: opts } = parseArgs({
  options: {
    bin: { type: "string" },
    port: { type: "string", default: "4871" },
    "cdp-port": { type: "string", default: "9341" },
    "viewer-port": { type: "string", default: "4872" },
    "viewer-cdp-port": { type: "string", default: "9342" },
  },
});
assert.ok(opts.bin, "pass --bin");

// --- Screenshots ----------------------------------------------------------------------------

/** Decodes an 8-bit RGB(A), non-interlaced PNG into `{ width, height, channels, pixels }`. */
function decodePng(buf) {
  let pos = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.equal(data[8], 8, "8-bit PNG");
      channels = { 2: 3, 6: 4 }[data[9]];
      assert.ok(channels, `PNG color type ${data[9]}`);
    } else if (type === "IDAT") {
      idat.push(data);
    }
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? pixels[y * stride + x - channels] : 0;
      const b = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const c = x >= channels && y > 0 ? pixels[(y - 1) * stride + x - channels] : 0;
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      const predictor = [0, a, b, (a + b) >> 1, paeth][filter];
      pixels[y * stride + x] = (line[x] + predictor) & 0xff;
    }
  }
  return { width, height, channels, pixels };
}

/** Fractions of near-white and of dark pixels in a viewer screenshot of `rect`. */
async function inkIn(page, rect) {
  const png = decodePng(await page.screenshot({ clip: rect }));
  let white = 0;
  let dark = 0;
  for (let i = 0; i < png.pixels.length; i += png.channels) {
    const lum = (png.pixels[i] + png.pixels[i + 1] + png.pixels[i + 2]) / 3;
    if (lum > 235) white += 1;
    else if (lum < 90) dark += 1;
  }
  const total = png.width * png.height;
  return { white: white / total, dark: dark / total };
}

// --- Inner instance -------------------------------------------------------------------------

let inner;

async function targets(kind) {
  const { tabs } = await api(inner.base, "/api/tabs");
  return tabs.filter((t) => !kind || t.kind === kind);
}

async function openSurface(kind) {
  return waitFor(`${kind} target`, async () => (await targets(kind))[0]);
}

async function surfaceGone(kind) {
  await waitFor(`${kind} closed`, async () => (await targets(kind)).length === 0);
}

/** A surface's or tab's own window size, from inside it. */
async function windowSize(tabId) {
  return evaluateInTab(inner.base, tabId, "({ w: innerWidth, h: innerHeight })");
}

// --- Viewer ---------------------------------------------------------------------------------

/** Client rect of `selector` in the viewer, or null when it is absent or hidden. */
async function rectOf(viewer, selector) {
  return viewer.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    return { x: r.left, y: r.top, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
  }, selector);
}

async function viewerState(viewer) {
  return viewer.evaluate(() => window.__browsish.getState());
}

async function shownBubble(viewer) {
  return waitFor("popup bubble", () => rectOf(viewer, ".ext-popup-bubble:not(.pending) canvas"));
}

async function bubbleGone(viewer) {
  await waitFor("popup bubble removed", async () => (await viewer.$(".ext-popup-bubble")) === null);
}

const near = (actual, expected, what, tolerance = 1.5) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual} vs ${expected}`);

// --- Test -----------------------------------------------------------------------------------

const work = await fs.mkdtemp(path.join(os.tmpdir(), "browsish-surfaces-e2e-"));
const extDir = path.join(work, "dist");
await fs.cp(fixtureSrc, extDir, { recursive: true });
const fixtureServer = await startFixtureServer();
const fixtureUrl = `http://127.0.0.1:${fixtureServer.address().port}/`;

inner = await startBrowsish({ bin: opts.bin, port: opts.port, cdpPort: opts["cdp-port"] });
const outer = await startBrowsish({
  bin: opts.bin,
  port: opts["viewer-port"],
  cdpPort: opts["viewer-cdp-port"],
});
let viewerBrowser;
let failed = false;
try {
  console.log("1. Load the fixture and open the client in the viewer browser");
  const loaded = await api(inner.base, "/api/extensions/unpacked", { method: "POST", body: { path: extDir } });
  assert.equal(loaded.extension.id, FIXTURE_ID);
  const clientUrl = `${inner.base}/?worker=1&hud=0&url=${encodeURIComponent(fixtureUrl)}`;
  await api(outer.base, "/api/tabs", { method: "POST", body: { url: clientUrl } });
  viewerBrowser = await chromium.connectOverCDP(outer.cdp);
  const viewer = await waitFor("viewer page", () =>
    viewerBrowser.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith(inner.base)),
  );
  const pageTab = await waitFor("page tab on the fixture", async () =>
    (await targets("tab")).find((t) => t.url.startsWith(fixtureUrl)),
  );
  const actionSel = `.ext-toolbar-btn[data-extension-id="${FIXTURE_ID}"]`;
  await waitFor("connected viewer with the toolbar button", async () =>
    (await viewerState(viewer)).connected && (await rectOf(viewer, actionSel)),
    30_000,
  );

  console.log("2. A toolbar click shows the popup as a bubble under its button, at its real size");
  await viewer.click(actionSel);
  const popup = await openSurface("extension_popup");
  let bubble = await shownBubble(viewer);
  const popupSize = await waitFor("popup laid out", async () => {
    const size = await windowSize(popup.tab_id);
    const current = await rectOf(viewer, ".ext-popup-bubble canvas");
    return current && Math.abs(current.width - size.w) <= 1 && Math.abs(current.height - size.h) <= 1 && size;
  });
  bubble = await rectOf(viewer, ".ext-popup-bubble canvas");
  console.log(`   popup ${popupSize.w}x${popupSize.h}, bubble at (${bubble.x}, ${bubble.y})`);
  assert.ok(popupSize.w < 500 && popupSize.h < 600, "a popup is small, not the whole window");
  const button = await rectOf(viewer, actionSel);
  near(bubble.right, button.right, "bubble right-aligned with its button");
  near(bubble.y, button.bottom + 4, "bubble hangs just below its button");
  const state = await viewerState(viewer);
  assert.equal(state.activeTabId, pageTab.tab_id, "the viewer still shows the page");
  assert.equal((await api(inner.base, "/api/tabs")).active_tab_id, pageTab.tab_id, "the page stays the active tab");
  const ink = await waitFor("popup rendered", async () => {
    const found = await inkIn(viewer, bubble);
    return found.white > 0.5 && found.dark > 0.002 && found;
  });
  console.log(`   bubble pixels: ${(ink.white * 100).toFixed(0)}% white, ${(ink.dark * 100).toFixed(1)}% ink`);

  console.log("3. Clicks and keys in the bubble reach the popup");
  const note = await evaluateInTab(
    inner.base,
    popup.tab_id,
    "(() => { const r = document.getElementById('note').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()",
  );
  await viewer.mouse.click(bubble.x + note.x, bubble.y + note.y);
  await viewer.keyboard.type("bubble");
  await waitFor("typed into the popup", async () =>
    (await evaluateInTab(inner.base, popup.tab_id, "document.getElementById('note').value")) === "bubble",
  );

  console.log("4. A click on the page outside the bubble closes the popup");
  const content = await rectOf(viewer, "#viewport-wrap");
  await viewer.mouse.click(content.x + 40, content.bottom - 40);
  await bubbleGone(viewer);
  await surfaceGone("extension_popup");

  console.log("5. Escape and the toolbar button close it too");
  await viewer.click(actionSel);
  await openSurface("extension_popup");
  await shownBubble(viewer);
  await viewer.keyboard.press("Escape");
  await bubbleGone(viewer);
  await surfaceGone("extension_popup");
  await viewer.click(actionSel);
  await openSurface("extension_popup");
  await shownBubble(viewer);
  await viewer.click(actionSel);
  await bubbleGone(viewer);
  await surfaceGone("extension_popup");

  console.log("6. The side panel docks beside the page, at its real size, and the page narrows");
  const fullWidth = (await windowSize(pageTab.tab_id)).w;
  await api(inner.base, `/api/extensions/${FIXTURE_ID}/side-panel`, { method: "POST", body: { tab_id: pageTab.tab_id } });
  const panel = await openSurface("extension_side_panel");
  const panelSize = await waitFor("side panel shown at its size", async () => {
    const size = await windowSize(panel.tab_id);
    const canvas = await rectOf(viewer, "#ext-side-panel.open canvas");
    return canvas && Math.abs(canvas.width - size.w) <= 1 && Math.abs(canvas.height - size.h) <= 1 && size;
  });
  const dock = await rectOf(viewer, "#ext-side-panel");
  const wrap = await rectOf(viewer, "#viewport-wrap");
  console.log(`   side panel ${panelSize.w}x${panelSize.h}, page area ${wrap.width}px wide`);
  near(wrap.right, dock.x, "the panel docks against the page's right edge");
  let pageWidth = fullWidth;
  await waitFor(`page narrowed to its area (${wrap.width}px)`, async () => {
    pageWidth = (await windowSize(pageTab.tab_id)).w;
    return Math.abs(pageWidth - wrap.width) <= 1;
  }).catch((err) => {
    throw new Error(`${err.message}; page is ${pageWidth}px wide, ${fullWidth}px without the panel`);
  });
  assert.ok((await windowSize(pageTab.tab_id)).w < fullWidth, "the page is narrower with the panel open");
  assert.equal((await viewerState(viewer)).activeTabId, pageTab.tab_id, "the viewer still shows the page");

  console.log("7. The side panel's close button closes it and the page widens again");
  await viewer.click("#ext-side-panel .ext-side-panel-close");
  await surfaceGone("extension_side_panel");
  await waitFor("side panel hidden", async () => (await rectOf(viewer, "#ext-side-panel")) === null);
  await waitFor("page full width again", async () => (await windowSize(pageTab.tab_id)).w === fullWidth);

  console.log("8. A second viewer, rendering on the main thread, shows the popup over its page too");
  await api(outer.base, "/api/tabs", { method: "POST", body: { url: `${inner.base}/?worker=0&hud=0&session=share` } });
  const second = await waitFor("second viewer page", () =>
    viewerBrowser
      .contexts()
      .flatMap((c) => c.pages())
      .find((p) => p !== viewer && p.url().startsWith(inner.base)),
  );
  await second.bringToFront();
  await waitFor("second viewer connected", async () =>
    (await viewerState(second)).connected && (await rectOf(second, actionSel)),
    30_000,
  );
  await second.click(actionSel);
  const popupAgain = await openSurface("extension_popup");
  const size = await windowSize(popupAgain.tab_id);
  const bubbleAgain = await waitFor("main-thread bubble at the popup's size", async () => {
    const r = await rectOf(second, ".ext-popup-bubble:not(.pending) canvas");
    return r && Math.abs(r.width - size.w) <= 1 && Math.abs(r.height - size.h) <= 1 && r;
  });
  await waitFor("main-thread bubble rendered", async () => {
    const found = await inkIn(second, bubbleAgain);
    return found.white > 0.5 && found.dark > 0.002;
  });
  assert.equal((await viewerState(second)).activeTabId, pageTab.tab_id, "the second viewer shows the page");
  assert.equal((await viewerState(viewer)).activeTabId, pageTab.tab_id, "the first viewer still shows the page");
  assert.ok(await rectOf(viewer, ".ext-popup-bubble canvas"), "the first viewer shows the popup too");
  const secondContent = await rectOf(second, "#viewport-wrap");
  await second.mouse.click(secondContent.x + 40, secondContent.bottom - 40);
  await bubbleGone(second);
  await bubbleGone(viewer);
  await surfaceGone("extension_popup");

  console.log("9. The browser menu connects a password manager, then opens it");
  await viewer.bringToFront();
  await viewer.click("#btn-menu");
  assert.equal(await viewer.textContent("#vault-label"), "Connect your vault");
  await viewer.click("#btn-vault");
  await viewer.getByRole("button", { name: "Add Bitwarden" }).waitFor();
  const vault = await api(inner.base, "/api/extensions/unpacked", {
    method: "POST",
    body: { path: path.join(here, "fixtures/extensions/vault-fixture") },
  });
  assert.equal(vault.extension.vault, true);
  await viewer.getByRole("button", { name: "Add Bitwarden" }).waitFor({ state: "detached" });
  await viewer.click("#browsish-drawer-close");
  await viewer.click("#btn-menu");
  await waitFor("menu item to open it", async () => (await viewer.textContent("#vault-label")) === "Open your vault");
  await viewer.click("#btn-vault");
  assert.equal((await openSurface("extension_popup")).extension_id, vault.extension.id);
  const vaultBubble = await shownBubble(viewer);
  await waitFor("the vault rendered for its user", async () => {
    const found = await inkIn(viewer, vaultBubble);
    return found.white > 0.5 && found.dark > 0.002;
  });

  console.log("PASS extension surfaces e2e");
} catch (err) {
  failed = true;
  console.error("FAIL", err);
} finally {
  await viewerBrowser?.close().catch(() => {});
  await outer.stop();
  await inner.stop();
  fixtureServer.close();
  await fs.rm(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
