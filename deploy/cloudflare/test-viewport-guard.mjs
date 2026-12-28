import assert from "node:assert/strict";
import test from "node:test";
import {
  encodeViewportResizeFrame,
  isSignificantlyDifferentViewport,
  parseViewportFrame,
  readOnlyFilter,
  RESIZE_SUGGESTION_COOLDOWN_MS,
  RwViewportTracker,
  shimSoftwareCanvasFallback,
  shouldSuggestDeviceResize,
} from "@browsish/control-plane/viewport_guard";

function buildClientHello(w, h, dpr, name = "test") {
  const nameBytes = new TextEncoder().encode(name);
  const payloadLen = 12 + 2 + nameBytes.length;
  const out = new Uint8Array(10 + payloadLen);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, 0x4256, true);
  out[2] = 1;
  out[3] = 0x80;
  dv.setUint16(4, 0, true);
  dv.setUint32(6, payloadLen, true);
  dv.setFloat32(10, w, true);
  dv.setFloat32(14, h, true);
  dv.setFloat32(18, dpr, true);
  dv.setUint16(22, nameBytes.length, true);
  out.set(nameBytes, 24);
  return out;
}

test("parseViewportFrame decodes ClientHello and ViewportResize round-trip", () => {
  const hello = buildClientHello(1440, 820, 2, "browsish-web");
  assert.deepEqual(parseViewportFrame(hello), { w: 1440, h: 820, dpr: 2 });

  const resize = encodeViewportResizeFrame({ w: 1280, h: 720, dpr: 1.5 });
  assert.deepEqual(parseViewportFrame(resize), { w: 1280, h: 720, dpr: 1.5 });

  // Non-viewport frames return null.
  const other = new Uint8Array(resize);
  other[3] = 0x85;
  assert.equal(parseViewportFrame(other), null);
});

test("RwViewportTracker restores remaining desktop viewport when mobile viewer disconnects", () => {
  const tracker = new RwViewportTracker();
  const desktop = tracker.register("desktop-ws");
  const mobile = tracker.register("mobile-ws");

  assert.equal(
    tracker.recordViewport(desktop, { w: 1440, h: 820, dpr: 2 }, 1000).selfNestedLoop,
    false,
  );
  assert.equal(
    tracker.recordViewport(mobile, { w: 390, h: 640, dpr: 3 }, 1100).selfNestedLoop,
    false,
  );

  const restored = tracker.unregister(mobile);
  assert.deepEqual(restored, {
    vp: { w: 1440, h: 820, dpr: 2 },
    handle: "desktop-ws",
  });

  // Last client disconnecting has no remaining target to restore.
  assert.equal(tracker.unregister(desktop), null);
});

test("RwViewportTracker catches constant-step self-nesting shrink cascade and restores outer viewer", () => {
  const tracker = new RwViewportTracker();
  const outer = tracker.register("outer-ws");
  const inner = tracker.register("inner-ws");

  tracker.recordViewport(outer, { w: 1440, h: 800, dpr: 2 }, 1000);

  // Inner connects 78px shorter and cascades down by 78px per round-trip.
  assert.equal(
    tracker.recordViewport(inner, { w: 1440, h: 722, dpr: 2 }, 1100).selfNestedLoop,
    false,
  );
  assert.equal(
    tracker.recordViewport(inner, { w: 1440, h: 644, dpr: 2 }, 1180).selfNestedLoop,
    false,
  );
  assert.equal(
    tracker.recordViewport(inner, { w: 1440, h: 566, dpr: 2 }, 1260).selfNestedLoop,
    false,
  );
  const cascade = tracker.recordViewport(inner, { w: 1440, h: 488, dpr: 2 }, 1340);
  assert.equal(cascade.selfNestedLoop, true);
  assert.deepEqual(cascade.restoreTarget, {
    vp: { w: 1440, h: 800, dpr: 2 },
    handle: "outer-ws",
  });
});

test("RwViewportTracker allows normal window resizing even with two connected viewers", () => {
  const tracker = new RwViewportTracker();
  const a = tracker.register("a");
  const b = tracker.register("b");

  tracker.recordViewport(a, { w: 1440, h: 800, dpr: 2 }, 1000);
  // Smooth human drag (small varying deltas or width changes) never triggers.
  assert.equal(tracker.recordViewport(b, { w: 1200, h: 780, dpr: 2 }, 1100).selfNestedLoop, false);
  assert.equal(tracker.recordViewport(b, { w: 1200, h: 760, dpr: 2 }, 1150).selfNestedLoop, false);
  assert.equal(tracker.recordViewport(b, { w: 1200, h: 725, dpr: 2 }, 1200).selfNestedLoop, false);
  assert.equal(tracker.recordViewport(b, { w: 1200, h: 680, dpr: 2 }, 1250).selfNestedLoop, false);
});

test("shimSoftwareCanvasFallback patches pre-fix makeSurface and skips already-updated bundles", () => {
  const preFix =
    'class R{static makeSurface(t,i){const l=t.MakeWebGLCanvasSurface(i);return{surface:l,backend:"WebGL2"}}}';
  const patched = shimSoftwareCanvasFallback(preFix);
  assert.notEqual(patched, preFix);
  assert.match(patched, /if\(globalThis\.__browsishForceSW\)/);
  // Idempotent on already-patched or native bundles.
  assert.equal(shimSoftwareCanvasFallback(patched), patched);
  const nativeBundle = "class R{static makeSurface(t,i,forceSoftware){return null}}";
  assert.equal(shimSoftwareCanvasFallback(nativeBundle), nativeBundle);
});

test("isSignificantlyDifferentViewport distinguishes phone vs desktop but ignores minor jitter", () => {
  assert.equal(
    isSignificantlyDifferentViewport({ w: 1440, h: 900 }, { w: 390, h: 844 }),
    true,
  );
  assert.equal(
    isSignificantlyDifferentViewport({ w: 390, h: 844 }, { w: 1440, h: 900 }),
    true,
  );
  assert.equal(
    isSignificantlyDifferentViewport({ w: 1440, h: 900 }, { w: 1380, h: 860 }),
    false,
  );
  assert.equal(
    isSignificantlyDifferentViewport({ w: 390, h: 844 }, { w: 393, h: 780 }),
    false,
  );
});

test("shouldSuggestDeviceResize enforces 10-minute anti-bounce cooldown", () => {
  const t0 = 1_700_000_000_000;
  const desktop = { w: 1440, h: 900, dpr: 2, lastSizeChangeAt: t0 };
  const phone = { w: 390, h: 844 };

  // Within 10 minutes of last resize: do NOT nag while bouncing between devices.
  assert.equal(
    shouldSuggestDeviceResize({
      currentBrowserVp: desktop,
      deviceVp: phone,
      nowMs: t0 + 5 * 60 * 1000,
    }),
    false,
  );
  assert.equal(
    shouldSuggestDeviceResize({
      currentBrowserVp: desktop,
      deviceVp: phone,
      nowMs: t0 + RESIZE_SUGGESTION_COOLDOWN_MS - 1,
    }),
    false,
  );

  // At or after 10 minutes: suggest resizing to the current device.
  assert.equal(
    shouldSuggestDeviceResize({
      currentBrowserVp: desktop,
      deviceVp: phone,
      nowMs: t0 + RESIZE_SUGGESTION_COOLDOWN_MS,
    }),
    true,
  );

  // Same-size device never triggers even after cooldown.
  assert.equal(
    shouldSuggestDeviceResize({
      currentBrowserVp: desktop,
      deviceVp: { w: 1400, h: 880 },
      nowMs: t0 + 20 * 60 * 1000,
    }),
    false,
  );
});

test("RwViewportTracker computes shared envelope viewport across up to 4 seats", () => {
  const tracker = new RwViewportTracker();
  const p1 = tracker.register("ws-1");
  const p2 = tracker.register("ws-2");
  const p3 = tracker.register("ws-3");
  const p4 = tracker.register("ws-4");
  const p5 = tracker.register("ws-5");

  tracker.recordViewport(p1, { w: 1440, h: 900, dpr: 2 }, 1000);
  tracker.recordViewport(p2, { w: 1280, h: 1080, dpr: 1 }, 1100);
  assert.deepEqual(tracker.envelopeViewport(), { w: 1440, h: 1080, dpr: 2 });

  tracker.recordViewport(p3, { w: 1920, h: 800, dpr: 1 }, 1200);
  tracker.recordViewport(p4, { w: 390, h: 844, dpr: 3 }, 1300);
  // 5th client exceeds 4 seats and does not expand the envelope while unseated.
  tracker.recordViewport(p5, { w: 3840, h: 2160, dpr: 2 }, 1400);
  assert.deepEqual(tracker.envelopeViewport(), { w: 1920, h: 1080, dpr: 3 });

  // When P3 leaves, P5 moves into the 4-seat window and joins the envelope.
  assert.equal(tracker.unregister(p3), null);
  assert.deepEqual(tracker.envelopeViewport(), { w: 3840, h: 2160, dpr: 3 });
});

test("a spectator can report bandwidth after hello without sending controls", () => {
  const filter = readOnlyFilter();
  const feedback = new Uint8Array(23);
  feedback.set([0x56, 0x42, 1, 0x8f, 0, 0, 13]);
  new DataView(feedback.buffer).setUint32(10, 2000, true);
  feedback[14] = 15;
  assert.equal(filter(feedback), null);
  const hello = buildClientHello(1024, 768, 1);
  assert.equal(filter(hello), hello);
  assert.equal(filter(hello), null);
  assert.equal(filter(encodeViewportResizeFrame({ w: 100, h: 200, dpr: 1 })), null);
  const report = filter(feedback);
  assert.equal(new DataView(report.buffer).getUint32(10, true), 2000);
  assert.equal(report[14], 0);
  assert.equal(filter(feedback.subarray(0, 22)), null);
  feedback[4] = 1;
  assert.equal(filter(feedback), null);
  feedback[4] = 0;
  feedback[22] = 1;
  assert.equal(filter(feedback), null);
});
