import assert from "node:assert/strict";
import test from "node:test";
import {
  OwnerSessionTracker,
  formatSessionConflictReason,
  parseSessionJoinMode,
  safeCloseCode,
  sanitizeViewerId,
  WS_CLOSE_SESSION_CONFLICT,
  WS_CLOSE_SESSION_TAKEN_OVER,
} from "@browsish/control-plane/session_guard";

test("a proxy can close on viewer loss and preserve application close codes", () => {
  for (const code of [0, 1000, 1005, 1006, 1015]) assert.equal(safeCloseCode(code), 1000);
  for (const code of [WS_CLOSE_SESSION_CONFLICT, WS_CLOSE_SESSION_TAKEN_OVER]) {
    assert.equal(safeCloseCode(code), code);
  }
});

test("parseSessionJoinMode parses ask/takeover/share and defaults legacy callers to share", () => {
  assert.equal(parseSessionJoinMode("ask"), "ask");
  assert.equal(parseSessionJoinMode("takeover"), "takeover");
  assert.equal(parseSessionJoinMode("share"), "share");
  assert.equal(parseSessionJoinMode(null), "share");
  assert.equal(parseSessionJoinMode(""), "share");
  assert.equal(parseSessionJoinMode("unknown"), "share");
});

test("sanitizeViewerId accepts valid IDs and rejects invalid ones", () => {
  assert.equal(sanitizeViewerId("dev-alpha-1234"), "dev-alpha-1234");
  assert.equal(sanitizeViewerId("short"), null);
  assert.equal(sanitizeViewerId("bad space id"), null);
  assert.equal(sanitizeViewerId(null), null);
});

test("OwnerSessionTracker detects conflicts for same user on a different device and allows same-tab reloads", () => {
  const tracker = new OwnerSessionTracker();

  const d1 = tracker.admit({
    viewerId: "viewer-device-1",
    viewerSub: "usr_ramon",
    mode: "ask",
    handle: "sock-1",
  });
  assert.equal(d1.admitted, true);
  tracker.updateViewport(d1.id, { w: 1440, h: 900, dpr: 2 });

  // Second device of same user with mode=ask is rejected with conflict metadata.
  const conflict = tracker.admit({
    viewerId: "viewer-device-2",
    viewerSub: "usr_ramon",
    mode: "ask",
    handle: "sock-2",
  });
  assert.equal(conflict.admitted, false);
  assert.equal(conflict.conflict.otherCount, 1);
  assert.deepEqual(conflict.conflict.otherViewport, { w: 1440, h: 900 });
  assert.equal(
    conflict.conflict.reason,
    formatSessionConflictReason(1, { w: 1440, h: 900 }),
  );
  assert.equal(tracker.size(), 1);

  // Same tab reload (same viewerId) silently replaces stale socket without prompting.
  const reload = tracker.admit({
    viewerId: "viewer-device-1",
    viewerSub: "usr_ramon",
    mode: "ask",
    handle: "sock-1-reload",
  });
  assert.equal(reload.admitted, true);
  assert.deepEqual(reload.replaced, ["sock-1"]);
  assert.deepEqual(reload.takenOver, []);
  assert.equal(tracker.size(), 1);
});

test("OwnerSessionTracker takeover evicts only same-user devices and share keeps both", () => {
  const tracker = new OwnerSessionTracker();

  const alice1 = tracker.admit({
    viewerId: "alice-laptop",
    viewerSub: "usr_alice",
    mode: "ask",
    handle: "alice-1",
  });
  assert.equal(alice1.admitted, true);

  // Different signed-in user never conflicts even under mode=ask.
  const bob1 = tracker.admit({
    viewerId: "bob-laptop-1",
    viewerSub: "usr_bob",
    mode: "ask",
    handle: "bob-1",
  });
  assert.equal(bob1.admitted, true);
  assert.equal(tracker.size(), 2);

  // Alice chooses takeover on phone -> evicts alice-1, keeps bob-1.
  const alicePhone = tracker.admit({
    viewerId: "alice-phone1",
    viewerSub: "usr_alice",
    mode: "takeover",
    handle: "alice-2",
  });
  assert.equal(alicePhone.admitted, true);
  assert.deepEqual(alicePhone.takenOver, ["alice-1"]);
  assert.deepEqual(alicePhone.replaced, []);
  assert.equal(tracker.size(), 2);

  // Alice chooses share on tablet -> keeps alice-2 and bob-1.
  const aliceTablet = tracker.admit({
    viewerId: "alice-tablet",
    viewerSub: "usr_alice",
    mode: "share",
    handle: "alice-3",
  });
  assert.equal(aliceTablet.admitted, true);
  assert.deepEqual(aliceTablet.takenOver, []);
  assert.equal(tracker.size(), 3);

  // Unregistering leaves remaining sessions intact.
  tracker.unregister(alicePhone.id);
  tracker.unregister(aliceTablet.id);
  assert.equal(tracker.size(), 1);
  assert.equal(
    tracker.checkConflict({ viewerId: "alice-newdev", viewerSub: "usr_alice" }),
    null,
  );
  assert.equal(WS_CLOSE_SESSION_CONFLICT, 4013);
  assert.equal(WS_CLOSE_SESSION_TAKEN_OVER, 4014);
});
