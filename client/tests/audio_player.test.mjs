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
