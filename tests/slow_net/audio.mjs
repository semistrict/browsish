// A tone with the cadence of speech alongside real VP9. Delay video by much more
// than an audio buffer, then deliver sound itself in bursts. Listen after decoding.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { openTab, sleep, startBrowsish, startHeadlessChrome, waitFor } from "../e2e/harness.mjs";
import { startRelay } from "./relay.mjs";

const clip = await readFile(new URL("../e2e/fixtures/resume.webm", import.meta.url));
const site = http.createServer((req, res) => {
  if (req.url === "/clip") {
    res.writeHead(200, { "Content-Type": "video/webm", "Content-Length": clip.length });
    return res.end(clip);
  }
  res.setHeader("Content-Type", "text/html");
  res.end(`<video autoplay muted loop src="/clip"></video>
    <script>
      const ac = new AudioContext();
      const tone = ac.createOscillator(), gain = ac.createGain();
      tone.connect(gain).connect(ac.destination);
      const t = ac.currentTime + 0.5;
      for (let i = 0; i < 12; i++) {
        gain.gain.setValueAtTime(0.25, t + i * 0.2);
        gain.gain.setValueAtTime(0, t + i * 0.2 + 0.12);
      }
      gain.gain.setValueAtTime(0.25, t + 2.4);
      tone.start(t);
    </script>`);
});

// Observe rendered samples, including the gaps where no source was scheduled.
function listen() {
  const Context = window.AudioContext;
  window.AudioContext = class extends Context {
    constructor(...args) {
      super(...args);
      window.runs = [];
      const url = URL.createObjectURL(new Blob([`
        registerProcessor("meter", class extends AudioWorkletProcessor {
          process(inputs) {
            const loud = inputs[0][0]?.some(x => Math.abs(x) > 0.01) ?? false;
            if (loud !== this.loud) {
              this.loud = loud;
              this.port.postMessage({ loud, ms: Math.round(1000 * currentTime) });
            }
            return true;
          }
        })`], { type: "text/javascript" }));
      this.audioWorklet.addModule(url).then(() => {
        URL.revokeObjectURL(url);
        this.meter = new AudioWorkletNode(this, "meter");
        this.meter.port.onmessage = e => runs.push(e.data);
        this.meter.connect(this.destination);
      });
      window.clock = this;
    }
    createBufferSource() {
      const node = super.createBufferSource();
      node.connect(this.meter);
      return node;
    }
  };
}

const stops = [];
let hold = 0;
let sound = false;
try {
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const server = await startBrowsish({ bin: process.argv[2], port: 4930, cdpPort: 9440,
    clientDir: "client/dist", args: ["--autoplay-policy=no-user-gesture-required"] });
  stops.push(server.stop);
  const relay = await startRelay({ listenHost: "127.0.0.1", listenPort: 4931, serverPort: 4930,
    intercept(req, res) {
      const url = new URL(req.url, server.base);
      if (url.pathname !== "/media-stream") return false;
      const audio = url.searchParams.get("lane") === "audio";
      sound ||= audio;
      const upstream = http.get(url, from => {
        res.writeHead(from.statusCode, from.headers);
        res.flushHeaders();
        let waiting = [];
        const flush = () => {
          for (const chunk of waiting) res.write(chunk);
          waiting = [];
        };
        let timer;
        from.on("data", chunk => {
          const delay = audio ? hold : 700;
          if (!delay) return res.write(chunk);
          if (!waiting.length) timer = setTimeout(flush, delay);
          waiting.push(chunk);
        });
        res.on("close", () => clearTimeout(timer));
      });
      upstream.on("error", () => res.destroy());
      res.on("close", () => upstream.destroy());
      return true;
    } });
  stops.push(relay.stop);
  const chrome = await startHeadlessChrome({ bin: "chrome", cdpPort: 9441 });
  stops.push(chrome.stop);
  const viewer = await openTab(chrome.cdp, "http://127.0.0.1:4931/?bare=1&transport=ws&record=0");
  await waitFor("viewer", () => viewer.evaluate("!!window.__browsish?.getState().connected"), 20000);
  await viewer.evaluate(`(${listen})()`);
  for (const type of ["mousePressed", "mouseReleased"]) {
    await viewer.send("Input.dispatchMouseEvent", { type, x: 400, y: 400, button: "left", clickCount: 1 });
  }
  await waitFor("meter", () => viewer.evaluate("!!window.clock?.meter"));
  await viewer.evaluate(`window.__browsish.navigate("http://127.0.0.1:${site.address().port}/")`);
  const stats = () => viewer.evaluate("window.__browsish.getState().audio");
  await waitFor("tone", () => viewer.evaluate("runs.some(r => r.loud)"), 12000)
    .catch(async e => { console.log(await stats()); throw e; });
  await sleep(3600);
  hold = 400;
  await sleep(5100);
  const { runs, end, video } = await viewer.evaluate("({runs, end:clock.currentTime*1000, video:window.__browsish.getState().externalVideoFramesDecoded})");
  const start = runs.find(r => r.loud).ms;
  const gaps = runs.filter(r => !r.loud && r.ms > start)
    .map(r => ({ at: r.ms - start, ms: Math.round((runs[runs.indexOf(r)+1]?.ms ?? end) - r.ms) }))
    .filter(g => g.ms >= 20);
  const pauses = gaps.filter(g => g.at < 2400 && g.ms >= 45 && g.ms <= 110);
  const stalls = gaps.filter(g => g.at > 4500);
  console.log(JSON.stringify({ sound, video, pauses: pauses.length, stalls: stalls.length,
    lostMs: stalls.reduce((n,g) => n+g.ms, 0), gaps: gaps.slice(0, 22), audio: await stats() }));
  assert.ok(video > 20 && sound, "sound must travel independently of playing video");
  assert.equal(pauses.length, 12, "keep all short pauses");
  assert.ok(gaps.filter(g => g.at < 3500).length === 12, "blocked video must not interrupt sound");
  assert.ok(gaps.length <= 13, "only the abrupt transition to delayed audio may interrupt sound");
  assert.equal(stalls.length, 0, "no recurring dropouts in continuous tone after adapting");
} finally {
  for (const stop of stops.reverse()) await stop();
  site.close();
  site.closeAllConnections();
}
