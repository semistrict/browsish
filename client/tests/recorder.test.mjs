// Flight recorder: the rolling recording a live core keeps, its file format, and replaying it.

import assert from "node:assert/strict";
import test from "node:test";

import { FlightRecorder } from "../src/recorder/flight_recorder.ts";
import { ResourceMirror } from "../src/recorder/mirror.ts";
import { decodeRecording, encodeRecording } from "../src/recorder/recording.ts";
import { compareFramePrints, Replayer } from "../src/replay/replayer.ts";

/** A BVS-shaped frame: only its identity and size matter to the recorder. */
function frame(label, size = 16) {
  const buf = new ArrayBuffer(size);
  new TextEncoder().encodeInto(label, new Uint8Array(buf));
  return buf;
}
const label = (buf) => new TextDecoder().decode(new Uint8Array(buf)).replace(/\0+$/, "");

/** A clock and display-frame pump the test drives by hand. */
function manualTime() {
  let now = 0;
  let pending = null;
  return {
    clock: () => now,
    advance: (ms) => {
      now += ms;
    },
    requestFrame: (cb) => {
      pending = cb;
      return 1;
    },
    cancelFrame: () => {
      pending = null;
    },
    /** Runs one display frame `ms` after the last. */
    frame(ms = 16) {
      now += ms;
      const cb = pending;
      pending = null;
      cb?.(now);
    },
  };
}

const META = {
  mode: "OffscreenWorker",
  backend: "WebGL2",
  nativeImageDecode: true,
  forceSoftware: false,
  userAgent: "test",
};

test("a recording round-trips through its file format, sharing repeated buffers", () => {
  const shared = frame("scene");
  const rec = {
    meta: { version: 1, exportedAtMs: 1, exportedAtPerfMs: 2, ...META },
    keyframe: {
      t: 10,
      frames: [frame("font"), shared],
      state: { inputSeq: 12345678901234567890n, viewport: { w: 1, h: 2, dpr: 3 } },
      nextOp: 7,
    },
    log: [
      { t: 11, kind: "input", input: { kind: "server", frame: shared } },
      { t: 12, kind: "draw", print: { frameSeq: 4, scrollX: 0, scrollY: 1.5, cameraY: 0 }, budgets: [2] },
      { t: 13, kind: "async", op: 7, ok: false },
    ],
  };
  const bytes = encodeRecording(rec);
  const back = decodeRecording(bytes);
  assert.equal(back.keyframe.state.inputSeq, 12345678901234567890n);
  assert.deepEqual(back.keyframe.frames.map(label), ["font", "scene"]);
  assert.equal(back.log[0].input.frame, back.keyframe.frames[1], "one blob for one buffer");
  assert.deepEqual(back.log.slice(1), rec.log.slice(1));
  assert.throws(() => decodeRecording(bytes.subarray(0, 20)));
});

test("the mirror keeps the frames that rebuild the viewer's state, in apply order", () => {
  const m = new ResourceMirror();
  const see = (msg, name) => m.observe(msg, frame(name));
  see({ kind: "SceneFrame" }, "scene-1");
  see({ kind: "DefineDisplayList", displayListId: 0x4000n }, "layer");
  see({ kind: "DefineDisplayList", displayListId: 0x5000n }, "shader");
  see({ kind: "DefineFont", fontId: 1n }, "font");
  see({ kind: "DefineImage", imageId: 2n }, "img-old");
  see({ kind: "DefineImage", imageId: 2n }, "img-new");
  see({ kind: "DefineImage", imageId: 3n }, "img-evicted");
  see({ kind: "EvictResources", fonts: [], images: [3n], displayLists: [] }, "evict");
  see({ kind: "UpdateExternalTexture", surfaceId: 9n, codec: 5, isKeyframe: false }, "orphan");
  see({ kind: "UpdateExternalTexture", surfaceId: 9n, codec: 5, isKeyframe: true }, "kf");
  see({ kind: "UpdateExternalTexture", surfaceId: 9n, codec: 5, isKeyframe: false }, "delta");
  see({ kind: "SceneFrame" }, "scene-2");
  see({ kind: "AudioChunk" }, "audio");
  assert.deepEqual(m.frames().map(label), [
    "font",
    "img-new",
    "shader",
    "layer",
    "kf",
    "delta",
    "scene-2",
  ]);
  assert.equal(m.bytes, 7 * 16);
});

const STATE = { viewport: { w: 1, h: 1, dpr: 1 }, inputSeq: 0n, lastActiveTabId: 0 };

/** A core that only feeds the recorder server frames (images, by id). */
function attachCore(rec, settled = () => true) {
  rec.attach({ state: () => STATE, settled });
  rec.frames(() => null);
  let nextImage = 1n;
  return {
    receive(name, size = 16, imageId = nextImage++) {
      const buf = frame(name, size);
      rec.record({ kind: "server", frame: buf }, { kind: "DefineImage", imageId });
    },
  };
}

test("the recorder keeps one to two keyframe intervals and exports from the oldest", () => {
  const time = manualTime();
  const rec = new FlightRecorder({ ...time, keyframeIntervalMs: 100, maxBytes: 1 << 20 });
  const core = attachCore(rec);
  assert.equal(rec.unavailable, "nothing recorded yet");
  time.frame(); // keyframe 1 at t=16
  core.receive("a");
  for (let i = 0; i < 7; i++) time.frame(); // t=128: keyframe 2
  core.receive("bb");
  for (let i = 0; i < 7; i++) time.frame(); // t=240: keyframe 3 drops keyframe 1
  core.receive("ccc");

  const out = rec.export(META);
  assert.equal(out.keyframe.t, 128);
  const servers = out.log.filter((e) => e.kind === "input").map((e) => label(e.input.frame));
  assert.deepEqual(servers, ["bb", "ccc"]);
  assert.deepEqual(out.keyframe.frames.map(label), ["a"], "the keyframe holds what came before");
  assert.equal(out.keyframe.settled, true);
  assert.equal(out.log[0].kind, "input", "a keyframe is cut after its frame is drawn");
});

test("the recorder waits for the core to settle before cutting a keyframe, but not forever", () => {
  const time = manualTime();
  const rec = new FlightRecorder({ ...time, keyframeIntervalMs: 100, maxBytes: 1 << 20 });
  let settled = false;
  attachCore(rec, () => settled);
  const until = (t) => {
    while (time.clock() < t) time.frame();
  };
  until(32); // due since t=16, not settled
  assert.equal(rec.unavailable, "nothing recorded yet");
  settled = true;
  time.frame(); // t=48: settled, cut
  assert.equal(rec.export(META).keyframe.t, 48);
  settled = false;
  until(256); // due again from t=160; still waiting
  assert.equal(rec.export(META).keyframe.t, 48);
  until(272); // waited a whole interval: cut anyway, marked unsettled
  settled = true;
  until(384); // a settled third keyframe drops the first
  const out = rec.export(META);
  assert.equal(out.keyframe.t, 272);
  assert.equal(out.keyframe.settled, false);
});

test("the recorder measures what it costs per frame and keyframe, and what it holds", () => {
  const time = manualTime();
  let readings = 0;
  // Every reading is 0.01 ms after the one before: each timed piece of work costs 0.01 ms.
  const measure = () => ++readings * 0.01;
  const rec = new FlightRecorder({ ...time, measure, keyframeIntervalMs: 100, maxBytes: 1 << 20 });
  const core = attachCore(rec);
  for (let i = 0; i < 70; i++) {
    core.receive(`f${i}`, 10, 1n);
    time.frame(); // logging the input and the frame: 0.02 ms
  }
  const s = rec.stats();
  const close = (a, b) => Math.abs(a - b) < 1e-9;
  assert.ok(close(s.peakFrameMs, 0.02), `peak ${s.peakFrameMs}`);
  assert.ok(s.msPerFrame > 0.019 && s.msPerFrame <= 0.02 + 1e-9, `per frame ${s.msPerFrame}`);
  assert.ok(close(s.lastKeyframeMs, 0.01) && close(s.peakKeyframeMs, 0.01), "keyframes apart");
  assert.equal(s.resourceBytes, 10, "the page's one image");
  assert.ok(s.heldBytes >= 10 && s.heldBytes <= 70 * 10, `held ${s.heldBytes}`);
  assert.ok(s.spanMs >= 100 && s.spanMs < 240, `span ${s.spanMs}`);
  assert.equal(s.maxBytes, 1 << 20);
  assert.equal(s.unavailable, null);

  const off = new FlightRecorder({ ...manualTime(), measure, record: false });
  assert.equal(off.stats(), null, "a view that does not record measures nothing");
});

test("typed text never enters a recording", () => {
  const time = manualTime();
  const rec = new FlightRecorder({ ...time, keyframeIntervalMs: 100, maxBytes: 1 << 20 });
  attachCore(rec);
  time.frame();
  rec.record({ kind: "command", name: "key", args: [0, 0, "KeyS", "s", "s"] });
  rec.record({ kind: "command", name: "clipboardPaste", args: ["hunter2"] });
  rec.record({ kind: "command", name: "wheel", args: [10, 20, 0, 40] });
  const commands = rec.export(META).log.filter((e) => e.kind === "input").map((e) => e.input.args);
  assert.deepEqual(commands, [[0, 0, "", "", ""], [""], [10, 20, 0, 40]]);
});

test("a frame held by the mirror, a keyframe and the log counts once", () => {
  const time = manualTime();
  const rec = new FlightRecorder({ ...time, keyframeIntervalMs: 100, maxBytes: 1000 });
  const core = attachCore(rec);
  time.frame();
  core.receive("a", 400, 1n); // in the mirror and the log
  for (let i = 0; i < 7; i++) time.frame(); // and now a keyframe: still 400 bytes, not 1200
  core.receive("b", 400, 2n);
  assert.equal(rec.unavailable, null, "800 bytes held, under the limit");
  assert.equal(rec.export(META).keyframe.t, 16);
});

test("the recorder drops old intervals to stay under its limit", () => {
  const time = manualTime();
  const rec = new FlightRecorder({ ...time, keyframeIntervalMs: 100, maxBytes: 1000 });
  const core = attachCore(rec);
  time.frame(); // keyframe at t=16
  core.receive("a1", 300, 1n);
  core.receive("a2", 300, 1n); // replaces a1, which only the log still holds
  for (let i = 0; i < 7; i++) time.frame(); // keyframe at t=128 holds a2
  core.receive("b", 300, 1n);
  core.receive("c", 300, 1n); // a1, a2, b, c held: 1200 > 1000, so the interval before t=128 goes
  const out = rec.export(META);
  assert.equal(out.keyframe.t, 128);
  assert.deepEqual(out.keyframe.frames.map(label), ["a2"]);
  assert.deepEqual(out.log.filter((e) => e.kind === "input").map((e) => label(e.input.frame)), ["b", "c"]);
});

test("the recorder starts over when one interval outgrows its limit", () => {
  const time = manualTime();
  const rec = new FlightRecorder({ ...time, keyframeIntervalMs: 100, maxBytes: 1000 });
  const core = attachCore(rec);
  time.frame();
  for (const name of ["a", "b", "c", "d"]) core.receive(name, 300, 1n); // 1200 in one interval
  assert.equal(rec.unavailable, "nothing recorded yet");
  time.frame();
  const out = rec.export(META);
  assert.deepEqual(out.keyframe.frames.map(label), ["d"]);
});

test("the recorder stops for good when the page's resources pass half its limit", () => {
  const time = manualTime();
  const rec = new FlightRecorder({ ...time, keyframeIntervalMs: 100, maxBytes: 1000 });
  const core = attachCore(rec);
  time.frame();
  core.receive("small", 600); // half the limit, but under it: recorded
  assert.equal(rec.unavailable, null);
  core.receive("big", 1100);
  assert.match(rec.unavailable, /resources/);
  assert.throws(() => rec.export(META));
  time.frame();
  assert.match(rec.unavailable, /resources/);
});

/**
 * A toy render core on a host: it decodes "images" asynchronously and compiles queued work
 * under a time budget, and writes down everything it does and when. Replaying its recording
 * must reproduce the same trace.
 */
function toyCore(host, advanceClock = () => {}) {
  const trace = [];
  const queue = [];
  let seq = 0;
  host.frames((now) => {
    const budget = host.budget(4);
    let done = 0;
    while (queue.length > 0 && budget.more(done)) {
      advanceClock(3); // each item takes 3 ms
      trace.push(`compile ${queue.shift()} @${now}`);
      done += 1;
    }
    budget.end(done);
    seq += 1;
    return { frameSeq: seq, scrollX: 0, scrollY: queue.length, cameraY: 0 };
  });
  return {
    trace,
    apply(input) {
      const name = label(input.frame);
      trace.push(`in ${name} @${host.now()}`);
      if (name.startsWith("img")) {
        const delay = name.length * 3;
        host.settle(
          new Promise((r) => setTimeout(() => r(name.toUpperCase()), delay)),
          (v) => trace.push(`decoded ${v} @${host.now()}`),
        );
      } else {
        queue.push(name);
      }
    },
    input(input) {
      this.apply(input);
    },
    compilePending() {},
    drainVideo: async () => {},
    state: () => ({ seq, queue: [...queue] }),
    restoreState(state) {
      seq = state.seq;
      queue.splice(0, queue.length, ...state.queue);
    },
    framePrint: () => null,
    snapshotPng: () => null,
    dispose() {},
  };
}

test("a replay runs the recorded core's steps in the same order at the same times", async () => {
  const time = manualTime();
  const rec = new FlightRecorder({ ...time, keyframeIntervalMs: 10_000, maxBytes: 1 << 20 });
  const live = toyCore(rec, time.advance);
  rec.attach({ state: () => live.state(), settled: () => true });
  const take = (name) => {
    const input = { kind: "server", frame: frame(name) };
    rec.record(input);
    live.apply(input);
  };
  time.frame(); // keyframe
  take("dl-1");
  take("dl-2");
  take("img-long-name");
  take("img");
  take("dl-3");
  time.frame();
  await new Promise((r) => setTimeout(r, 60)); // both decodes land, shortest first
  time.frame();
  time.frame();

  const recording = decodeRecording(encodeRecording(rec.export(META)));
  let replayed;
  const replayer = await Replayer.open(recording, async (host) => (replayed = toyCore(host)));
  await replayer.seek(recording.log.length);
  assert.deepEqual(replayer.getDivergences(), []);
  assert.deepEqual(replayed.trace, live.trace);
  const decoded = (v) => live.trace.findIndex((l) => l.startsWith(`decoded ${v} @`));
  assert.ok(decoded("IMG") >= 0 && decoded("IMG") < decoded("IMG-LONG-NAME"), live.trace.join("\n"));
  assert.equal(replayer.drawIndex, replayer.draws.length - 1);

  // Seeking back restarts from the keyframe and lands on the same state.
  await replayer.seekDraw(0); // before the decodes and the last compile
  const midTrace = [...replayed.trace];
  await replayer.seek(recording.log.length);
  assert.deepEqual(replayed.trace, live.trace);
  assert.ok(midTrace.length < live.trace.length);
});

test("a replay from an unsettled keyframe may draw a scene again at other times", async () => {
  const shown = { frameSeq: 7, scrollX: 0, scrollY: 120, cameraY: 0 };
  /** What differs when the live core drew `live` and the replay, which shows `shown`, `replayed`. */
  const divergences = async (settled, live, replayed) => {
    const recording = {
      meta: META,
      keyframe: { t: 0, frames: [], state: {}, nextOp: 1, settled },
      log: live.map((print, i) => ({ t: 16 * i, kind: "draw", print })),
    };
    const draws = [...replayed];
    const replayer = await Replayer.open(recording, async (host) => {
      host.frames(() => draws.shift());
      return { compilePending() {}, drainVideo: async () => {}, restoreState() {}, framePrint: () => shown };
    });
    await replayer.seek(live.length);
    return replayer.getDivergences().map((d) => d.what);
  };
  assert.deepEqual(await divergences(false, [shown, shown], [shown, null]), []);
  assert.deepEqual(await divergences(false, [null, shown, null], [shown, null, shown]), []);
  assert.deepEqual(await divergences(true, [shown, shown], [shown, null]), ["did not draw scene 7"]);
  assert.deepEqual(await divergences(true, [shown, null], [shown, shown]), [
    "drew scene 7, which the live core did not draw",
  ]);
  const other = { ...shown, frameSeq: 8 };
  assert.deepEqual(await divergences(false, [other, null], [shown, null]), [
    "drew scene 7 instead of 8",
    "drew scene 7 instead of 8",
  ]);
});

test("a replayed frame differs when it drew another scene, scroll or multiplayer camera", () => {
  const print = { frameSeq: 7, scrollX: 0, scrollY: 120, cameraY: 300 };
  assert.equal(compareFramePrints(print, { ...print }), null);
  assert.equal(compareFramePrints(print, { ...print, scrollY: 120.4 }), null, "within rounding");
  assert.match(compareFramePrints(print, { ...print, frameSeq: 8 }), /drew scene 8 instead of 7/);
  assert.match(compareFramePrints(print, { ...print, scrollY: 140 }), /scrolled to \(0\.0, 140\.0\)/);
  assert.match(compareFramePrints(print, { ...print, cameraY: 0 }), /looked 0\.0 px down the shared page instead of 300\.0/);
  assert.match(compareFramePrints(print, null), /did not draw scene 7/);
});
