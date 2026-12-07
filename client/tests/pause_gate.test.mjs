import assert from "node:assert/strict";
import test from "node:test";

import { PauseGate } from "../src/pause_gate.ts";

function gate() {
  const calls = [];
  return { gate: new PauseGate((paused) => calls.push(paused)), calls };
}

test("the viewer disconnects for the first reason and reconnects when the last one clears", () => {
  const { gate: g, calls } = gate();
  g.set("hidden", true);
  assert.deepEqual(calls, [true]);
  g.set("hidden", false);
  assert.deepEqual(calls, [true, false]);
});

test("coming back to the tab does not wake a browser that fell asleep", () => {
  const { gate: g, calls } = gate();
  g.set("asleep", true);
  g.set("hidden", true);
  g.set("hidden", false);
  assert.deepEqual(calls, [true], "still asleep: no reconnect");
  assert.ok(g.paused());
  g.set("asleep", false);
  assert.deepEqual(calls, [true, false], "woken deliberately: reconnect");
});

test("waking while the tab is hidden waits until it is shown", () => {
  const { gate: g, calls } = gate();
  g.set("hidden", true);
  g.set("asleep", true);
  g.set("asleep", false);
  assert.deepEqual(calls, [true]);
  g.set("hidden", false);
  assert.deepEqual(calls, [true, false]);
});

test("setting a reason that already holds changes nothing", () => {
  const { gate: g, calls } = gate();
  g.set("asleep", true);
  g.set("asleep", true);
  g.set("hidden", false);
  assert.deepEqual(calls, [true]);
  assert.ok(g.has("asleep"));
  assert.ok(!g.has("hidden"));
});
