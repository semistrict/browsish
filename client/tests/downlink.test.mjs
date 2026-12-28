import assert from "node:assert/strict";
import test from "node:test";
import { measureDownlink } from "../src/transport/downlink.ts";

function transfer(sizes) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const size of sizes) controller.enqueue(new Uint8Array(size * 1024));
      controller.close();
    },
  }), { headers: { "Content-Type": "application/octet-stream" } });
}

test("downlink measures bulk transfer after the first burst, excluding round trip", async () => {
  const clock = [0, 600, 600 + 160 * 1024 * 8 / 2000];
  assert.equal(await measureDownlink(transfer([32, 64, 96]), () => clock.shift()), 2000);
});

test("a buffered response still counts the time spent downloading", async () => {
  const clock = [0, 800, 800, 800];
  assert.equal(await measureDownlink(transfer([192]), () => clock.shift()), 1966);
});

test("a truncated probe or HTML fallback is not a speed measurement", async () => {
  await assert.rejects(measureDownlink(transfer([64])), /Incomplete/);
  await assert.rejects(measureDownlink(new Response("older server")), /unavailable/);
});

test("a buffered response uses its own resource timing, not an earlier measurement", async (t) => {
  const response = transfer([192]);
  const entry = { startTime: 100, responseStart: 150, responseEnd: 150 + 192 * 1024 * 8 / 2000 };
  t.mock.method(performance, "getEntriesByName", () => [entry]);
  assert.equal(await measureDownlink(response, () => 1200, 100), 2000);
  assert.equal(await measureDownlink(transfer([192]), () => 1800, 1000), 1966);
});

test("a reconnect reports the cached rate without starting a competing transfer", async (t) => {
  const { Downlink } = await import("../src/transport/downlink.ts");
  globalThis.window = Object.assign(new EventTarget(), {
    setInterval: () => 0,
    setTimeout,
    clearTimeout,
  });
  globalThis.document = new EventTarget();
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
  });
  const request = t.mock.method(globalThis, "fetch", async () => transfer([192]));
  const reports = [];
  const first = Promise.withResolvers();
  const link = new Downlink("/link-probe", (rate) => {
    reports.push(rate);
    first.resolve(rate);
  });
  link.setConnected(true);
  const rate = await first.promise;
  assert.ok(rate > 0);
  link.setConnected(false);
  link.setConnected(true);
  assert.deepEqual(reports, [rate, rate]);
  assert.equal(request.mock.callCount(), 1);
});

test("a buffered first probe uses the whole request even across multiple reads", async (t) => {
  const entry = { startTime: 0, responseStart: 799, responseEnd: 800 };
  const resource = t.mock.method(performance, "getEntriesByName", () => [entry]);
  assert.equal(await measureDownlink(transfer([192]), () => 800, 0), 1966);
  resource.mock.restore();
  const clock = [799, 800, 800];
  assert.equal(await measureDownlink(transfer([32, 160]), () => clock.shift(), 0), 1966);
});

test("a genuine fast fetch can still reach the reportable limit", async () => {
  assert.equal(await measureDownlink(transfer([192]), () => 12, 0), 100_000);
});

test("an edge-buffered probe with multi-second TTFB and short body burst stays conservative", async (t) => {
  // Real Cloudflare edge capture on a ~450 kbps / 1200 ms RTT link:
  // ttfb=3278 ms, body=418 ms (naive body rate would falsely report 3761 kbps).
  const response = transfer([192]);
  const entry = { startTime: 4303, responseStart: 4303 + 3278, responseEnd: 4303 + 3278 + 418 };
  t.mock.method(performance, "getEntriesByName", () => [entry]);
  const kbps = await measureDownlink(response, () => 4303 + 3819, 4303);
  assert.ok(kbps >= 256 && kbps <= 600, `expected conservative ~425 kbps, got ${kbps}`);
});

test("a timed-out probe backs off a stale high downlink estimate", async (t) => {
  const { Downlink } = await import("../src/transport/downlink.ts");
  let timeoutCb = null;
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  globalThis.window = Object.assign(new EventTarget(), {
    setInterval: () => 0,
    setTimeout: (cb) => {
      timeoutCb = cb;
      return 1;
    },
    clearTimeout: () => {},
  });
  globalThis.document = new EventTarget();
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
  });

  let call = 0;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    call++;
    if (call === 1) {
      const clock = [1000, 1050, 1050 + (160 * 1024 * 8) / 4000];
      now = clock[2];
      return transfer([32, 160]);
    }
    return new Promise((_res, rej) => {
      init?.signal?.addEventListener("abort", () => rej(new DOMException("Aborted", "AbortError")));
    });
  });

  const reports = [];
  const link = new Downlink("/link-probe", (rate) => reports.push(rate));
  link.setConnected(true);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(link.kbps >= 2000, `expected initial fast estimate, got ${link.kbps}`);
  const initial = link.kbps;

  now += 200_000;
  window.dispatchEvent(new Event("online"));
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(typeof timeoutCb === "function", "timeout scheduled");
  timeoutCb();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(link.kbps < initial, `expected backoff from ${initial}, got ${link.kbps}`);
  assert.equal(reports.at(-1), link.kbps);
});
