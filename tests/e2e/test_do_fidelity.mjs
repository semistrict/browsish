#!/usr/bin/env node
// Pixel-comparison fidelity test for the Cloudflare Durable Object browser runtime (/do).
// Serves Browsish's existing tests/fidelity/fixtures/ over local HTTP, renders each fixture in:
//   (a) real headless Chrome (reference ground truth), and
//   (b) BrowsishKitesurf DO -> BVS v1 -> real CanvasKit client at /do/<fixture>/?bare=1
// Then compares rendered RGBA pixels directly (MAE + pixel match %) and asserts zero
// CanvasKit worker errors, zero blank frames, and clip-layer transform correctness.
//
// Usage:
//   BROWSISH_DO_URL=http://127.0.0.1:5173 node tests/e2e/test_do_fidelity.mjs [--chrome chrome]

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { openTab, sleep, startHeadlessChrome, waitFor } from "./harness.mjs";

const { values: opts } = parseArgs({
  options: {
    chrome: { type: "string", default: process.env.CHROME_BIN ?? "chrome" },
    doUrl: { type: "string", default: process.env.BROWSISH_DO_URL ?? "http://127.0.0.1:5173" },
    saveDir: { type: "string", default: "" },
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

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const fixturesDir = path.join(repoRoot, "tests/fidelity/fixtures");

// Dedicated clip-layer transform regression fixture (translated overflow:hidden + border-radius + opacity).
const CLIP_REGRESSION_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Clip Regression</title><style>
  html, body { margin: 0; padding: 0; background: #f8fafc; font-family: sans-serif; }
  .outer { margin: 120px 0 0 180px; width: 420px; height: 220px; overflow: hidden;
           border-radius: 16px; background: #1e293b; padding: 24px; box-sizing: border-box; }
  .inner { margin: 20px 0 0 30px; width: 320px; height: 90px; overflow: hidden;
           border-radius: 12px; background: #2563eb; opacity: 0.92;
           display: flex; align-items: center; justify-content: center; }
  .badge { width: 56px; height: 56px; border-radius: 50%; overflow: hidden;
           background: #f59e0b; margin-right: 16px; flex: none; }
  .label { color: #ffffff; font-size: 24px; font-weight: 700; white-space: nowrap; overflow: hidden; }
</style></head><body>
  <div class="outer"><div class="inner">
    <div class="badge"></div>
    <div class="label">CLIP OK 12345</div>
  </div></div>
</body></html>`;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

const FIXTURES = [
  { name: "clip_regression", path: "/__clip_regression.html", maxMae: 8.0, minMatchPct: 95.0 },
  { name: "01_layout_typography", path: "/01_layout_typography.html", maxMae: 25.0, minMatchPct: 75.0 },
  { name: "02_gradients", path: "/02_gradients.html", maxMae: 22.0, minMatchPct: 80.0 },
  { name: "03_shadows_blurs", path: "/03_shadows_blurs.html", maxMae: 25.0, minMatchPct: 78.0 },
  { name: "05_patterns_images", path: "/05_patterns_images.html", maxMae: 25.0, minMatchPct: 75.0 },
  { name: "06_svg_paths", path: "/06_svg_paths.html", maxMae: 25.0, minMatchPct: 75.0 },
];

async function comparePngBase64(tab, refB64, gotB64) {
  return await tab.evaluate(`(async () => {
    const load = (b64) => new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = rej;
      img.src = "data:image/png;base64," + b64;
    });
    const [a, b] = await Promise.all([load(${JSON.stringify(refB64)}), load(${JSON.stringify(gotB64)})]);
    const w = Math.min(a.width, b.width);
    const h = Math.min(a.height, b.height);
    const ca = document.createElement("canvas"); ca.width = w; ca.height = h;
    const cb = document.createElement("canvas"); cb.width = w; cb.height = h;
    const xa = ca.getContext("2d"); xa.drawImage(a, 0, 0);
    const xb = cb.getContext("2d"); xb.drawImage(b, 0, 0);
    const da = xa.getImageData(0, 0, w, h).data;
    const db = xb.getImageData(0, 0, w, h).data;
    let absSum = 0;
    let matched = 0;
    let refNonBg = 0;
    let gotNonBg = 0;
    const bgR = da[0], bgG = da[1], bgB = da[2];
    const total = w * h;
    for (let i = 0; i < da.length; i += 4) {
      const dr = Math.abs(da[i] - db[i]);
      const dg = Math.abs(da[i + 1] - db[i + 1]);
      const db_ = Math.abs(da[i + 2] - db[i + 2]);
      absSum += (dr + dg + db_) / 3;
      if (dr <= 18 && dg <= 18 && db_ <= 18) matched++;
      if (Math.abs(da[i] - bgR) + Math.abs(da[i + 1] - bgG) + Math.abs(da[i + 2] - bgB) > 15) refNonBg++;
      if (Math.abs(db[i] - bgR) + Math.abs(db[i + 1] - bgG) + Math.abs(db[i + 2] - bgB) > 15) gotNonBg++;
    }
    return {
      w, h,
      mae: absSum / total,
      matchPct: (matched * 100) / total,
      refNonBgPct: (refNonBg * 100) / total,
      gotNonBgPct: (gotNonBg * 100) / total,
    };
  })()`);
}

async function run() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/__clip_regression.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(CLIP_REGRESSION_HTML);
      return;
    }
    const safePath = path.normalize(u.pathname).replace(/^(\.\.[/\\])+/, "");
    const filePath = path.join(fixturesDir, safePath);
    if (!filePath.startsWith(fixturesDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME[ext] ?? "application/octet-stream" });
    fs.createReadStream(filePath).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const fixtureBase = `http://127.0.0.1:${server.address().port}`;

  // Verify /do/media-stream returns 204 directly (never 302 redirect loop or WS reconnect)
  const mediaRes = await fetch(`${opts.doUrl}/do/media-stream`, { redirect: "manual" });
  assert.equal(mediaRes.status, 204, `expected /do/media-stream -> 204, got ${mediaRes.status}`);

  const cdpPort = await pickFreePort();
  const chrome = await startHeadlessChrome({ bin: opts.chrome, cdpPort });
  const cmpTab = await openTab(chrome.cdp, "about:blank");
  if (opts.saveDir) fs.mkdirSync(opts.saveDir, { recursive: true });

  try {
    let failures = 0;
    for (const fx of FIXTURES) {
      const targetUrl = `${fixtureBase}${fx.path}`;

      // 1. Reference screenshot in real Chrome
      const refTab = await openTab(chrome.cdp, targetUrl);
      await refTab.send("Emulation.setDeviceMetricsOverride", {
        width: 1280,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await sleep(800);
      const { data: refPng } = await refTab.send("Page.captureScreenshot", { format: "png" });
      await refTab.send("Page.close").catch(() => {});
      refTab.close();

      // 2. BrowsishKitesurf DO -> BVS v1 -> real CanvasKit client in bare=1 mode
      const sessionName = `fid-${fx.name.replace(/[^a-z0-9_-]/gi, "-")}-${Date.now().toString(36)}`;
      const doPageUrl = `${opts.doUrl}/do/${sessionName}/?bare=1&url=${encodeURIComponent(targetUrl)}`;
      const doTab = await openTab(chrome.cdp, "about:blank");
      await doTab.send("Page.enable").catch(() => {});
      await doTab.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          window.__errors = [];
          const origErr = console.error.bind(console);
          console.error = (...args) => { window.__errors.push(args.map(String).join(" ")); origErr(...args); };
          window.addEventListener("error", (e) => window.__errors.push("onerror: " + (e.message || e.error)));
          window.addEventListener("unhandledrejection", (e) => window.__errors.push("rejection: " + e.reason));
        })();`,
      });
      await doTab.send("Emulation.setDeviceMetricsOverride", {
        width: 1280,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await doTab.send("Page.navigate", { url: doPageUrl });

      // Wait until the DO finishes loading the target URL AND delivers a post-load BVS frame.
      let lastSt = null;
      await waitFor(
        `${fx.name} DO frame`,
        async () => {
          const st = await fetch(`${opts.doUrl}/do/${sessionName}/api/status`).then((r) => r.json());
          lastSt = st;
          return (
            st.tabs?.[0] &&
            !st.tabs[0].isLoading &&
            st.viewers >= 1 &&
            st.deliveredFrameSeq >= 1 &&
            st.activeNavSeq >= 1 &&
            st.activeRenderedNavSeq >= st.activeNavSeq
          );
        },
        20_000,
      );
      await sleep(800);

      const diag = await doTab.evaluate(`(() => {
        const c = document.querySelector("canvas");
        const hud = document.querySelector("#hud")?.textContent ?? "";
        const err = document.querySelector(".error-overlay, #error-banner, #toast")?.textContent ?? "";
        return {
          hud,
          err,
          canvasW: c?.width ?? -1,
          canvasH: c?.height ?? -1,
          bodyText: (document.body?.innerText ?? "").slice(0, 300),
          title: document.title,
          errors: window.__errors ?? [],
        };
      })()`);
      assert.ok(
        !diag.hud.includes("Worker error") && diag.errors.length === 0,
        `${fx.name}: CanvasKit worker/page error! hud=${diag.hud} errors=${JSON.stringify(diag.errors)}`,
      );

      const { data: doPng } = await doTab.send("Page.captureScreenshot", { format: "png" });
      await doTab.send("Page.close").catch(() => {});
      doTab.close();

      if (opts.saveDir) {
        fs.writeFileSync(path.join(opts.saveDir, `${fx.name}_ref.png`), Buffer.from(refPng, "base64"));
        fs.writeFileSync(path.join(opts.saveDir, `${fx.name}_do.png`), Buffer.from(doPng, "base64"));
      }

      const metrics = await comparePngBase64(cmpTab, refPng, doPng);
      const ok =
        metrics.mae <= fx.maxMae &&
        metrics.matchPct >= fx.minMatchPct &&
        metrics.gotNonBgPct >= Math.min(0.5, metrics.refNonBgPct * 0.25);

      console.log(
        `[fidelity] ${ok ? "PASS" : "FAIL"} ${fx.name.padEnd(24)} MAE=${metrics.mae.toFixed(2)} (max ${fx.maxMae}) match=${metrics.matchPct.toFixed(1)}% (min ${fx.minMatchPct}%) nonBg=${metrics.gotNonBgPct.toFixed(1)}% (ref ${metrics.refNonBgPct.toFixed(1)}%)`,
      );
      if (!ok) {
        console.log(`  diag:`, JSON.stringify(diag), `status:`, JSON.stringify(lastSt));
        failures++;
      }
    }
    assert.equal(failures, 0, `${failures} fidelity fixture(s) failed pixel comparison`);
    console.log(`[fidelity] ALL ${FIXTURES.length} PIXEL-COMPARISON FIXTURES PASSED!`);
  } finally {
    cmpTab.close();
    await chrome.stop();
    server.close();
  }
}

run().catch((err) => {
  console.error("[fidelity] FAILED:", err);
  process.exit(1);
});
