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
