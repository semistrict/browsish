// Not a test: what the flight recorder's hot path costs, per display frame and per keyframe, at
// a resolution worker timers do not give (they tick every 0.1 ms). Compares a recorder that
// records with one that does not, on the same inputs.
//   node client/tests/recorder_micro.bench.mjs
import { FlightRecorder } from "../src/recorder/flight_recorder.ts";

const STATE = { viewport: { w: 1, h: 1, dpr: 1 }, inputSeq: 0n, lastActiveTabId: 0 };
const RESOURCES = 3_000;
const FRAMES = 200_000;

function setup(record) {
  let now = 0;
  let pending = null;
  let keyframeMs = 0;
  let keyframes = 0;
  const rec = new FlightRecorder({
    record,
    clock: () => now,
    keyframeIntervalMs: 5_000,
    maxBytes: 64 << 20,
    requestFrame: (cb) => ((pending = cb), 1),
    cancelFrame: () => {},
  });
  rec.attach({ state: () => STATE, settled: () => true });
  rec.frames(() => ({ frameSeq: 1, scrollX: 0, scrollY: 0, cameraY: 0 }));
  // A page holding 3,000 resources (display lists): what each keyframe lists.
  for (let i = 0; i < RESOURCES; i++) {
    rec.record({ kind: "server", frame: new ArrayBuffer(2048) }, { kind: "DefineDisplayList", displayListId: BigInt(i) });
  }
  const frame = () => {
    now += 16.7;
    const cb = pending;
    pending = null;
    cb(now);
  };
  return { rec, frame };
}

// Inputs are made up front, so the loops time the recorder, not allocation.
const scene = { kind: "SceneFrame" };
const inputs = Array.from({ length: 64 }, (_, i) => ({
  scene: { kind: "server", frame: new ArrayBuffer(512) },
  dl: { kind: "server", frame: new ArrayBuffer(4096) },
  dlMsg: { kind: "DefineDisplayList", displayListId: BigInt(RESOURCES + (i % 50)) },
}));
const wheel = { kind: "command", name: "wheel", args: [1, 2, 0, 40] };

function run(record) {
  const { rec, frame } = setup(record);
  frame();
  const t0 = performance.now();
  for (let i = 0; i < FRAMES; i++) {
    const inp = inputs[i & 63];
    rec.record(inp.scene, scene);
    rec.record(inp.dl, inp.dlMsg);
    rec.record(wheel);
    rec.record(wheel);
    frame();
  }
  const perFrameUs = ((performance.now() - t0) / FRAMES) * 1000;
  return { perFrameUs, stats: rec.stats() };
}

for (let round = 0; round < 3; round++) {
  const off = run(false);
  const on = run(true);
  console.log(
    `round ${round}: per frame (4 inputs + 1 draw) recording ${on.perFrameUs.toFixed(2)} µs, ` +
      `not recording ${off.perFrameUs.toFixed(2)} µs: the recorder adds ${(on.perFrameUs - off.perFrameUs).toFixed(2)} µs; ` +
      `keyframe over ${RESOURCES} resources: max ${on.stats.peakKeyframeMs.toFixed(2)} ms`,
  );
}
