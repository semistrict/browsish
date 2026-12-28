import assert from "node:assert/strict";
import test from "node:test";
import { playback } from "./helpers/audio_playback.mjs";

test("20 ms packets bunched behind video play continuously on the audio clock", (t) => {
  const { packet, scheduled } = playback(t);
  for (let i = 0; i < 100; i++) packet(Math.ceil(i / 5) * 100);
  assert.equal(scheduled.length, 100);
  assert.ok(scheduled[0].at <= 0.15, "bounded startup delay");
  for (const [i, source] of scheduled.entries()) {
    assert.ok(!source.stopped);
    const offset = source.at - scheduled[0].at;
    assert.ok(Math.abs(offset - i * 0.02) < 1e-6, `gap or overlap at packet ${i}`);
  }
});

test("a starved stream re-buffers without disturbing another stream", (t) => {
  const { packet } = playback(t);
  const other = packet(0, 2);
  packet(0);
  const resumed = packet(500);
  const next = packet(590);
  assert.ok(!other.stopped);
  assert.ok(resumed.at > 0.5 && resumed.at <= 0.65);
  assert.ok(Math.abs(next.at - resumed.at - 0.02) < 1e-6);
});

test("a long backlog cannot turn into seconds of delayed playback", (t) => {
  const { packet } = playback(t);
  for (let i = 0; i < 100; i++) packet(0);
  assert.ok(packet(0).at < 0.5);
});

test("400 ms of audio delivered together builds reserve instead of canceling speech", (t) => {
  const { packet, scheduled } = playback(t);
  for (let i = 0; i < 200; i++) packet(Math.ceil(i / 20) * 400);
  // The first unexpected stall outruns startup. All subsequent bursts must join.
  for (const [i, source] of scheduled.entries()) {
    assert.ok(!source.stopped, `packet ${i} canceled`);
    if (i > 1) assert.ok(Math.abs(source.at - scheduled[i - 1].at - 0.02) < 1e-6);
  }
});

test("a packet one millisecond late doesn't cause a full rebuffer", (t) => {
  const { packet } = playback(t);
  const first = packet(0);
  const resumed = packet(141);
  assert.ok(resumed.at >= 0.141);
  assert.ok(resumed.at - (first.at + 0.02) < 0.015);
  assert.ok(Math.abs(packet(161).at - resumed.at - 0.02) < 1e-6);
});

test("after a long stall only sustained silence can shorten the recovery queue", (t) => {
  const { packet, scheduled } = playback(t);
  packet(0);
  packet(20);
  for (let i = 0; i < 40; i++) packet(800);
  const speech = packet(820);
  assert.ok(speech.at - 0.82 > 0.8);
  for (let i = 1; i <= 60; i++) {
    const quiet = packet(820 + 20 * i, 1, 0);
    if (i <= 4) assert.equal(quiet.duration, 0.02, "preserve short pauses");
    assert.ok(quiet.duration >= 0.01);
  }
  const next = packet(2040);
  assert.ok(next.at - 2.04 < 0.5, "recover toward live during silence");
  assert.ok(next.at - 2.04 >= 0.35, "keep room for jitter");
  for (const [i, source] of scheduled.entries()) {
    assert.ok(!source.stopped);
    if (source.buffer.getChannelData(0)[0]) assert.equal(source.duration, 0.02);
    if (i > 2) assert.ok(Math.abs(source.at - scheduled[i - 1].at - scheduled[i - 1].duration) < 1e-6);
  }
});

test("a second clip inherits recent delivery jitter, then returns to fast startup", (t) => {
  const { packet } = playback(t, 750);
  for (let stream = 1; stream <= 2; stream++) {
    const base = (stream - 1) * 2000;
    const first = packet(base, stream);
    for (let i = 1; i < 60; i++) {
      const at = i < 4 ? i * 20 : Math.max(i * 20, 660);
      const source = packet(base + at, stream);
      if (stream === 2) {
        assert.ok(Math.abs(source.at - first.at - i * 0.02) < 1e-6, "a known burst should not interrupt the next clip");
      }
    }
  }
  assert.ok(packet(90_000, 3).at <= 90.15, "old jitter must expire");
});

test("use unspent rebuffer time before discarding a burst of queued speech", (t) => {
  const { packet, scheduled, drain } = playback(t, 1100);
  packet(0);
  packet(20);
  packet(40);
  // Recovery is due at 810 ms. Another 880 ms arrives before it starts.
  for (let i = 0; i < 50; i++) packet(280, 1, (i + 1) / 64);
  const stats = drain();
  assert.equal(stats.discardedChunks, 0);
  assert.equal(stats.chunksPlayed, 53);
  const burst = scheduled.filter(s => !s.stopped).slice(3);
  assert.equal(burst.length, 50);
  assert.ok(burst[0].at > 0.28 && burst.at(-1).at < 1.68);
  for (const [i, source] of burst.entries()) {
    assert.equal(source.buffer.getChannelData(0)[0], (i + 1) / 64);
    assert.ok(Math.abs(source.at - burst[0].at - i * 0.02) < 1e-6);
  }
});
