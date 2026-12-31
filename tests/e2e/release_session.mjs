import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { api, decodePng, evaluateInTab, startBrowsish, startViewerBrowser, viewerState, waitFor, waitForValue } from "./harness.mjs";

// Bound even a hung viewer or browser shutdown. Docker tears down its process namespace.
setTimeout(() => process.exit(124), 120_000).unref();

const site = http.createServer((req, res) => {
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><style>body{background:#20bc58}</style><input autofocus>`);
});
site.listen(0, "127.0.0.1");
await once(site, "listening");
const origin = `http://127.0.0.1:${site.address().port}`;
const bin = "/opt/browsish/chrome";
let inner, viewers, page;
const report = { stage: "launch" };
try {
  inner = await startBrowsish({ bin, port: 4875, cdpPort: 9345, clientDir: "/opt/browsish/client-dist" });
  viewers = await startViewerBrowser({ bin, port: 4876, cdpPort: 9346 });
  report.stage = "first-frame";
  const start = Date.now();
  const viewerUrl = inner.base + "/?worker=1&hud=0";
  page = await viewers.open(viewerUrl + "&url=" + encodeURIComponent(origin + "/start"));
  const canvas = () => page.locator("#viewport-wrap canvas").first();
  // Check a fixture pixel on the viewer itself, independent of server frame counters.
  await waitFor("green fixture", async () => {
    const { width, height, channels, pixels } = decodePng(await canvas().screenshot({ timeout: 2000 }));
    const i = (Math.floor(height / 2) * width + Math.floor(width / 2)) * channels;
    return pixels[i] < 70 && pixels[i + 1] > 150 && pixels[i + 2] < 125;
  }, 30000);
  report.firstFrameMs = Date.now() - start;

  const tabs = async () => (await api(inner.base, "/api/tabs")).tabs;
  async function navigate(path) {
    await page.keyboard.press("Control+l");
    await page.locator("#url-input").fill(origin + path);
    await page.keyboard.press("Enter");
    return waitFor(path, async () => {
      const tab = (await tabs()).find(t => t.url === origin + path);
      return tab && (await viewerState(page)).activeTabId === tab.tab_id && tab.tab_id;
    });
  }
  report.stage = "navigate";
  const first = await navigate("/first");
  const value = () => evaluateInTab(inner.base, first, "document.querySelector('input').value");
  async function type(key, expected) {
    await canvas().focus();
    const start = Date.now();
    await page.keyboard.press(key);
    await waitForValue("remote text", value, expected);
    return Date.now() - start;
  }
  report.stage = "type";
  report.inputMs = await type("a", "a");
  report.stage = "second-tab";
  await page.locator("#btn-new-tab").click();
  await waitFor("new tab", async () => (await viewerState(page)).activeTabId !== first);
  const second = await navigate("/second");
  assert.notEqual(first, second);
  report.stage = "reconnect";
  await page.goto("about:blank");
  await page.goto(viewerUrl);
  await waitFor("reconnected", async () => (await viewerState(page)).connected);
  for (const [id, path] of [[first, "/first"], [second, "/second"]]) {
    assert.ok((await tabs()).some(t => t.tab_id === id && t.url === origin + path));
  }
  await page.locator(`.tab-item[data-tab-id="${first}"]`).click();
  await waitForValue("original tab", async () => (await viewerState(page)).activeTabId, first);
  assert.equal(await value(), "a");
  report.stage = "resumed-input";
  report.resumedInputMs = await type("b", "ab");
  report.stage = "passed";
} finally {
  console.log("SESSION_RESULT " + JSON.stringify(report));
  site.close();
  await viewers?.stop();
  await inner?.stop();
}
