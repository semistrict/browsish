// A fast origin, an embedded player and two viewers, one behind a real 2 Mbps link.
// Run as root on Linux: node tests/slow_net/media.mjs target/release/browsish-chrome/chrome
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { openTab, sleep, startBrowsish, startHeadlessChrome, waitFor } from "../e2e/harness.mjs";
import { startRelay } from "./relay.mjs";
import { startShaper } from "./shaper.mjs";

const rates = [];
const segment = Buffer.alloc(256 * 1024);
const origin = http.createServer((req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.url === "/segment") return res.end(segment);
  if (req.url.startsWith("/rate/")) {
    const [, , rate, connection] = req.url.split("/");
    rates.push({ kbps: Number(rate), downlink: Number(connection) });
    return res.end();
  }
  res.setHeader("Content-Type", "text/html");
  // localhost in a 127.0.0.1 page gives the player its own renderer, like an embedded video.
  if (req.url === "/") return res.end(`<iframe src="http://localhost:${origin.address().port}/player"></iframe>`);
  res.end(`<script>
    async function choose() {
      const start = performance.now();
      const bytes = (await (await fetch('/segment')).arrayBuffer()).byteLength;
      const kbps = Math.round(bytes * 8 / (performance.now() - start));
      await fetch('/rate/' + kbps + '/' + navigator.connection.downlink);
      setTimeout(choose, 200);
    }
    choose();
  </script>`);
});

const stops = [];
try {
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  const shaper = await startShaper(21, 9421);
  stops.push(shaper.stop);
  const server = await startBrowsish({ bin: process.argv[2], port: 4910, cdpPort: 9410, clientDir: "client/dist" });
  stops.push(server.stop);
  const relay = await startRelay({ listenHost: shaper.hostIp, listenPort: 4911, serverPort: 4910 });
  stops.push(relay.stop);
  const url = `http://${shaper.hostIp}:4911`;
  const slow = await startHeadlessChrome({
    bin: "chrome", cdpPort: 9421, launcher: shaper.launcher,
    args: [`--unsafely-treat-insecure-origin-as-secure=${url}`],
  });
  stops.push(slow.stop);
  // Load static assets before imposing the limit. Hold the viewer's connection until then.
  relay.hold("toViewer");
  const viewer = await openTab(slow.cdp, url + "/?bare=1&transport=ws&record=0");
  await waitFor("viewer assets", () => viewer.evaluate("!!window.__browsish"), 30000);
  await shaper.set({ rtt_ms: 50, down_kbps: 2000, up_kbps: 1000, loss: 0, queue_ms: 300, seed: 11 });
  relay.release("toViewer");
  await waitFor("viewer connection", () => viewer.evaluate("window.__browsish.getState().connected"));
  await waitFor("slow link measurement", () => viewer.evaluate("window.__browsish.getState().downlinkKbps > 0"));
  await viewer.evaluate(`window.__browsish.navigate('http://127.0.0.1:${origin.address().port}/')`);
  const sample = async (label) => {
    rates.length = 0;
    await waitFor(label, () => rates.length >= 3, 15000);
    const { kbps, downlink } = rates.slice(-3).sort((a, b) => a.kbps - b.kbps)[1];
    console.log(label, kbps, "kbps, navigator reports", downlink, "Mbps");
    return { kbps, downlink };
  };
  const alone = await sample("slow viewer");
  const fast = await startHeadlessChrome({ bin: "chrome", cdpPort: 9422 });
  stops.push(fast.stop);
  const second = await openTab(fast.cdp, server.base + "/?bare=1&transport=ws&record=0");
  await waitFor("second viewer", () => second.evaluate("!!window.__browsish?.getState().connected"));
  await waitFor("fast link measurement", () => second.evaluate("window.__browsish.getState().downlinkKbps > 5000"));
  const both = await sample("both viewers");
  await slow.stop();
  await sleep(500);
  const after = await sample("fast viewer");
  assert.ok(alone.kbps >= 800 && alone.kbps <= 2400, "player must see the slow link");
  assert.ok(both.kbps >= 800 && both.kbps <= 2400, "a fast viewer must not override the slow link");
  assert.ok(both.downlink >= 0.8 && both.downlink <= 2.4, "navigator must reflect the slow link");
  assert.ok(after.kbps > 5000, "disconnect must release the slow limit");
} finally {
  for (const stop of stops.reverse()) await stop();
  origin.close();
  origin.closeAllConnections();
}
