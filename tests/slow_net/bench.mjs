#!/usr/bin/env node
// How Browsish feels on slow networks, and whether a change makes it better.
//
//   browsish-server (Chromium) -> relay (the Cloudflare hop) -> shaped link -> headless Chrome
//
// Each network profile gets a lane of its own: a network namespace behind a slow link
// (shaper.py) with a viewer in it, and one server per variant. Lanes run side by side; in a
// lane the variants take turns, in alternating order, on every page (pages.mjs), so a busy
// host slows them alike. What the viewer shows is read from its pixels.
//
// Usage (Linux, as root; Hotbed VMs have what it needs):
//   sudo node tests/slow_net/bench.mjs --bin target/release/browsish-chrome/chrome \
//     --variant before:query=transport=ws --variant after:query=transport=ws,client=/tmp/new/dist \
//     [--profiles good,mobile,poor,distant] [--workloads typing,field,ticker,images,scroll]
//     [--rounds 3] [--seconds 6] [--json out.json] [--chrome chrome]
// A variant is NAME[:KEY=VALUE,...]: `bin`, `server` (a standalone browsish-server to drive that
// Chromium), `client` (a web client build), `query` (the viewer's URL parameters) and `without`
// (a parameter the viewer connects with that the server is not to see: `without=patches` measures
// what display list patches bring, `without=typing` typing ahead).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { parseArgs } from "node:util";

import { openTab, sleep, startBrowsish, startHeadlessChrome, waitFor } from "../e2e/harness.mjs";
import { probeScript, startPages, WORKLOADS } from "./pages.mjs";
import { startRelay } from "./relay.mjs";

const PROFILES = {
  good: { rtt_ms: 30, down_kbps: 10_000, up_kbps: 5_000, loss: 0 },
  mobile: { rtt_ms: 80, down_kbps: 2_000, up_kbps: 1_000, loss: 0.01 },
  poor: { rtt_ms: 200, down_kbps: 400, up_kbps: 200, loss: 0.02 },
  distant: { rtt_ms: 250, down_kbps: 10_000, up_kbps: 5_000, loss: 0.005 },
};
const UNSHAPED = { rtt_ms: 0, down_kbps: 0, up_kbps: 0, loss: 0, queue_ms: 0, seed: 0 };
const QUEUE_MS = 300; // what the bottleneck holds before it drops, as home and mobile links do
const VIEWPORT = { width: 1000, height: 700, deviceScaleFactor: 1, mobile: false };
const GIVE_UP_MS = 45_000;
const MAX_LATE_MS = 15; // a shaper that ran later than this measured the host, not the link
const ATTEMPTS = 3;

const { values: opts } = parseArgs({
  options: {
    bin: { type: "string" },
    chrome: { type: "string", default: process.env.CHROME_BIN ?? "chrome" },
    variant: { type: "string", multiple: true, default: ["ws:query=transport=ws"] },
    profiles: { type: "string", default: Object.keys(PROFILES).join(",") },
    workloads: { type: "string", default: Object.keys(WORKLOADS).join(",") },
    rounds: { type: "string", default: "3" },
    seconds: { type: "string", default: "6" },
    json: { type: "string" },
  },
});
assert.ok(opts.bin, "pass --bin (a Browsish Chrome bundle's chrome)");
const rounds = Number(opts.rounds);
const seconds = Number(opts.seconds);
const workloads = opts.workloads.split(",");
const variants = opts.variant.map((spec) => {
  const [, name, rest = ""] = spec.match(/^([^:]+)(?::(.*))?$/);
  const set = Object.fromEntries(
    rest.split(",").filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]),
  );
  for (const key of Object.keys(set)) assert.ok(["bin", "server", "client", "query", "without"].includes(key), `variant key ${key}`);
  return {
    name,
    bin: set.bin ?? opts.bin,
    server: set.server,
    client: set.client,
    query: set.query ?? "",
    without: set.without ? [set.without] : [],
  };
});

const epoch = Date.now() - 1000;
const quantile = (xs, q) => {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null;
};

/** The slow link of lane `index`; `set(profile)` and `counters()` return its counters so far. */
async function startShaper(index, cdpPort) {
  const name = `slow${index}`;
  const hostIp = `10.78.${index}.1`;
  const script = path.join(import.meta.dirname, "shaper.py");
  const proc = spawn("python3", ["-I", script, name, hostIp, `10.78.${index}.2`, "--forward", `${cdpPort}`], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = new Promise((resolve) => proc.once("exit", resolve));
  const lines = readline.createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const next = async () => {
    const { value, done } = await lines.next();
    if (done) throw new Error(`the shaper of ${name} ended`);
    return JSON.parse(value);
  };
  await next();
  const ask = (line) => {
    proc.stdin.write(`${JSON.stringify(line)}\n`);
    return next();
  };
  return {
    hostIp,
    launcher: ["ip", "netns", "exec", name],
    set: (profile) => ask(profile),
    counters: () => ask({}),
    stop: async () => {
      proc.stdin.end();
      await exited;
    },
  };
}

/** One lane: `profile`'s link, a viewer behind it, and a server and relay per variant. */
async function startLane(index, profileName) {
  const stops = [];
  const stop = async () => {
    for (const s of stops.splice(0).reverse()) await s();
  };
  try {
    const cdpPort = 9400 + index;
    const shaper = await startShaper(index, cdpPort);
    stops.push(shaper.stop);
    const servers = await Promise.all(
      variants.map(async (variant, v) => {
        const port = 4900 + index * 40 + v * 4;
        const server = await startBrowsish({
          bin: variant.bin,
          server: variant.server,
          clientDir: variant.client,
          port,
          cdpPort: port + 1,
          args: ["--wt-listen", `${shaper.hostIp}:${port + 2}`, "--wt-san", shaper.hostIp],
        });
        stops.push(server.stop);
        const relay = await startRelay({
          listenHost: shaper.hostIp,
          listenPort: port + 3,
          serverPort: port,
          without: variant.without,
        });
        stops.push(relay.stop);
        return { variant, relay, origin: `http://${shaper.hostIp}:${port + 3}` };
      }),
    );
    const chrome = await startHeadlessChrome({
      bin: opts.chrome,
      cdpPort,
      launcher: shaper.launcher,
      // WebTransport needs a secure context, as the deployed site is.
      args: [`--unsafely-treat-insecure-origin-as-secure=${servers.map((s) => s.origin).join(",")}`],
    });
    stops.push(chrome.stop);
    return { profileName, shaper, servers, chrome, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

/** Views `workload` once in `lane` through `server`, and returns what the viewer saw. */
async function view(lane, server, workloadName, round, pages) {
  const workload = WORKLOADS[workloadName];
  await lane.shaper.set(UNSHAPED); // the client itself is several MB and cached in practice
  const viewer = await openTab(
    lane.chrome.cdp,
    `${server.origin}/?${["bare=1", "session=takeover", "record=0", server.variant.query].filter(Boolean).join("&")}`,
  );
  try {
    await viewer.send("Emulation.setDeviceMetricsOverride", VIEWPORT);
    const state = () => viewer.evaluate("window.__browsish?.getState?.() ?? null");
    await waitFor("the viewer to draw", async () => {
      const s = await state();
      return s?.connected && s.frameSeq > 0;
    }, 30_000);
    await viewer.evaluate(probeScript(epoch, workload));
    await viewer.evaluate(`document.getElementById("surface").focus()`);
    const { transport, imagesCached: imagesBefore } = await state();

    server.relay.takeCounters();
    await lane.shaper.set({ ...PROFILES[lane.profileName], queue_ms: QUEUE_MS, seed: round * 1000 + workloadName.length });
    await sleep(500);
    const now = () => Date.now() - epoch;
    const last = () => viewer.evaluate("window.__stampProbe.last()");

    const navigatedAt = now();
    const url = pages.url(workloadName, { epoch, run: `${lane.profileName}-${server.variant.name}-${round}-${navigatedAt}` });
    await viewer.evaluate(`window.__browsish.navigate(${JSON.stringify(url)})`);
    const first = await waitFor(`${workloadName} to show`, async () => {
      const s = await last();
      return s && s[1] >= navigatedAt && s;
    }, GIVE_UP_MS);
    await sleep(1_000);
    await viewer.evaluate("window.__stampProbe.take()");
    const { down: before } = await lane.shaper.counters();

    const startedAt = now();
    let pressed = 0;
    let wheels = 0;
    let imagesMs = null;
    const noteImages = async () => {
      if (!workload.images || imagesMs !== null) return;
      if ((await state()).imagesCached - imagesBefore >= workload.images) imagesMs = now() - startedAt;
    };
    while (now() - startedAt < seconds * 1000) {
      if (now() - startedAt >= pressed * workload.keyEveryMs) {
        pressed += 1;
        await viewer.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", text: "a", windowsVirtualKeyCode: 65 });
        await viewer.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65 });
      }
      if (workload.wheel) {
        const deltaY = Math.floor(wheels++ / 60) % 2 === 0 ? 60 : -60;
        await viewer.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 500, y: 400, deltaX: 0, deltaY });
      }
      await noteImages();
      await sleep(16);
    }
    const inputEndedAt = now();
    await waitFor("every key press and image to show", async () => {
      await noteImages();
      return (!workload.images || imagesMs !== null) && (await last())?.[2] >= pressed;
    }, GIVE_UP_MS);

    const { samples, keys } = await viewer.evaluate("window.__stampProbe.take()");
    const { down: link } = await lane.shaper.counters();
    assert.equal(keys.length, pressed, "the viewer took every key press");
    const shown = samples.filter((s) => s[1] !== null);
    const keyMs = keys.map((at, i) => samples.find((s) => s[0] >= at && s[3] > i)[0] - at);
    const ages = shown.filter((s) => s[0] <= inputEndedAt).map((s) => s[0] - s[1]);
    return {
      transport,
      loadMs: first[0] - navigatedAt,
      keyP50Ms: quantile(keyMs, 0.5),
      keyP95Ms: quantile(keyMs, 0.95),
      ageP50Ms: workload.live ? quantile(ages, 0.5) : null,
      ageP95Ms: workload.live ? quantile(ages, 0.95) : null,
      catchUpMs: Math.max(0, shown.find((s) => s[2] >= pressed)[0] - inputEndedAt),
      imagesMs,
      kbytes: (link.bytes - before.bytes) / 1000,
      typing: (await state()).typing,
      unreadable: 1 - shown.length / samples.length,
      viewerFps: (samples.length * 1000) / (samples.at(-1)[0] - samples[0][0]),
      link,
      ...server.relay.takeCounters(),
    };
  } finally {
    await lane.shaper.set(UNSHAPED).catch(() => {});
    await viewer.send("Page.close").catch(() => {});
    viewer.close();
  }
}

async function runLane(lane, pages, results) {
  for (let round = 0; round < rounds; round++) {
    for (const workload of workloads) {
      const order = round % 2 === 0 ? lane.servers : lane.servers.toReversed();
      for (const server of order) {
        const run = { profile: lane.profileName, workload, variant: server.variant.name, round };
        for (let attempt = 1; ; attempt++) {
          let seen;
          try {
            seen = await view(lane, server, workload, round, pages);
          } catch (err) {
            seen = { failed: err.message };
          }
          const late = seen.link?.maxLateMs > MAX_LATE_MS;
          if (late && attempt < ATTEMPTS) continue;
          results.push({ ...run, ...seen, late });
          console.log(
            `${Object.values(run).join(" ")}: ` +
              (seen.failed ?? `load ${seen.loadMs} key ${seen.keyP50Ms}/${seen.keyP95Ms} age ${seen.ageP50Ms}/${seen.ageP95Ms} ` +
                `catch-up ${seen.catchUpMs} images ${seen.imagesMs} ${seen.kbytes.toFixed(0)} KB fps ${seen.viewerFps.toFixed(0)} ` +
                `backlog ${(seen.maxBacklogBytes / 1000).toFixed(0)} KB unreadable ${(seen.unreadable * 100).toFixed(0)}% ${seen.transport}` +
                (seen.typing ? ` guessed ${seen.typing.right} right ${seen.typing.wrong} wrong` : "")) +
              (late ? ` LATE ${seen.link.maxLateMs} ms` : ""),
          );
          break;
        }
      }
    }
  }
}

const METRICS = {
  keyP50Ms: "key to screen, median (ms)",
  keyP95Ms: "key to screen, p95 (ms)",
  ageP50Ms: "age of what shows, median (ms)",
  ageP95Ms: "age of what shows, p95 (ms)",
  loadMs: "page shows after (ms)",
  imagesMs: "every image after (ms)",
  catchUpMs: "catch-up after the last key (ms)",
  kbytes: "sent to the viewer (KB)",
};

function report(results) {
  for (const workload of workloads) {
    console.log(`\n${workload}: medians of ${rounds} rounds`);
    console.log(`  ${"".padEnd(46)}${variants.map((v) => v.name.padStart(12)).join("")}`);
    for (const profile of opts.profiles.split(",")) {
      for (const [metric, label] of Object.entries(METRICS)) {
        const cells = variants.map((v) => {
          const runs = results.filter((r) => r.workload === workload && r.profile === profile && r.variant === v.name);
          return quantile(runs.map((r) => r[metric]).filter((x) => typeof x === "number"), 0.5);
        });
        if (cells.every((c) => c === null)) continue;
        const text = cells.map((c) => (c === null ? "-" : c.toFixed(0)).padStart(12)).join("");
        console.log(`  ${profile.padEnd(8)} ${label.padEnd(37)}${text}`);
      }
    }
    for (const v of variants) {
      const runs = results.filter((r) => r.workload === workload && r.variant === v.name && r.byType);
      if (runs.length > 0) console.log(`  sent by ${v.name}, mean of all runs: ${describeTraffic(runs)}`);
    }
  }
}

const MESSAGES = {
  0x02: "fonts",
  0x03: "images",
  0x04: "display lists",
  0x06: "scenes",
  0x0a: "accessibility trees",
};

/** What the messages of `runs` took, by type, the largest first. */
function describeTraffic(runs) {
  const totals = new Map();
  for (const { byType } of runs) {
    for (const [type, { messages, bytes }] of Object.entries(byType)) {
      const name = MESSAGES[type] ?? "the rest";
      const total = totals.get(name) ?? { messages: 0, bytes: 0 };
      totals.set(name, { messages: total.messages + messages, bytes: total.bytes + bytes });
    }
  }
  const mean = (x) => x / runs.length;
  return [...totals]
    .sort(([, a], [, b]) => b.bytes - a.bytes)
    .map(([name, t]) => `${mean(t.messages).toFixed(0)} ${name} ${mean(t.bytes / 1000).toFixed(1)} KB`)
    .join(", ");
}

const stealTicks = async () =>
  Number((await fs.readFile("/proc/stat", "utf8")).split("\n")[0].trim().split(/\s+/)[8]);

const pages = await startPages();
const lanes = [];
const results = [];
const stolenBefore = await stealTicks();
try {
  const started = await Promise.allSettled(opts.profiles.split(",").map((name, i) => startLane(i, name)));
  for (const s of started) if (s.status === "fulfilled") lanes.push(s.value);
  for (const s of started) if (s.status === "rejected") throw s.reason;
  await Promise.all(lanes.map((lane) => runLane(lane, pages, results)));
} finally {
  await Promise.all(lanes.map((lane) => lane.stop()));
  pages.stop();
}
report(results);
const stolenMs = ((await stealTicks()) - stolenBefore) * 10;
console.log(`\nCPU time taken by the host meanwhile: ${stolenMs} ms`);
if (opts.json) await fs.writeFile(opts.json, JSON.stringify({ stolenMs, results }, null, 1));
const failed = results.filter((r) => r.failed || r.late).length;
if (failed) console.log(`${failed} of ${results.length} runs failed or ran late`);
process.exitCode = results.some((r) => r.failed) ? 1 : 0;
