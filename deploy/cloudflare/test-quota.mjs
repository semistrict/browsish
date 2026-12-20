import assert from "node:assert/strict";
import {
  computeBillableDeltaMs,
  formatRemainingDuration,
  isPrivilegedQuotaUser,
  parseNewUserLimitMinutes,
  resolveInitialQuotaTier,
  summarizeQuota,
} from "@browsish/control-plane/quota";

// 1. Env parsing
assert.equal(parseNewUserLimitMinutes(undefined), 10);
assert.equal(parseNewUserLimitMinutes(""), 10);
assert.equal(parseNewUserLimitMinutes("10"), 10);
assert.equal(parseNewUserLimitMinutes("0"), 0);
assert.equal(parseNewUserLimitMinutes("bad"), 10);

// 2. Privileged users (admins & unlimited roles/permissions)
assert.equal(isPrivilegedQuotaUser({ isAdmin: true }), true);
assert.equal(isPrivilegedQuotaUser({ isAdmin: false, roles: ["unlimited"] }), true);
assert.equal(isPrivilegedQuotaUser({ isAdmin: false, permissions: ["unlimited"] }), true);
assert.equal(isPrivilegedQuotaUser({ isAdmin: false, roles: ["member"], permissions: [] }), false);

// 3. Initial tier resolution (grandfathering existing users vs 10m trial for new signups)
assert.deepEqual(
  resolveInitialQuotaTier({
    isPrivileged: false,
    existingInstanceCount: 0,
    newUserLimitMinutes: 10,
  }),
  { tier: "trial", limitMs: 600_000 },
);
assert.deepEqual(
  resolveInitialQuotaTier({
    isPrivileged: false,
    existingInstanceCount: 2,
    newUserLimitMinutes: 10,
  }),
  { tier: "unlimited", limitMs: null },
);
assert.deepEqual(
  resolveInitialQuotaTier({
    isPrivileged: true,
    existingInstanceCount: 0,
    newUserLimitMinutes: 10,
  }),
  { tier: "unlimited", limitMs: null },
);

// 4. Active lease billing and exhaustion at 10m
const t0 = 1_700_000_000_000;
assert.equal(computeBillableDeltaMs(t0, t0 + 30_000), 30_000);
assert.equal(computeBillableDeltaMs(t0, t0 + 3_600_000), 5 * 60_000); // capped at 5m per gap

const mid = summarizeQuota({
  tier: "trial",
  limitMs: 600_000,
  storedUsedMs: 120_000,
  activeLeases: [{ instance_id: "i1", started_at: t0, last_billed_at: t0 }],
  nowMs: t0 + 30_000,
});
assert.equal(mid.usedMs, 150_000);
assert.equal(mid.remainingMs, 450_000);
assert.equal(mid.exhausted, false);

const done = summarizeQuota({
  tier: "trial",
  limitMs: 600_000,
  storedUsedMs: 580_000,
  activeLeases: [{ instance_id: "i1", started_at: t0, last_billed_at: t0 }],
  nowMs: t0 + 30_000,
});
assert.equal(done.remainingMs, 0);
assert.equal(done.exhausted, true);

// 5. Formatting
assert.equal(formatRemainingDuration(600_000), "10m");
assert.equal(formatRemainingDuration(522_000), "8m 42s");
assert.equal(formatRemainingDuration(15_000), "15s");

console.log("ALL Trial Quota tests passed!");
