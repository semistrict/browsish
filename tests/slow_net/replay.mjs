// Run the playback regressions alone with node --test tests/slow_net/replay.mjs
// Each assertion describes the desired behavior. No browser, network or sleeps.
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { playback } from "../../client/tests/helpers/audio_playback.mjs";
import { Downlink } from "../../client/src/transport/downlink.ts";
import { distant, gameBoy, magnets, zoo } from "./audio_timings.mjs";

function replay(t, deltas, roundTripMs) {
  const { packet, scheduled, drain } = playback(t, roundTripMs);
  let ticks = 0;
  let maxLead = 0;
  for (const delta of deltas) {
    ticks += delta;
    const now = ticks * 128 / 44100;
    const source = packet(now * 1000);
    assert.equal(source.duration, source.buffer.duration, "keep every sample of speech");
    maxLead = Math.max(maxLead, source.at - now);
  }
  const stats = drain();
  const audible = scheduled.filter(source => !source.stopped);
  const gaps = [];
  for (let i = 1; i < audible.length; i++) {
    const previous = audible[i - 1];
    const gap = audible[i].at - (previous.at + previous.buffer.duration);
    assert.ok(gap >= -1e-6, "speech must not overlap");
    if (gap > 1e-6) gaps.push(Math.round(gap * 1000));
  }
  t.diagnostic(`${stats.chunksPlayed}/${deltas.length} played, ${stats.discardedChunks} discarded, gaps (ms) [${gaps}]`);
  assert.equal(stats.discardedChunks, 0, "catch-up bursts must not cancel queued speech");
  assert.equal(stats.chunksPlayed, deltas.length, "every packet must finish playing");
  assert.equal(audible.length, deltas.length);
  assert.ok(audible[0].at <= 0.15, "keep interactive startup bounded");
  return { gaps, maxLead };
}

test("Magnets: preserve speech through two stalls and the bursts that follow", t => {
  const { gaps, maxLead } = replay(t, magnets);
  assert.ok(gaps.length <= 1, "the second stall must fit in the recovery reserve");
  assert.ok(maxLead < 1.5, "the burst must not cause unbounded playback delay");
});

test("a distant viewer can recover through a round trip without repeatedly stopping", t => {
  const { gaps, maxLead } = replay(t, distant, 750);
  assert.ok(gaps.length <= 1, `repeated breaks in speech: ${gaps.join(", ")} ms`);
  assert.ok(maxLead < 0.9, "bound recovery on distant connections");
});

for (const [name, timing] of [["Game Boy embed", gameBoy], ["Me at the zoo", zoo]]) {
  test(`${name}: recover once and play through the remaining jitter`, t => {
    // The first late packet can exhaust the startup reserve. After rebuffering
    // these runs can both play continuously with less than 400 ms of headroom.
    const { gaps, maxLead } = replay(t, timing);
    assert.ok(maxLead < 0.5, "avoid trading stutter for seconds of input lag");
    assert.ok(gaps.length <= 1, `repeated breaks in speech: ${gaps.join(", ")} ms`);
  });
}

test("a single buffered probe cannot promote a slow viewer to a fast link", async t => {
  // Resource Timing from the same session. Relative milliseconds from request
  // start to first byte and last byte. The third body arrived in just 1.1 ms.
  const probes = [[593.3, 1074.6], [668.6, 1083.9], [789.8, 790.9], [612.3, 1130.7]];
  const url = "https://viewer.example/link-probe";
  let now = 0;
  const entries = [];
  t.mock.method(performance, "now", () => now);
  t.mock.method(performance, "getEntriesByName", name => name === url ? entries : []);
  t.mock.method(globalThis, "fetch", async () => {
    const entry = entries.at(-1);
    now = entry.responseEnd;
    const response = new Response(new Uint8Array(192 * 1024), {
      headers: { "Content-Type": "application/octet-stream" },
    });
    Object.defineProperty(response, "url", { value: url });
    return response;
  });
  globalThis.window = Object.assign(new EventTarget(), {
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout() {},
  });
  globalThis.document = new EventTarget();
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
  });

  const reports = [];
  const link = new Downlink(url, rate => reports.push(rate));
  t.after(() => link.setConnected(false));
  const rates = [];
  for (const [first, last] of probes) {
    now += 150_000;
    entries.push({ startTime: now, responseStart: now + first, responseEnd: now + last });
    if (entries.length === 1) link.setConnected(true);
    else window.dispatchEvent(new Event("online"));
    // Drain the in-memory fetch and stream promises before advancing the clock.
    await nextTurn();
    rates.push(link.kbps);
  }
  t.diagnostic(`viewer estimates (kbps): ${rates.join(", ")}`);
  assert.ok(rates[0] > 3000 && rates[0] < 3500, "establish the slow link");
  assert.ok(rates[1] > 3500 && rates[1] < 4000, "accept a real increase");
  assert.ok(rates[3] > 2800 && rates[3] < 3300, "accept the subsequent decrease");
  assert.ok(rates[2] > 0 && rates[2] <= rates[1], "one burst is not evidence of a faster connection");
  assert.ok(reports.length && reports.every(rate => rate <= rates[1]), "never advertise a spurious peak");
});
