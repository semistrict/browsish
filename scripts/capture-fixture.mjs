#!/usr/bin/env node
/**
 * Capture a real website currently open in a Browsish read-write instance
 * into a self-contained offline MHTML regression test fixture.
 *
 * Usage:
 *   pnpm run capture-fixture <rw-url> [fixture-name] [--tab <id>] [--out <dir>] [--skip-cdp]
 *
 * Examples:
 *   pnpm run capture-fixture https://browsish.example.com/i/<token>/ deadline-article
 *   pnpm run capture-fixture http://127.0.0.1:4747/ my-bug --tab 1
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const USER_AGENT = "browsish-capture-fixture/1.0";

function usage(exitCode = 1) {
  console.error(
    `Usage: pnpm run capture-fixture <browsish-rw-url> [fixture-name] [--tab <id>] [--out <dir>] [--skip-cdp]`,
  );
  process.exit(exitCode);
}

function slugify(input) {
  return (
    input
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "captured-page"
  );
}

function parseArgs(argv) {
  const positional = [];
  let tabId = null;
  let outDir = null;
  let skipCdp = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      usage(0);
    } else if (arg === "--tab") {
      tabId = Number(argv[++i]);
      if (!Number.isInteger(tabId) || tabId <= 0) {
        console.error("Invalid --tab value");
        usage(1);
      }
    } else if (arg === "--out") {
      outDir = argv[++i];
      if (!outDir) usage(1);
    } else if (arg === "--skip-cdp") {
      skipCdp = true;
    } else if (arg.startsWith("-")) {
      console.error(`Unknown flag: ${arg}`);
      usage(1);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length < 1) {
    usage(1);
  }

  return {
    baseUrl: positional[0].replace(/\/+$/, ""),
    name: positional[1] ?? null,
    tabId,
    outDir,
    skipCdp,
  };
}

function redactUrl(url) {
  return String(url).replace(/\/i\/[^/]+/g, "/i/<redacted>");
}

async function fetchChecked(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`GET ${redactUrl(url)} -> ${res.status} ${res.statusText}: ${body.slice(0, 200)}`);
  }
  return res;
}

async function inspectViaCdp(wsUrl) {
  if (typeof WebSocket !== "function") {
    throw new Error("Node 22+ built-in WebSocket is required for CDP inspection");
  }

  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          ws.close();
        } catch {}
        reject(new Error(`CDP WebSocket timed out after 15s (${redactUrl(wsUrl)})`));
      }
    }, 15_000);

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try {
        ws.close();
      } catch {}
      if (err) reject(err);
      else resolve(val);
    };

    const expression = `(() => {
      const fonts = [];
      try {
        for (const f of document.fonts) {
          fonts.push({
            family: f.family,
            weight: f.weight,
            style: f.style,
            stretch: f.stretch,
            status: f.status,
            unicodeRange: f.unicodeRange,
          });
        }
      } catch {}

      const selectors = ["body", "h1", "h2", "article p", "main p", "p"];
      const styles = {};
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (!el) continue;
        const cs = getComputedStyle(el);
        styles[sel] = {
          textSample: (el.textContent || "").trim().slice(0, 80),
          fontFamily: cs.fontFamily,
          fontSize: cs.fontSize,
          fontWeight: cs.fontWeight,
          fontStyle: cs.fontStyle,
          fontStretch: cs.fontStretch,
          fontVariationSettings: cs.fontVariationSettings,
          fontSynthesis: cs.fontSynthesis,
          letterSpacing: cs.letterSpacing,
          lineHeight: cs.lineHeight,
          color: cs.color,
        };
      }

      return {
        url: location.href,
        title: document.title,
        viewport: {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          devicePixelRatio: window.devicePixelRatio,
          scrollX: window.scrollX,
          scrollY: window.scrollY,
        },
        documentFonts: fonts,
        computedStyles: styles,
      };
    })()`;

    ws.addEventListener("open", () => {
      ws.send(
        JSON.stringify({
          id: 1,
          method: "Runtime.evaluate",
          params: {
            expression,
            returnByValue: true,
            awaitPromise: false,
          },
        }),
      );
    });

    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(String(event.data));
        if (msg.id === 1) {
          if (msg.error) {
            finish(new Error(`CDP Runtime.evaluate error: ${JSON.stringify(msg.error)}`));
          } else {
            finish(null, msg.result?.result?.value ?? null);
          }
        }
      } catch {
        // Ignore non-JSON or unrelated events
      }
    });

    ws.addEventListener("error", (err) => {
      finish(new Error(`CDP WebSocket error: ${err?.message ?? "connection failed"}`));
    });
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  console.log(`Connecting to ${redactUrl(args.baseUrl)} ...`);
  const tabsRes = await fetchChecked(`${args.baseUrl}/api/tabs`);
  const tabsData = await tabsRes.json();
  const targetTabId =
    args.tabId ??
    (tabsData.active_tab_id > 0 ? tabsData.active_tab_id : tabsData.tabs?.[0]?.tab_id);

  if (!targetTabId) {
    throw new Error("No open tab found in target Browsish instance");
  }

  const tabMeta = (tabsData.tabs ?? []).find((t) => t.tab_id === targetTabId) ?? {};
  const fixtureName = args.name ?? slugify(tabMeta.url || `tab-${targetTabId}`);
  const destDir = path.resolve(
    args.outDir ?? path.join("tests", "fidelity", "fixtures", fixtureName),
  );
  fs.mkdirSync(destDir, { recursive: true });

  console.log(
    `Capturing tab ${targetTabId} (${tabMeta.url ?? "unknown url"}) -> ${path.relative(process.cwd(), destDir)}/`,
  );

  // 1. MHTML archive
  const mhtmlRes = await fetchChecked(`${args.baseUrl}/api/tabs/${targetTabId}/archive.mhtml`);
  const mhtmlBuf = Buffer.from(await mhtmlRes.arrayBuffer());
  fs.writeFileSync(path.join(destDir, "page.mhtml"), mhtmlBuf);
  console.log(`  wrote page.mhtml (${(mhtmlBuf.byteLength / 1024).toFixed(1)} KiB)`);

  // 2. BVS producer font diagnostics
  const fontsRes = await fetchChecked(`${args.baseUrl}/api/tabs/${targetTabId}/fonts`);
  const fontsJson = await fontsRes.json();
  fs.writeFileSync(
    path.join(destDir, "fonts.json"),
    JSON.stringify(fontsJson, null, 2) + "\n",
  );
  const fallbackCount = (fontsJson.fonts ?? []).filter((f) => f.fallback_raw).length;
  console.log(
    `  wrote fonts.json (${(fontsJson.fonts ?? []).length} fonts, ${fallbackCount} fallback_raw)`,
  );

  // 3. Chromium reference screenshot (best-effort if raster is disabled)
  let referenceCaptured = false;
  try {
    const pngRes = await fetchChecked(`${args.baseUrl}/api/tabs/${targetTabId}/reference.png`);
    const pngBuf = Buffer.from(await pngRes.arrayBuffer());
    fs.writeFileSync(path.join(destDir, "reference.png"), pngBuf);
    referenceCaptured = true;
    console.log(`  wrote reference.png (${(pngBuf.byteLength / 1024).toFixed(1)} KiB)`);
  } catch (err) {
    console.warn(`  skipped reference.png (${err.message})`);
  }

  // 4. Live CDP inspection (document.fonts, computed styles, viewport)
  let cdpSnapshot = null;
  if (!args.skipCdp) {
    const wsBase = args.baseUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
    const cdpWsUrl = `${wsBase}/api/tabs/${targetTabId}/cdp`;
    try {
      cdpSnapshot = await inspectViaCdp(cdpWsUrl);
      console.log(
        `  inspected via CDP (${cdpSnapshot?.documentFonts?.length ?? 0} document.fonts entries)`,
      );
    } catch (err) {
      console.warn(`  CDP inspection failed: ${err.message}`);
    }
  }

  const meta = {
    capturedAt: new Date().toISOString(),
    fixtureName,
    tabId: targetTabId,
    url: cdpSnapshot?.url ?? tabMeta.url ?? null,
    title: cdpSnapshot?.title ?? tabMeta.title ?? null,
    referenceCaptured,
    cdp: cdpSnapshot,
  };
  fs.writeFileSync(path.join(destDir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
  console.log(`  wrote meta.json`);

  console.log(`\nFixture ready! Run offline fidelity check with:`);
  console.log(
    `  cargo run -p browsish-fidelity -- --single-binary target/release/browsish --no-wpt --only ${fixtureName}`,
  );
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
