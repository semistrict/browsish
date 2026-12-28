// A paused video must still show its final frame to a returning viewer.
// Fixture: ffmpeg -f lavfi -i "color=red:s=160x120:r=30:d=7,fade=in:st=4:d=0.5" \
//   -c:v libvpx-vp9 -g 300 -b:v 120k -auto-alt-ref 0 resume.webm
import assert from "node:assert/strict";
import http from "node:http";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { startBrowsish, startHeadlessChrome, openTab, waitFor, sleep } from "./harness.mjs";

const video = await readFile(new URL("fixtures/resume.webm", import.meta.url));
let paused = false;
const site = http.createServer((req, res) => {
  if (req.url === "/paused") paused = true;
  if (req.url === "/clip") {
    res.writeHead(200, { "Content-Type": "video/webm", "Content-Length": video.length });
    return res.end(video);
  }
  res.setHeader("Content-Type", "text/html");
  res.end(`<body style="margin:0;background:white"><video src="/clip" width="320" height="240" autoplay muted playsinline></video>
    <script>
      const v = document.querySelector("video");
      v.ontimeupdate = () => {
        if (!v.paused && v.currentTime >= 5.5) { v.pause(); fetch("/paused"); }
      };
    </script></body>`);
});
const stops = [];
try {
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const server = await startBrowsish({ bin: process.argv[2], port: 4920, cdpPort: 9430,
    clientDir: process.argv[3] });
  stops.push(server.stop);
  const chrome = await startHeadlessChrome({ bin: "chrome", cdpPort: 9431 });
  stops.push(chrome.stop);
  const viewer = await openTab(chrome.cdp, server.base + "/?bare=1&transport=ws&record=0");
  const connected = () => viewer.evaluate("!!window.__browsish?.getState().connected");
  const check = async (stage) => {
    await waitFor("connected", connected, 20000);
    await sleep(1200);
    const { r, g, b, received, decoded } = await viewer.evaluate(`(async () => {
      const state = window.__browsish.getState();
      const png = await window.__browsish.capturePngBase64();
      const bitmap = await createImageBitmap(await (await fetch("data:image/png;base64," + png)).blob());
      const ctx = new OffscreenCanvas(1, 1).getContext("2d");
      ctx.drawImage(bitmap, -100, -100);
      const [r,g,b] = ctx.getImageData(0, 0, 1, 1).data;
      return {r, g, b, received:state.externalVideoFramesReceived, decoded:state.externalVideoFramesDecoded};
    })()`);
    console.log(stage, { r, g, b, received, decoded });
    assert.ok(r > 180 && g < 60 && b < 60, stage + " should show the paused red frame");
  };
  await waitFor("first viewer", connected, 20000);
  await viewer.evaluate(`window.__browsish.navigate("http://127.0.0.1:${site.address().port}/")`);
  await waitFor("pause", () => paused, 20000);
  await check("before");
  const other = await openTab(chrome.cdp, "about:blank");
  await other.send("Page.bringToFront");
  await waitFor("background", () => viewer.evaluate("document.hidden"));
  await viewer.send("Page.bringToFront");
  await waitFor("foreground", () => viewer.evaluate("!document.hidden"));
  await check("after tab switch");
  // Also exercise a fresh decoder, as on a return after the background timeout.
  await viewer.send("Page.reload");
  await sleep(500);
  await check("after reconnect");
} finally {
  for (const stop of stops.reverse()) await stop();
  site.close();
  site.closeAllConnections();
}
