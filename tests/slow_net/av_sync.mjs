// Synchronized flash+beep H.264/AAC clip behind a real 800 kbps shaped link.
// Verifies: (1) A/V lip-sync stays tight across slow links, thumbnail bursts,
// and stalls; (2) 24 competing thumbnails do not starve audio or video; and
// (3) an 800 ms stall on a 350 ms RTT link preserves queued speech without discards.
// Run as root on Linux: sudo -n env "PATH=$PATH" node tests/slow_net/av_sync.mjs target/release/browsish-chrome/chrome
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { openTab, sleep, startBrowsish, startHeadlessChrome, waitFor } from "../e2e/harness.mjs";
import { startRelay } from "./relay.mjs";
import { startShaper } from "./shaper.mjs";

const bin = process.argv[2];
assert.ok(bin, "pass path to browsish-chrome/chrome");

function resolveFfmpeg() {
  for (const candidate of [process.env.FFMPEG_BIN, "ffmpeg", "/tmp/ffmpeg"].filter(Boolean)) {
    try {
      execFileSync(candidate, ["-version"], { stdio: "ignore" });
      return candidate;
    } catch {}
  }
  const cid = execFileSync("docker", ["create", "mwader/static-ffmpeg:9.1"], { encoding: "utf8" }).trim();
  try {
    execFileSync("docker", ["cp", `${cid}:/ffmpeg`, "/tmp/ffmpeg"], { stdio: "inherit" });
    execFileSync("chmod", ["+x", "/tmp/ffmpeg"], { stdio: "inherit" });
  } finally {
    execFileSync("docker", ["rm", cid], { stdio: "ignore" });
  }
  return "/tmp/ffmpeg";
}

const ffmpeg = resolveFfmpeg();
const tmpDir = await mkdtemp(path.join(os.tmpdir(), "browsish-avsync-"));
const clipPath = path.join(tmpDir, "av_sync.mp4");
const thumbPath = path.join(tmpDir, "thumb.jpg");

execFileSync(
  ffmpeg,
  [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i",
    "color=c=0x101010:s=640x360:r=30:d=14,geq=lum='if(lt(mod(T,1),0.15)*lt(X,160)*lt(Y,160),250,mod(N*17+X*3+Y*5,220))':cb=128:cr=128",
    "-f", "lavfi", "-i",
    "aevalsrc='0.12*sin(2*PI*220*t) + if(lt(mod(t,1),0.15), 0.65*sin(2*PI*1000*t), 0)':s=48000:c=stereo:d=14",
    "-c:v", "libx264", "-preset", "ultrafast", "-b:v", "420k", "-maxrate", "520k", "-bufsize", "520k",
    "-g", "60", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart",
    clipPath,
  ],
  { stdio: "inherit" },
);
execFileSync(
  ffmpeg,
  [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "nullsrc=s=480x270,geq=random(1)*255:128:128",
    "-frames:v", "1", "-q:v", "3",
    thumbPath,
  ],
  { stdio: "inherit" },
);

const clip = await readFile(clipPath);
const thumb = await readFile(thumbPath);

const site = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  if (u.pathname === "/clip.mp4") {
    const range = req.headers.range;
    if (range) {
      const m = range.match(/bytes=(\d+)-(\d*)/);
      const start = Number(m[1]);
      const end = m[2] ? Number(m[2]) : clip.length - 1;
      res.writeHead(206, {
        "Content-Type": "video/mp4",
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${clip.length}`,
        "Content-Length": end - start + 1,
      });
      return res.end(clip.subarray(start, end + 1));
    }
    res.writeHead(200, {
      "Content-Type": "video/mp4",
      "Content-Length": clip.length,
      "Accept-Ranges": "bytes",
    });
    return res.end(clip);
  }
  if (u.pathname.startsWith("/thumb/")) {
    const id = Number(u.pathname.split("/").pop() || 0);
    const out = Buffer.concat([thumb, Buffer.from([id & 0xff, (id >> 8) & 0xff])]);
    res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": out.length, "Cache-Control": "no-store" });
    return res.end(out);
  }
  const withThumbs = u.searchParams.get("thumbs") === "1";
  const thumbsHtml = withThumbs
    ? `<div style="display:flex;flex-wrap:wrap;gap:4px">${Array.from({ length: 24 }, (_, i) => `<img src="/thumb/${i}" width="120" height="68">`).join("")}</div>`
    : "";
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end(`<!doctype html><body style="margin:0;background:#000">
    <video id="v" autoplay playsinline src="/clip.mp4" style="width:640px;height:360px;display:block"></video>
    ${thumbsHtml}
  </body>`);
});

function installProbe() {
  window.__probe = { audioGaps: [], beeps: [], flashes: [], audioArrivals: [] };
  const Context = window.AudioContext;
  window.AudioContext = class extends Context {
    constructor(...args) {
      super(...args);
      const url = URL.createObjectURL(new Blob([`
        registerProcessor("avmeter", class extends AudioWorkletProcessor {
          constructor() { super(); this.hasSound = false; this.inBeep = false; }
          process(inputs) {
            const ch = inputs[0][0];
            let peak = 0;
            if (ch) {
              for (let i = 0; i < ch.length; i++) {
                const a = Math.abs(ch[i]);
                if (a > peak) peak = a;
              }
            }
            const sound = peak > 0.02;
            const beep = peak > 0.35;
            if (sound !== this.hasSound) {
              this.hasSound = sound;
              this.port.postMessage({ type: sound ? "sound" : "silence", audioMs: currentTime * 1000 });
            }
            if (beep && !this.inBeep) {
              this.inBeep = true;
              this.port.postMessage({ type: "beep", audioMs: currentTime * 1000 });
            } else if (!beep && peak < 0.25 && this.inBeep) {
              this.inBeep = false;
            }
            return true;
          }
        })
      `], { type: "text/javascript" }));
      this.audioWorklet.addModule(url).then(() => {
        URL.revokeObjectURL(url);
        this.meter = new AudioWorkletNode(this, "avmeter");
        let silenceAt = null;
        let started = false;
        this.meter.port.onmessage = (e) => {
          const wallMs = performance.now();
          const d = e.data;
          if (d.type === "sound") {
            if (started && silenceAt !== null) {
              const gapMs = Math.round(wallMs - silenceAt);
              if (gapMs >= 20) window.__probe.audioGaps.push({ atMs: Math.round(silenceAt), gapMs });
            }
            started = true;
            silenceAt = null;
          } else if (d.type === "silence") {
            if (started) silenceAt = wallMs;
          } else if (d.type === "beep") {
            window.__probe.beeps.push({ wallMs: Math.round(wallMs), audioMs: Math.round(d.audioMs) });
          }
        };
        this.meter.connect(this.destination);
      });
      window.__audioCtx = this;
    }
    createBufferSource() {
      const node = super.createBufferSource();
      const origStart = node.start.bind(node);
      node.start = (when, ...rest) => {
        const wallMs = performance.now();
        const leadMs = Math.round(((when ?? this.currentTime) - this.currentTime) * 1000);
        window.__probe.audioArrivals.push({ wallMs: Math.round(wallMs), leadMs });
        return origStart(when, ...rest);
      };
      if (this.meter) node.connect(this.meter);
      return node;
    }
  };

  const sampler = document.createElement("canvas");
  sampler.width = 1;
  sampler.height = 1;
  const sctx = sampler.getContext("2d", { willReadFrequently: true });
  let inFlash = false;
  let lastFlashMs = -1000;
  function tick() {
    const c = document.getElementById("surface");
    if (c && c.width > 0 && c.height > 0) {
      try {
        sctx.drawImage(c, 50, 50, 4, 4, 0, 0, 1, 1);
        const px = sctx.getImageData(0, 0, 1, 1).data;
        const bright = px[0] > 235 && px[1] > 235 && px[2] > 235;
        const now = performance.now();
        if (bright && !inFlash && now - lastFlashMs > 400) {
          inFlash = true;
          lastFlashMs = now;
          window.__probe.flashes.push({ wallMs: Math.round(now) });
        } else if (!bright && px[0] < 210) {
          inFlash = false;
        }
      } catch {}
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}

async function runCase(index, name, profile, { thumbs = false, stallAtMs = null, stallDurMs = 0 } = {}) {
  const stops = [];
  let holdAudio = false;
  try {
    const shaper = await startShaper(30 + index, 9490 + index);
    stops.push(shaper.stop);
    const port = 4990 + index * 4;
    const server = await startBrowsish({
      bin,
      port,
      cdpPort: port + 1,
      clientDir: "client/dist",
      args: ["--autoplay-policy=no-user-gesture-required"],
    });
    stops.push(server.stop);
    const relay = await startRelay({
      listenHost: shaper.hostIp,
      listenPort: port + 2,
      serverPort: port,
      intercept(req, res) {
        if (!stallAtMs) return false;
        const u = new URL(req.url, server.base);
        if (u.pathname !== "/media-stream" || u.searchParams.get("lane") !== "audio") return false;
        const upstream = http.get(u, (from) => {
          res.writeHead(from.statusCode, from.headers);
          res.flushHeaders();
          let buf = [];
          const flush = () => { for (const c of buf) res.write(c); buf = []; };
          from.on("data", (chunk) => {
            if (holdAudio) { buf.push(chunk); }
            else { if (buf.length) flush(); res.write(chunk); }
          });
          const iv = setInterval(() => { if (!holdAudio && buf.length) flush(); }, 20);
          res.on("close", () => clearInterval(iv));
        });
        upstream.on("error", () => res.destroy());
        res.on("close", () => upstream.destroy());
        return true;
      },
    });
    stops.push(relay.stop);
    const url = `http://${shaper.hostIp}:${port + 2}`;
    const chrome = await startHeadlessChrome({
      bin: "chrome",
      cdpPort: 9490 + index,
      launcher: shaper.launcher,
      args: [`--unsafely-treat-insecure-origin-as-secure=${url}`],
    });
    stops.push(chrome.stop);

    relay.hold("toViewer");
    const viewer = await openTab(chrome.cdp, url + "/?bare=1&transport=ws&record=0&worker=0");
    await waitFor("viewer assets", () => viewer.evaluate("!!window.__browsish"), 30000);
    await viewer.evaluate(`(${installProbe})()`);
    await shaper.set({ ...profile, queue_ms: 300, seed: 42 });
    relay.release("toViewer");
    await waitFor("connected", () => viewer.evaluate("window.__browsish.getState().connected"), 20000);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await viewer.send("Input.dispatchMouseEvent", { type, x: 200, y: 200, button: "left", clickCount: 1 });
    }
    await waitFor("meter", () => viewer.evaluate("!!window.__audioCtx?.meter"), 10000);
    await waitFor("downlink measured", () => viewer.evaluate("window.__browsish.getState().downlinkKbps > 0"), 15000);

    await viewer.evaluate(`window.__browsish.navigate("http://127.0.0.1:${site.address().port}/?thumbs=${thumbs ? 1 : 0}")`);
    if (stallAtMs) {
      await sleep(stallAtMs);
      holdAudio = true;
      await sleep(stallDurMs);
      holdAudio = false;
      await sleep(11000 - stallAtMs - stallDurMs);
    } else {
      await sleep(11000);
    }

    const res = await viewer.evaluate("({ probe: window.__probe, state: window.__browsish.getState() })");
    const { beeps, flashes, audioGaps, audioArrivals } = res.probe;
    const offsets = [];
    for (const f of flashes) {
      let best = null;
      for (const b of beeps) {
        const diff = f.wallMs - b.wallMs;
        if (Math.abs(diff) < 850 && (best === null || Math.abs(diff) < Math.abs(best))) best = diff;
      }
      if (best !== null) offsets.push(best);
    }
    const sortedAbs = offsets.map((x) => Math.abs(x)).sort((a, b) => a - b);
    const medianAbsOffset = sortedAbs.length ? sortedAbs[Math.floor(sortedAbs.length / 2)] : null;
    const leads = audioArrivals.map((a) => a.leadMs);
    const summary = {
      name,
      downlinkKbps: res.state.downlinkKbps,
      videoDecoded: res.state.externalVideoFramesDecoded,
      audio: res.state.audio,
      beeps: beeps.length,
      flashes: flashes.length,
      avOffsetsMs: offsets,
      medianAbsOffsetMs: medianAbsOffset,
      audioGaps,
      audioLeadRangeMs: leads.length ? [Math.min(...leads), Math.max(...leads)] : [],
      shaper: await shaper.counters(),
    };
    console.log(JSON.stringify(summary, null, 2));
    return summary;
  } finally {
    for (const stop of stops.reverse()) await stop();
  }
}

site.listen(0, "127.0.0.1");
await once(site, "listening");
try {
  const c1 = await runCase(1, "800kbps + 80ms RTT (video+audio)", { rtt_ms: 80, down_kbps: 800, up_kbps: 400, loss: 0.005 });
  const c2 = await runCase(2, "800kbps + 80ms RTT + 24 thumbnails", { rtt_ms: 80, down_kbps: 800, up_kbps: 400, loss: 0.005 }, { thumbs: true });
  const c3 = await runCase(3, "800kbps + 350ms RTT + 800ms stall", { rtt_ms: 350, down_kbps: 800, up_kbps: 400, loss: 0.005 }, { stallAtMs: 4000, stallDurMs: 800 });

  assert.equal(c1.audio.discardedChunks, 0, "case 1: zero discarded audio");
  assert.ok(c1.medianAbsOffsetMs !== null && c1.medianAbsOffsetMs <= 120, `case 1: median |A/V offset| <= 120 ms (got ${c1.medianAbsOffsetMs})`);
  assert.equal(c2.audio.discardedChunks, 0, "case 2: zero discarded audio with thumbnails");
  assert.ok(c2.videoDecoded >= 220, `case 2: thumbnails must not starve video (got ${c2.videoDecoded})`);
  assert.ok(c2.medianAbsOffsetMs !== null && c2.medianAbsOffsetMs <= 150, `case 2: median |A/V offset| <= 150 ms with thumbnails (got ${c2.medianAbsOffsetMs})`);
  assert.equal(c3.audio.discardedChunks, 0, "case 3: 800ms stall on 350ms RTT must not discard speech");
} finally {
  site.close();
  site.closeAllConnections();
  await rm(tmpDir, { recursive: true, force: true });
}
