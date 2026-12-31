import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { report } from "./report.mjs";

function fixture() {
  return { release: "v1", runner: "cloudflare", client: "web",
    days: Array.from({ length: 7 }, (_, i) => ({
      date: "2026-01-0" + (i + 1), runtimeState: "ready",
      cold: [[10000, 10]], warm: [[3000, 10]],
      forcedReconnects: 5, restoredWithin10s: 5, unexpectedDisconnects: 0,
      saveFailures: 0, fallbackBoots: 0, committedLosses: 0, permissionErrors: 0,
    })) };
}

test("isolates releases and placements, counts blanks and failed restores", () => {
  const bad = fixture();
  Object.assign(bad.days[0], { cold: [[null, 10]], warm: [[3001, 10]],
    restoredWithin10s: 4, unexpectedDisconnects: 1, saveFailures: 1, fallbackBoots: 1 });
  const [a, b, c] = report([bad, {...fixture(), release: "v2"}, {...fixture(), runner: "hotbed"}]);
  assert.equal(a.usable, 130);
  assert.equal(a.cold.p95Ms, "timeout");
  assert.deepEqual(a.alerts, ["startup", "coldLatency", "warmLatency", "reconnect",
    "unexpectedDisconnects", "saveFailures", "fallbackBoots"]);
  assert.equal(b.status, "PASS");
  assert.equal(c.status, "PASS");
});

test("CLI holds a successful ship on failed import without copying diagnostics", () => {
  const group = fixture();
  Object.assign(group.days[0], { shipExit: 0, runtimeState: "failed", detail: "PRIVATE_MARKER" });
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("./report.mjs", import.meta.url))],
    { input: JSON.stringify([group]), encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout)[0].alerts, ["importFailed"]);
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_MARKER/);
});

test("missing evidence holds, safety incidents stop even at low volume", () => {
  const group = fixture();
  group.days.length = 1;
  assert.deepEqual(report([group])[0].alerts, ["coverage"]);
  group.days[0].committedLosses = 1;
  assert.equal(report([group])[0].status, "STOP");
  group.days[0].restoredWithin10s = 6;
  assert.throws(() => report([group]));
});

test("exact pilot minima and 99% startup pass, missing days hold", () => {
  const group = fixture();
  for (const day of group.days.slice(5)) {
    day.cold = day.warm = [];
  }
  group.days[0].cold = [[10000, 9], [null, 1]];
  group.days[0].forcedReconnects = group.days[0].restoredWithin10s = 0;
  assert.equal(report([group])[0].status, "PASS");
  group.days[6].date = "2026-01-08";
  assert.deepEqual(report([group])[0].alerts, ["coverage"]);
});
