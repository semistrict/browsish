import assert from "node:assert/strict";
import test from "node:test";
import {
  formatSessionConflictCopy,
  getOrCreateViewerId,
  parseSessionConflictReason,
  readSessionModeParam,
  withSessionModeParam,
  withViewerSessionParams,
} from "../src/session_conflict.ts";
import { PauseGate } from "../src/pause_gate.ts";

test("parseSessionConflictReason parses count and viewport dimensions", () => {
  assert.deepEqual(
    parseSessionConflictReason("browsish:session-conflict;count=1;vp=1440x900"),
    { otherCount: 1, otherViewport: "1440×900" },
  );
  assert.deepEqual(
    parseSessionConflictReason("browsish:session-conflict;count=3"),
    { otherCount: 3, otherViewport: null },
  );
  assert.deepEqual(parseSessionConflictReason(""), {
    otherCount: 1,
    otherViewport: null,
  });
});

test("formatSessionConflictCopy mentions single vs multiple devices and viewport when known", () => {
  const single = formatSessionConflictCopy({ otherCount: 1, otherViewport: "1440×900" });
  assert.match(single.title, /another device/i);
  assert.match(single.body, /1440×900/);
  assert.match(single.body, /Take over/i);
  assert.match(single.body, /sharing session/i);

  const multi = formatSessionConflictCopy({ otherCount: 2, otherViewport: null });
  assert.match(multi.title, /other devices/i);
  assert.match(multi.body, /2 other devices/);
});

test("withViewerSessionParams and withSessionModeParam preserve existing params", () => {
  const url = withViewerSessionParams("wss://example.com/i/tok/ws?tab=2", "viewer-abc12345", "ask");
  assert.equal(url, "wss://example.com/i/tok/ws?tab=2&viewer_id=viewer-abc12345&session=ask");
  assert.equal(readSessionModeParam(url), "ask");

  const takeover = withSessionModeParam(url, "takeover");
  assert.equal(
    takeover,
    "wss://example.com/i/tok/ws?tab=2&viewer_id=viewer-abc12345&session=takeover",
  );
  assert.equal(readSessionModeParam(takeover), "takeover");

  const cleared = withSessionModeParam(takeover, null);
  assert.equal(cleared, "wss://example.com/i/tok/ws?tab=2&viewer_id=viewer-abc12345");
  assert.equal(readSessionModeParam(cleared), null);
});

test("getOrCreateViewerId persists across calls in the same tab storage", () => {
  const map = new Map();
  const storage = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
  const first = getOrCreateViewerId(storage);
  const second = getOrCreateViewerId(storage);
  assert.equal(first, second);
  assert.ok(first.length >= 8);
});

test("PauseGate keeps taken_over and session_conflict paused across tab hide/show cycles", () => {
  const states = [];
  const gate = new PauseGate((paused) => states.push(paused));

  gate.set("taken_over", true);
  assert.deepEqual(states, [true]);

  // Tab hidden and shown again while taken_over holds: must NOT auto-resume!
  gate.set("hidden", true);
  gate.set("hidden", false);
  assert.deepEqual(states, [true]);
  assert.equal(gate.paused(), true);

  // Explicit user choice clears taken_over and resumes.
  gate.set("taken_over", false);
  assert.deepEqual(states, [true, false]);
  assert.equal(gate.paused(), false);

  // Same guarantee for session_conflict.
  gate.set("session_conflict", true);
  gate.set("hidden", true);
  gate.set("hidden", false);
  assert.equal(gate.paused(), true);
  gate.set("session_conflict", false);
  assert.equal(gate.paused(), false);
});
