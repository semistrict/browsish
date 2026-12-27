#!/usr/bin/env node
// End-to-end test of the image stream (docs/PROTOCOL.md): a viewer gets a page's images on
// `/image-stream` and none on its WebSocket; and it gets them all the same when that stream
// breaks, or when what lies between never lets one through. (Chromium evicts no images yet;
// test_flight_recorder.mjs has a page that does.)
//
// Usage: node tests/e2e/test_image_stream.mjs --bin target/release/browsish-chrome/browsish \
//          [--server target/release/browsish-server] [--client-dir client/dist] [--chrome chrome]

import assert from "node:assert/strict";
import { parseArgs } from "node:util";

import { IMAGES, startPages } from "../slow_net/pages.mjs";
import { startRelay } from "../slow_net/relay.mjs";
import { api, evaluateInTab, openTab, startBrowsish, startHeadlessChrome, waitFor } from "./harness.mjs";

const { values: opts } = parseArgs({
  options: {
    bin: { type: "string" },
    server: { type: "string" },
    "client-dir": { type: "string" },
    chrome: { type: "string", default: process.env.CHROME_BIN ?? "chrome" },
    port: { type: "string", default: "4911" },
    "cdp-port": { type: "string", default: "9381" },
  },
});
assert.ok(opts.bin, "pass --bin");

const port = Number(opts.port);
const cdpPort = Number(opts["cdp-port"]);
const stops = [];
try {
  const pages = await startPages();
  stops.push(pages.stop);
  const browsish = await startBrowsish({
    bin: opts.bin,
    server: opts.server,
    clientDir: opts["client-dir"],
    port,
    cdpPort,
    startUrl: pages.url("gallery", { run: 0 }),
  });
  stops.push(browsish.stop);
  const chrome = await startHeadlessChrome({ bin: opts.chrome, cdpPort: cdpPort + 1 });
  stops.push(chrome.stop);

  /** What the proxy in front of Browsish does with the viewer's requests for an image stream. */
  const proxies = {
    "lets it through": () => false,
    "breaks it once": (n, _req, res) => {
      if (n > 1) return false;
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.write(Buffer.alloc(4)); // It flows, and then it does not.
      setTimeout(() => res.destroy(), 200);
      return true;
    },
    "refuses it": (_n, _req, res) => {
      res.writeHead(502).end();
      return true;
    },
  };
  // How many streams a viewer asks for, and on which connection its images come.
  const expected = {
    "lets it through": { streams: 1, inline: false },
    "breaks it once": { streams: 2, inline: false },
    "refuses it": { streams: 1, inline: true },
  };

  const imagesCachedBy = (tab) => tab.evaluate("window.__browsish?.getState?.()?.imagesCached ?? null");

  /** For a failure: whether the page lacks the images, or Browsish, or only that viewer. */
  const whereImagesStopped = async (viewer) => {
    const { tabs } = await api(browsish.base, "/api/tabs");
    const loaded = await evaluateInTab(
      browsish.base,
      tabs[0].tab_id,
      "[...document.images].filter((i) => i.complete && i.naturalWidth > 0).length",
    );
    await viewer.send("Page.close"); // Two would be asked which of them goes on.
    const another = await openTab(chrome.cdp, `${browsish.base}/?hud=0&bare=1&transport=ws`);
    let cached = 0;
    await waitFor("another viewer's images", async () => (cached = await imagesCachedBy(another)) >= IMAGES, 20_000).catch(() => {});
    return `the page has loaded ${loaded}, and another viewer gets ${cached}`;
  };

  let relayPort = port + 1;
  for (const [what, intercept] of Object.entries(proxies)) {
    let streams = 0;
    const relay = await startRelay({
      listenHost: "127.0.0.1",
      listenPort: relayPort++,
      serverPort: port,
      intercept: (req, res) => req.url.startsWith("/image-stream") && intercept(++streams, req, res),
    });
    stops.push(relay.stop);
    const viewer = await openTab(chrome.cdp, `http://127.0.0.1:${relayPort - 1}/?hud=0&transport=ws`);
    await waitFor(`every image when the proxy ${what}`, async () => {
      const cached = await imagesCachedBy(viewer);
      if (cached < IMAGES) throw new Error(`${cached} of ${IMAGES} images, ${streams} stream(s)`);
      return true;
    }, 30_000).catch(async (err) => {
      throw new Error(`${err.message}; ${await whereImagesStopped(viewer)}`);
    });
    const inline = (relay.takeCounters().byType[0x03]?.messages ?? 0) > 0;
    assert.deepEqual({ streams, inline }, expected[what], `when the proxy ${what}`);

    await viewer.send("Page.close");
    console.log(`[PASS] the proxy ${what}: ${streams} stream(s), images ${inline ? "on the WebSocket" : "on the stream"}`);
  }
  console.log("image stream e2e: OK");
} finally {
  for (const stop of stops.reverse()) await stop();
}
