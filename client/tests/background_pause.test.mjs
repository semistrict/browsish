import assert from "node:assert/strict";
import test from "node:test";

import { BACKGROUND_PAUSE_MS, BackgroundPause } from "../src/background_pause.ts";

/** Fake page: controllable visibility/audio and a manual clock. */
function fakeHost({ hidden = false, audible = false } = {}) {
  const host = {
    hidden,
    audible,
    now: 0,
    timers: new Map(),
    nextTimer: 1,
    pausedCalls: [],
    isHidden: () => host.hidden,
    isAudible: () => host.audible,
    setTimer(fn, ms) {
      const id = host.nextTimer++;
      host.timers.set(id, { fn, at: host.now + ms });
      return id;
    },
    clearTimer(id) {
      host.timers.delete(id);
    },
    setPaused(paused) {
      host.pausedCalls.push(paused);
    },
    advance(ms) {
      const until = host.now + ms;
      for (;;) {
        const due = [...host.timers.entries()]
          .filter(([, t]) => t.at <= until)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        host.timers.delete(due[0]);
        host.now = due[1].at;
        due[1].fn();
      }
      host.now = until;
    },
  };
  return host;
}

test("pause delay is two minutes", () => {
  assert.equal(BACKGROUND_PAUSE_MS, 120_000);
});

test("a visible viewer never pauses", () => {
  const host = fakeHost();
  new BackgroundPause(host, 1000);
  host.advance(60_000);
  assert.deepEqual(host.pausedCalls, []);
  assert.equal(host.timers.size, 0);
});

test("a viewer hidden for the full delay pauses, and resumes when shown", () => {
  const host = fakeHost();
  const bp = new BackgroundPause(host, 1000);
  host.hidden = true;
  bp.visibilityChanged();
  host.advance(999);
  assert.deepEqual(host.pausedCalls, []);
  host.advance(1);
  assert.deepEqual(host.pausedCalls, [true]);

  host.hidden = false;
  bp.visibilityChanged();
  assert.deepEqual(host.pausedCalls, [true, false]);
});

test("coming back before the delay cancels the pause without a resume", () => {
  const host = fakeHost();
  const bp = new BackgroundPause(host, 1000);
  host.hidden = true;
  bp.visibilityChanged();
  host.advance(500);
  host.hidden = false;
  bp.visibilityChanged();
  host.advance(10_000);
  assert.deepEqual(host.pausedCalls, []);
  assert.equal(host.timers.size, 0);
});

test("hiding again restarts the full delay", () => {
  const host = fakeHost();
  const bp = new BackgroundPause(host, 1000);
  host.hidden = true;
  bp.visibilityChanged();
  host.advance(800);
  host.hidden = false;
  bp.visibilityChanged();
  host.hidden = true;
  bp.visibilityChanged();
  host.advance(800);
  assert.deepEqual(host.pausedCalls, []);
  host.advance(200);
  assert.deepEqual(host.pausedCalls, [true]);
});

test("a page loaded in the background starts counting immediately", () => {
  const host = fakeHost({ hidden: true });
  new BackgroundPause(host, 1000);
  host.advance(1000);
  assert.deepEqual(host.pausedCalls, [true]);
});

test("a hidden viewer playing audio stays connected until the audio stops", () => {
  const host = fakeHost();
  const bp = new BackgroundPause(host, 1000);
  host.audible = true;
  host.hidden = true;
  bp.visibilityChanged();
  host.advance(5000);
  assert.deepEqual(host.pausedCalls, []);
  host.audible = false;
  host.advance(1000);
  assert.deepEqual(host.pausedCalls, [true]);
});

test("repeated hidden events neither double-schedule nor re-pause", () => {
  const host = fakeHost();
  const bp = new BackgroundPause(host, 1000);
  host.hidden = true;
  bp.visibilityChanged();
  bp.visibilityChanged();
  assert.equal(host.timers.size, 1);
  host.advance(1000);
  bp.visibilityChanged();
  host.advance(5000);
  assert.deepEqual(host.pausedCalls, [true]);
  assert.equal(host.timers.size, 0);
});
