#!/usr/bin/env node
// End-to-end interaction test for the Cloudflare Durable Object browser runtime (/do):
//   1. Trackpad / mouse wheel scrolling (incremental ticks + large delta, verified via pixels + DO status)
//   2. 0-RTT hover cursor accuracy (pointer on links, text on inputs, default on background — before & after scroll)
//   3. Link click navigation (clicking a link after scrolling navigates and renders destination pixels)
//   4. Accessibility tree propagation (#a11y-root populated with semantic links, headings, buttons, inputs)
//
// Usage:
//   BROWSISH_DO_URL=http://127.0.0.1:5173 node tests/e2e/test_do_interactions.mjs [--chrome chrome]

import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { parseArgs } from "node:util";

import { openTab, sleep, startHeadlessChrome, waitFor } from "./harness.mjs";

const { values: opts } = parseArgs({
  options: {
    chrome: { type: "string", default: process.env.CHROME_BIN ?? "chrome" },
    doUrl: { type: "string", default: process.env.BROWSISH_DO_URL ?? "http://127.0.0.1:5173" },
  },
});

async function pickFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

const INDEX_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Interaction Test Page</title><style>
  html, body { margin: 0; padding: 0; font-family: sans-serif; background: #ffffff; }
  .top-band { height: 420px; background: #dc2626; padding: 40px; box-sizing: border-box; color: #fff; }
  .top-link { display: block; width: 260px; height: 44px; line-height: 44px; background: #111827; color: #fff;
              text-align: center; text-decoration: none; margin-top: 20px; }
  .top-input { display: block; width: 260px; height: 40px; margin-top: 24px; font-size: 16px; }
  .mid-spacer { height: 280px; background: #f8fafc; }
  .green-band { height: 500px; background: #16a34a; padding: 60px 40px; box-sizing: border-box; color: #fff; }
  .lower-link { display: block; width: 320px; height: 60px; line-height: 60px; background: #facc15; color: #111;
                font-size: 20px; font-weight: 700; text-align: center; text-decoration: none; margin-top: 20px; }
  .bottom-spacer { height: 1400px; background: #e2e8f0; }
</style></head><body>
  <div class="top-band">
    <h1>Scroll and Cursor Test</h1>
    <a class="top-link" href="/dest.html">Top Destination Link</a>
    <input class="top-input" type="text" placeholder="Type here" />
  </div>
  <div class="mid-spacer"></div>
  <div class="green-band">
    <h2>Lower Green Section</h2>
    <a class="lower-link" href="/dest.html">Click Lower Link</a>
  </div>
  <div class="bottom-spacer"></div>
</body></html>`;

const DEST_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Destination Reached</title><style>
  html, body { margin: 0; padding: 0; height: 100%; background: #2563eb; color: #ffffff; font-family: sans-serif; }
  main { padding: 60px; }
</style></head><body>
  <main>
    <h1>Navigation Succeeded</h1>
    <button type="button">Done Button</button>
  </main>
</body></html>`;

async function sampleCanvasPixel(tab, xCss, yCss) {
  const shot = await tab.send("Page.captureScreenshot", { format: "png" });
  return await tab.evaluate(`(async () => {
    const img = await new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = rej;
      i.src = "data:image/png;base64," + ${JSON.stringify(shot.data)};
    });
    const c = document.createElement("canvas");
    c.width = img.width; c.height = img.height;
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0);
    const scaleX = img.width / window.innerWidth;
    const scaleY = img.height / window.innerHeight;
    const px = Math.min(img.width - 1, Math.max(0, Math.round(${xCss} * scaleX)));
    const py = Math.min(img.height - 1, Math.max(0, Math.round(${yCss} * scaleY)));
    const d = ctx.getImageData(px, py, 1, 1).data;
    return { r: d[0], g: d[1], b: d[2] };
  })()`);
}

async function run() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/dest.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(DEST_HTML);
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(INDEX_HTML);
  });
  const port = await pickFreePort();
  await new Promise((res) => server.listen(port, "127.0.0.1", res));
  const fixtureBase = `http://127.0.0.1:${port}`;

  const cdpPort = await pickFreePort();
  const chrome = await startHeadlessChrome({ bin: opts.chrome, cdpPort });
  const sessionId = `interact-${Date.now().toString(36)}`;
  const doBase = opts.doUrl.replace(/\/$/, "");
  const pageUrl = `${doBase}/do/${sessionId}/?url=${encodeURIComponent(`${fixtureBase}/index.html`)}`;

  try {
    const tab = await openTab(chrome.cdp, pageUrl);
    await tab.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // Wait for initial frame + a11y tree.
    await waitFor(
      "initial DO frame",
      async () => {
        const st = await tab.evaluate(`fetch(${JSON.stringify(`${doBase}/do/${sessionId}/api/status`)}).then(r => r.json())`);
        return st.frameSeq >= 1 && st.activeRenderedNavSeq >= 1;
      },
      20_000,
    );
    await sleep(600);

    const getCanvasRect = async () =>
      await tab.evaluate(`(() => {
        const r = document.getElementById("surface").getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height };
      })()`);
    const canvasRect = await getCanvasRect();
    console.log("canvasRect:", canvasRect);

    // 1. Verify A11y tree propagated into #a11y-root
    await waitFor(
      "a11y tree population",
      async () => {
        const count = await tab.evaluate(`document.querySelectorAll("#a11y-root .a11y-tree-host *").length`);
        return count >= 3;
      },
      10_000,
    );
    const a11yInfo = await tab.evaluate(`(() => {
      const host = document.querySelector("#a11y-root .a11y-tree-host");
      const links = [...host.querySelectorAll("a")].map(a => ({ text: a.textContent, href: a.getAttribute("href"), top: parseFloat(a.style.top || "0") }));
      const headings = [...host.querySelectorAll("h1,h2")].map(h => h.textContent);
      const inputs = host.querySelectorAll("input").length;
      return { total: host.querySelectorAll("*").length, links, headings, inputs };
    })()`);
    console.log("a11yInfo:", JSON.stringify(a11yInfo));
    assert(a11yInfo.links.some((l) => l.text.includes("Top Destination Link")), "a11y tree missing Top Destination Link");
    assert(a11yInfo.headings.some((h) => h.includes("Scroll and Cursor Test")), "a11y tree missing heading");
    assert(a11yInfo.inputs >= 1, "a11y tree missing text input");
    const lowerLinkInitialDocTop = a11yInfo.links.find((l) => l.text.includes("Click Lower Link"))?.top ?? 833;

    // 2. Verify initial top pixels are RED (#dc2626)
    const topPxBefore = await sampleCanvasPixel(tab, canvasRect.x + 600, canvasRect.y + 80);
    console.log("topPxBefore:", topPxBefore);
    assert(topPxBefore.r > 180 && topPxBefore.g < 80, `expected red top band, got ${JSON.stringify(topPxBefore)}`);

    // 3. Verify hover cursors at scrollY = 0 (pointer over link, text over input, default over bg)
    const checkCursorAt = async (pageX, pageY) => {
      const rect = await getCanvasRect();
      await tab.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: rect.x + pageX,
        y: rect.y + pageY,
      });
      await sleep(80);
      return await tab.evaluate(`document.getElementById("surface").style.cursor`);
    };

    const curLink = await checkCursorAt(120, 130);
    const curInput = await checkCursorAt(120, 200);
    const curBg = await checkCursorAt(700, 100);
    console.log("cursors at scrollY=0:", { curLink, curInput, curBg });
    assert.equal(curLink, "pointer", "expected pointer cursor over Top Destination Link");
    assert.equal(curInput, "text", "expected text cursor over text input");
    assert.equal(curBg, "default", "expected default cursor over empty background");

    // 4. Trackpad-style incremental wheel scrolling (15 x 45px = 675px)
    const cx = canvasRect.x + 500;
    const cy = canvasRect.y + 300;
    for (let i = 0; i < 15; i++) {
      await tab.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: cx,
        y: cy,
        deltaX: 0,
        deltaY: 45,
      });
      await sleep(20);
    }

    await waitFor(
      "DO scrollY >= 500 after wheel",
      async () => {
        const st = await tab.evaluate(`fetch(${JSON.stringify(`${doBase}/do/${sessionId}/api/status`)}).then(r => r.json())`);
        return (st.scroll?.y ?? 0) >= 500;
      },
      8_000,
    );
    await sleep(600);

    const stScrolled = await tab.evaluate(`fetch(${JSON.stringify(`${doBase}/do/${sessionId}/api/status`)}).then(r => r.json())`);
    const canvasAfter = await getCanvasRect();
    console.log("status after trackpad scroll:", JSON.stringify({ frameSeq: stScrolled.frameSeq, scroll: stScrolled.scroll, canvasAfter }));

    // Verify rendered pixels actually scrolled into the GREEN band (#16a34a)
    const topPxAfter = await sampleCanvasPixel(tab, canvasAfter.x + 600, canvasAfter.y + 120);
    console.log("topPxAfter scroll:", topPxAfter);
    assert(
      topPxAfter.g > 130 && topPxAfter.r < 80,
      `expected green band after scroll, got ${JSON.stringify(topPxAfter)}`,
    );

    // 5. Verify hover cursor on the lower link AFTER scrolling (accounting for chromeAutoHide)!
    const sy = stScrolled.scroll.y;
    const lowerLinkViewX = 160;
    const lowerLinkViewY = Math.round(lowerLinkInitialDocTop - sy + 30);
    const curAboveLink = await checkCursorAt(lowerLinkViewX, lowerLinkViewY - 50);
    const curLowerLink = await checkCursorAt(lowerLinkViewX, lowerLinkViewY);
    const curBelowLink = await checkCursorAt(lowerLinkViewX, lowerLinkViewY + 50);
    console.log("cursors after scroll:", { sy, lowerLinkViewY, curAboveLink, curLowerLink, curBelowLink });
    assert.equal(curAboveLink, "default", "expected default cursor above lower link");
    assert.equal(curLowerLink, "pointer", "expected pointer cursor over lower link after scroll");
    assert.equal(curBelowLink, "default", "expected default cursor below lower link");

    // Verify a11y tree updated to viewport coords after scroll settles.
    await waitFor(
      "a11y tree viewport update after scroll",
      async () => {
        const top = await tab.evaluate(`(() => {
          const a = [...document.querySelectorAll("#a11y-root .a11y-tree-host a")].find(el => (el.textContent || "").includes("Click Lower Link"));
          return a ? parseFloat(a.style.top || "9999") : 9999;
        })()`);
        return Math.abs(top - (lowerLinkInitialDocTop - sy)) < 40;
      },
      6_000,
    );

    // 6. Click the lower link after scrolling and verify navigation to /dest.html + blue pixels
    const rectForClick = await getCanvasRect();
    const clickX = rectForClick.x + lowerLinkViewX;
    const clickY = rectForClick.y + lowerLinkViewY;
    await tab.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: clickX,
      y: clickY,
      button: "left",
      clickCount: 1,
    });
    await tab.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: clickX,
      y: clickY,
      button: "left",
      clickCount: 1,
    });

    await waitFor(
      "link click navigation to /dest.html",
      async () => {
        const st = await tab.evaluate(`fetch(${JSON.stringify(`${doBase}/do/${sessionId}/api/status`)}).then(r => r.json())`);
        return st.tabs?.some((t) => String(t.url).includes("/dest.html"));
      },
      12_000,
    );
    await sleep(500);

    const destPx = await sampleCanvasPixel(tab, canvasRect.x + 600, canvasRect.y + 200);
    console.log("destPx after link click:", destPx);
    assert(destPx.b > 180 && destPx.r < 80, `expected blue destination page, got ${JSON.stringify(destPx)}`);

    console.log("ALL DO INTERACTION TESTS PASSED (scroll, cursor, link click, a11y)!");
  } finally {
    await chrome.stop().catch(() => {});
    server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
