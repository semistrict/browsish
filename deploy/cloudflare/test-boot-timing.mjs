import assert from "node:assert/strict";
import test from "node:test";
import {
  computeDirectBootBreakdown,
  formatLaunchIo,
  healthzProbeSchedule,
  launchIoBetween,
  parseAttachTimingMs,
  ProfileVolume,
} from "@browsish/control-plane/profile_volume";

test("parseAttachTimingMs sums recorded attach phases", () => {
  assert.equal(
    parseAttachTimingMs("daemon=1109ms take=696ms prep=3ms mount=915ms post=6ms"),
    2729,
  );
  assert.equal(parseAttachTimingMs(""), null);
  assert.equal(parseAttachTimingMs("n/a"), null);
});

test("computeDirectBootBreakdown splits totalMs into vm, attach, and launch without clock skew", () => {
  const breakdown = computeDirectBootBreakdown({
    totalMs: 4205,
    timing: {
      summary: "daemon=1109ms take=696ms prep=3ms mount=915ms post=6ms",
      attachMs: 2729,
      sinceAttachMs: 1180,
    },
    execDelayMs: 30,
  });
  assert.deepEqual(breakdown, {
    vmBootMs: 326,
    attachMs: 2729,
    launchMs: 1150,
  });
  assert.equal(breakdown.vmBootMs + breakdown.attachMs + breakdown.launchMs, 4205);
});

test("computeDirectBootBreakdown clamps launchMs to non-attach budget and returns null on missing data", () => {
  assert.deepEqual(
    computeDirectBootBreakdown({
      totalMs: 3000,
      timing: { summary: "daemon=2500ms", attachMs: 2500, sinceAttachMs: 900 },
      execDelayMs: 10,
    }),
    { vmBootMs: 0, attachMs: 2500, launchMs: 500 },
  );
  assert.equal(
    computeDirectBootBreakdown({
      totalMs: 3000,
      timing: { summary: "daemon=2500ms", attachMs: 2500, sinceAttachMs: null },
      execDelayMs: 10,
    }),
    null,
  );
});

test("healthzProbeSchedule uses short timeout and fast retry early, then widens after 15s", () => {
  assert.deepEqual(healthzProbeSchedule(0), { probeTimeoutMs: 400, retryIntervalMs: 50 });
  assert.deepEqual(healthzProbeSchedule(14_999), { probeTimeoutMs: 400, retryIntervalMs: 50 });
  assert.deepEqual(healthzProbeSchedule(15_000), { probeTimeoutMs: 1500, retryIntervalMs: 250 });
});

test("ProfileVolume.readBootTiming parses attach summary and container-relative elapsed ms", async () => {
  const fakeContainer = {
    async exec() {
      const body = "daemon=1000ms take=650ms prep=3ms mount=900ms post=5ms\n1796761335200\n1796761334000\n";
      return {
        stdout: new Response(body).body,
        stderr: new Response("").body,
        exitCode: Promise.resolve(0),
      };
    },
  };
  const vol = new ProfileVolume(fakeContainer);
  assert.deepEqual(await vol.readBootTiming(), {
    summary: "daemon=1000ms take=650ms prep=3ms mount=900ms post=5ms",
    attachMs: 2558,
    sinceAttachMs: 1200,
    launchIo: null,
  });
});

const counters = (downloaded, gets, reads, readBytes, prefetches) =>
  [
    "commits 15",
    `object_storage.downloaded_bytes ${downloaded}`,
    "object_storage.requests.get 21",
    `object_storage.requests.get-range ${gets}`,
    `prefetches ${prefetches}`,
    `read_bytes ${readBytes}`,
    `reads ${reads}`,
  ].join("\n");

test("ProfileVolume.readBootTiming reads what cladefsd fetched since the attach", async () => {
  const body =
    "daemon=1000ms take=650ms prep=3ms mount=900ms post=5ms\n1796761335200\n1796761334000\n" +
    `---\n${counters(300_000_000, 600, 4000, 230_000_000, 540)}\n---\n${counters(345_500_000, 1200, 9000, 290_000_000, 552)}\n`;
  const vol = new ProfileVolume({
    async exec() {
      return { stdout: new Response(body).body, stderr: new Response("").body, exitCode: Promise.resolve(0) };
    },
  });
  const timing = await vol.readBootTiming();
  assert.deepEqual(timing.launchIo, {
    downloadedBytes: 45_500_000,
    rangeGets: 600,
    reads: 5000,
    readBytes: 60_000_000,
    prefetches: 12,
  });
  assert.equal(formatLaunchIo(timing.launchIo), "gets=600 downloaded=45.5MB reads=5000 read=60.0MB prefetches=12");
});

test("launchIoBetween needs every counter on both sides", () => {
  assert.equal(launchIoBetween("", counters(1, 1, 1, 1, 1)), null);
  assert.equal(launchIoBetween(counters(1, 1, 1, 1, 1), "reads 5"), null);
  assert.equal(formatLaunchIo(null), "n/a");
});
