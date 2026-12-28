// Reusable viewer telemetry probes and site interaction flows for
// `scripts/site-capture.mjs` (both live capture and offline replay).

import fsp from "node:fs/promises";
import path from "node:path";
import { sleep, waitFor } from "../e2e/harness.mjs";

/**
 * Injected into the Browsish viewer tab before navigating so every site replay
 * measures exact user-visible visual completeness, audio gaps, video smoothness,
 * and click-to-paint latency from the real rendered pixels and AudioWorklet output.
 */
export function viewerTelemetryScript() {
  window.__siteProbe = {
    startedAt: performance.now(),
    marks: [],
    audioGaps: [],
    audioLeadSamples: [],
    videoFrameTimes: [],
    canvasHashes: [],
  };

  // 1. AudioWorklet gap & lead-time probe
  const Context = window.AudioContext;
  if (typeof Context === "function") {
    window.AudioContext = class extends Context {
      constructor(...args) {
        super(...args);
        const url = URL.createObjectURL(
          new Blob(
            [
              `registerProcessor("sitemeter", class extends AudioWorkletProcessor {
                constructor() { super(); this.loud = false; }
                process(inputs) {
                  const ch = inputs[0][0];
                  let peak = 0;
                  if (ch) {
                    for (let i = 0; i < ch.length; i++) {
                      const a = Math.abs(ch[i]);
                      if (a > peak) peak = a;
                    }
                  }
                  const loud = peak > 0.004;
                  if (loud !== this.loud) {
                    this.loud = loud;
                    this.port.postMessage({ loud, audioMs: currentTime * 1000 });
                  }
                  return true;
                }
              })`,
            ],
            { type: "text/javascript" },
          ),
        );
        this.audioWorklet.addModule(url).then(() => {
          URL.revokeObjectURL(url);
          this.meter = new AudioWorkletNode(this, "sitemeter");
          let started = false;
          let silentAt = null;
          this.meter.port.onmessage = (e) => {
            const wallMs = performance.now();
            if (e.data.loud) {
              if (!started) {
                started = true;
                window.__siteProbe.marks.push({ kind: "firstAudio", atMs: Math.round(wallMs) });
              } else if (silentAt !== null) {
                const gapMs = Math.round(wallMs - silentAt);
                if (gapMs >= 40) {
                  window.__siteProbe.audioGaps.push({ atMs: Math.round(silentAt), gapMs });
                }
              }
              silentAt = null;
            } else if (started) {
              silentAt = wallMs;
            }
          };
          this.meter.connect(this.destination);
        });
        window.__siteAudioCtx = this;
      }
      createBufferSource() {
        const node = super.createBufferSource();
        const origStart = node.start.bind(node);
        node.start = (when, ...rest) => {
          const leadMs = Math.round(((when ?? this.currentTime) - this.currentTime) * 1000);
          if (window.__siteProbe.audioLeadSamples.length < 4000) {
            window.__siteProbe.audioLeadSamples.push(leadMs);
          }
          return origStart(when, ...rest);
        };
        if (this.meter) node.connect(this.meter);
        return node;
      }
    };
  }

  // 2. Perceptual visual progress & video cadence tracker on #surface
  const sampleCanvas = document.createElement("canvas");
  sampleCanvas.width = 32;
  sampleCanvas.height = 18;
  const sctx = sampleCanvas.getContext("2d", { willReadFrequently: true });
  let lastDecoded = 0;
  let lastGrid = null;
  let lastSampleAt = 0;
  function tick() {
    const now = performance.now();
    const st = window.__browsish?.getState?.();
    if (st) {
      const dec = st.externalVideoFramesDecoded ?? 0;
      if (dec > lastDecoded) {
        if (lastDecoded === 0) {
          window.__siteProbe.marks.push({ kind: "firstVideoFrame", atMs: Math.round(now) });
        }
        lastDecoded = dec;
        if (window.__siteProbe.videoFrameTimes.length < 4000) {
          window.__siteProbe.videoFrameTimes.push(Math.round(now));
        }
      }
    }
    const c = document.getElementById("surface");
    if (c && c.width > 0 && c.height > 0 && now - lastSampleAt >= 200) {
      lastSampleAt = now;
      try {
        sctx.drawImage(c, 0, 0, c.width, c.height, 0, 0, 32, 18);
        const data = sctx.getImageData(0, 0, 32, 18).data;
        let nonUniform = 0;
        let diffFromPrev = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (Math.abs(data[i] - data[0]) + Math.abs(data[i + 1] - data[1]) + Math.abs(data[i + 2] - data[2]) > 24) {
            nonUniform += 1;
          }
          if (lastGrid) {
            if (
              Math.abs(data[i] - lastGrid[i]) +
                Math.abs(data[i + 1] - lastGrid[i + 1]) +
                Math.abs(data[i + 2] - lastGrid[i + 2]) >
              18
            ) {
              diffFromPrev += 1;
            }
          }
        }
        lastGrid = new Uint8ClampedArray(data);
        if (window.__siteProbe.canvasHashes.length < 400) {
          window.__siteProbe.canvasHashes.push({
            atMs: Math.round(now),
            nonUniformCells: nonUniform,
            changedCells: diffFromPrev,
            imagesCached: st?.imagesCached ?? 0,
            frameSeq: Number(st?.frameSeq ?? 0),
          });
        }
      } catch {}
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}

/** Summarizes raw viewer telemetry into compact, comparable metrics. */
export function summarizeTelemetry(probe, state, { navigatedAtMs, laneBytes, proxyStats, shaperCounters }) {
  const rel = (t) => (t === null || t === undefined ? null : Math.max(0, Math.round(t - navigatedAtMs)));
  const samples = (probe.canvasHashes ?? []).filter((s) => s.atMs >= navigatedAtMs);
  const firstPaint = samples.find((s) => s.nonUniformCells >= 20);
  const peakImages = samples.reduce((m, s) => Math.max(m, s.imagesCached), 0);
  const images90 = peakImages > 0 ? samples.find((s) => s.imagesCached >= Math.ceil(peakImages * 0.9)) : null;

  const vTimes = (probe.videoFrameTimes ?? []).filter((t) => t >= navigatedAtMs);
  const videoFreezes = [];
  for (let i = 1; i < vTimes.length; i++) {
    const dt = vTimes[i] - vTimes[i - 1];
    if (dt >= 250) videoFreezes.push({ atMs: rel(vTimes[i - 1]), freezeMs: dt });
  }

  const leads = [...(probe.audioLeadSamples ?? [])].sort((a, b) => a - b);
  const q = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p))] : null);

  const firstAudio = probe.marks?.find((m) => m.kind === "firstAudio");
  const firstVideo = probe.marks?.find((m) => m.kind === "firstVideoFrame");
  const audioGaps = (probe.audioGaps ?? []).filter((g) => g.atMs >= navigatedAtMs);

  return {
    downlinkKbps: state?.downlinkKbps ?? 0,
    firstPaintMs: rel(firstPaint?.atMs),
    imagesCached: state?.imagesCached ?? 0,
    images90PctMs: rel(images90?.atMs),
    firstVideoFrameMs: rel(firstVideo?.atMs),
    firstAudioMs: rel(firstAudio?.atMs),
    videoFramesDecoded: state?.externalVideoFramesDecoded ?? 0,
    videoFreezeCount: videoFreezes.length,
    maxVideoFreezeMs: videoFreezes.reduce((m, f) => Math.max(m, f.freezeMs), 0),
    audio: state?.audio ?? null,
    audioGapCount: audioGaps.length,
    audioGapTotalMs: audioGaps.reduce((s, g) => s + g.gapMs, 0),
    maxAudioGapMs: audioGaps.reduce((m, g) => Math.max(m, g.gapMs), 0),
    audioLeadMs: { min: q(leads, 0), p50: q(leads, 0.5), max: q(leads, 1) },
    laneBytes,
    proxy: {
      requests: proxyStats.requests,
      hits: proxyStats.hits,
      byTier: proxyStats.byTier,
      missCount: proxyStats.misses.length,
      sampleMisses: proxyStats.misses.slice(0, 10),
    },
    shaper: shaperCounters ?? null,
  };
}

/** Captures a viewer PNG filmstrip frame if `--screenshots` is enabled. */
export async function maybeSnap(viewer, screenshotsDir, label) {
  if (!screenshotsDir) return;
  await fsp.mkdir(screenshotsDir, { recursive: true });
  const b64 = await viewer.evaluate("window.__browsish?.capturePngBase64?.()");
  if (typeof b64 === "string" && b64.length > 0) {
    await fsp.writeFile(path.join(screenshotsDir, `${label}.png`), Buffer.from(b64, "base64"));
  }
}

/** Built-in scenario flows runnable in both record and replay modes. */
export const FLOWS = {
  /** Navigate to startUrl, watch loading progression, and let page settle. */
  async "page-load"({ viewer, startUrl, screenshotsDir, settleMs = 10_000 }) {
    await viewer.evaluate(`window.__browsish.navigate(${JSON.stringify(startUrl)})`);
    for (const ms of [1000, 2000, 4000, 7000]) {
      if (ms <= settleMs) {
        await sleep(ms === 1000 ? 1000 : ms - (ms === 2000 ? 1000 : ms === 4000 ? 2000 : 4000));
        await maybeSnap(viewer, screenshotsDir, `load-${ms}ms`);
      }
    }
    const remaining = Math.max(0, settleMs - 7000);
    if (remaining > 0) await sleep(remaining);
    await maybeSnap(viewer, screenshotsDir, "settled");
  },

  /**
   * Real YouTube flow: load homepage (or startUrl), wait for feed + thumbnails,
   * click the first playable video card (or stay on watch page), play for 14s,
   * and capture visual filmstrip frames along the way.
   */
  async youtube({ viewer, serverCdp, startUrl, screenshotsDir, recordAction, replayActions }) {
    const target = startUrl || "https://www.youtube.com/";
    await viewer.evaluate(`window.__browsish.navigate(${JSON.stringify(target)})`);
    await sleep(2000);
    await maybeSnap(viewer, screenshotsDir, "01-home-2s");
    await sleep(3000);
    await maybeSnap(viewer, screenshotsDir, "02-home-5s");
    await sleep(3000);
    await maybeSnap(viewer, screenshotsDir, "03-home-8s");

    // If we started on YouTube homepage, click a video card (or replay the recorded click/URL).
    if (!target.includes("/watch")) {
      const savedSearch = replayActions?.find((a) => a.kind === "youtube-search");
      const savedClick = replayActions?.find((a) => a.kind === "youtube-click");
      let clicked = false;
      if (savedClick) {
        if (savedSearch?.href) {
          await viewer.evaluate(`window.__browsish.navigate(${JSON.stringify(savedSearch.href)})`);
          await sleep(4000);
          await maybeSnap(viewer, screenshotsDir, "03b-search-4s");
        }
        // Replay the real click so YouTube uses the same SPA navigation path it recorded.
        for (const type of ["mousePressed", "mouseReleased"]) {
          await viewer.send("Input.dispatchMouseEvent", {
            type, x: savedClick.x, y: savedClick.y, button: "left", clickCount: 1,
          });
        }
        clicked = true;
      } else if (serverCdp) {
        const findCard = `(() => {
          const links = [...document.querySelectorAll('a#thumbnail[href*="/watch?v="], a.yt-lockup-view-model__content-image[href*="/watch?v="], ytd-video-renderer a#thumbnail[href*="/watch?v="], ytd-rich-item-renderer a[href*="/watch?v="]')];
          for (const a of links) {
            const r = a.getBoundingClientRect();
            if (r.width >= 100 && r.height >= 50 && r.top >= 60 && r.bottom <= window.innerHeight && r.left >= 0) {
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), href: a.href };
            }
          }
          const any = links.find((a) => a.href && a.href.includes("/watch?v="));
          return any ? { x: 360, y: 280, href: any.href } : null;
        })()`;
        let card = await serverCdp.evaluate(findCard);
        // Logged-out YouTube home shows "Try searching to get started" with no cards.
        // Navigate to a search results page to load real thumbnails and clickable videos.
        if (!card) {
          const searchUrl = "https://www.youtube.com/results?search_query=richard+feynman+magnets";
          recordAction?.({ kind: "youtube-search", href: searchUrl });
          await viewer.evaluate(`window.__browsish.navigate(${JSON.stringify(searchUrl)})`);
          await sleep(4000);
          await maybeSnap(viewer, screenshotsDir, "03b-search-4s");
          card = await serverCdp.evaluate(findCard);
        }
        if (card) {
          recordAction?.({ kind: "youtube-click", x: card.x, y: card.y, href: card.href });
          for (const type of ["mousePressed", "mouseReleased"]) {
            await viewer.send("Input.dispatchMouseEvent", {
              type, x: card.x, y: card.y, button: "left", clickCount: 1,
            });
          }
          clicked = true;
        }
      }
      if (!clicked) {
        const savedSearch = replayActions?.find((a) => a.kind === "youtube-search");
        if (savedSearch?.href) {
          await viewer.evaluate(`window.__browsish.navigate(${JSON.stringify(savedSearch.href)})`);
          await sleep(4000);
        }
        for (const type of ["mousePressed", "mouseReleased"]) {
          await viewer.send("Input.dispatchMouseEvent", {
            type, x: 360, y: 280, button: "left", clickCount: 1,
          });
        }
      }
    }

    await sleep(3000);
    await maybeSnap(viewer, screenshotsDir, "04-watch-3s");
    // Unmute / ensure playing if YouTube auto-paused or muted in headless
    if (serverCdp) {
      await serverCdp.evaluate(`(() => {
        const v = document.querySelector('video');
        if (v) { v.muted = false; v.play().catch(() => {}); }
      })()`).catch(() => {});
    }
    await sleep(5000);
    await maybeSnap(viewer, screenshotsDir, "05-watch-8s");
    await sleep(6000);
    await maybeSnap(viewer, screenshotsDir, "06-watch-14s");
  },
};

/** Connects to the active remote tab's CDP inside browsish-server for flow introspection. */
export async function connectRemotePageCdp(cdpPort, cdpConnect) {
  let target = null;
  await waitFor("remote page target", async () => {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    const list = await res.json();
    target = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    return !!target;
  }, 15_000);
  return cdpConnect(target.webSocketDebuggerUrl);
}
