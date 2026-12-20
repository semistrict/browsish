import assert from "node:assert/strict";
import test from "node:test";
import {
  IDLE_SHUTDOWN_MS,
  INPUT_IDLE_SHUTDOWN_MS,
  idleVerdict,
} from "@browsish/control-plane/idle_policy";

const NOW = 1_000_000_000_000;
const MIN = 60 * 1000;

test("a browser in use stays up", () => {
  assert.deepEqual(
    idleVerdict(NOW, { activeClients: 1, lastActivityMs: NOW - 1000, lastInputMs: NOW - 5 * MIN }),
    { sleep: false },
  );
});

test("a browser nobody is connected to sleeps once nothing has happened for the idle time", () => {
  const reading = (quiet) => ({ activeClients: 0, lastActivityMs: NOW - quiet, lastInputMs: NOW - quiet });
  assert.deepEqual(idleVerdict(NOW, reading(IDLE_SHUTDOWN_MS - 1)), { sleep: false });
  assert.deepEqual(idleVerdict(NOW, reading(IDLE_SHUTDOWN_MS)), {
    sleep: true,
    rule: "idle",
    quietMs: IDLE_SHUTDOWN_MS,
  });
});

test("a viewer left open does not keep a browser nobody uses awake", () => {
  // The viewer's own frames keep the activity clock fresh; only input shows use.
  const reading = (inputQuiet) => ({
    activeClients: 2,
    lastActivityMs: NOW - 1000,
    lastInputMs: NOW - inputQuiet,
  });
  assert.deepEqual(idleVerdict(NOW, reading(INPUT_IDLE_SHUTDOWN_MS - 1)), { sleep: false });
  assert.deepEqual(idleVerdict(NOW, reading(INPUT_IDLE_SHUTDOWN_MS + MIN)), {
    sleep: true,
    rule: "inactive",
    quietMs: INPUT_IDLE_SHUTDOWN_MS + MIN,
  });
});

test("a container that cannot report input is only put to sleep by the idle rule", () => {
  assert.deepEqual(
    idleVerdict(NOW, { activeClients: 1, lastActivityMs: NOW - 1000, lastInputMs: null }),
    { sleep: false },
  );
  assert.equal(
    idleVerdict(NOW, { activeClients: 0, lastActivityMs: NOW - IDLE_SHUTDOWN_MS, lastInputMs: null }).rule,
    "idle",
  );
});

test("clocks ahead of the Worker's never count as negative quiet time", () => {
  assert.deepEqual(
    idleVerdict(NOW, { activeClients: 0, lastActivityMs: NOW + 5000, lastInputMs: NOW + 5000 }),
    { sleep: false },
  );
});
