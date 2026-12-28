import { BvsAudioPlayer } from "../../src/audio/player.ts";

// Drive the real scheduler with decoded sample counts and a manual device
// clock. Deliver ended events before the next arrival, as only outstanding
// sources can be cut off by a later burst.
export function playback(t) {
  let now = 0;
  const scheduled = [];
  const active = new Set();
  const timestamps = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  function advanceTo(time) {
    if (time < now) throw new Error("Audio clock moved backwards");
    now = time;
    for (const source of active) {
      if (source.stopped || source.at + source.buffer.duration <= now) {
        active.delete(source);
        source.onended?.();
      }
    }
  }
  globalThis.AudioContext = class {
    state = "running";
    get currentTime() { return now; }
    createBuffer(_, frames, hz) {
      return { duration: frames / hz, getChannelData: () => new Float32Array(frames) };
    }
    createBufferSource() {
      return {
        connect() {},
        disconnect() {},
        start(at) {
          this.at = Math.max(at, now);
          scheduled.push(this);
          active.add(this);
        },
        stop() { this.stopped = true; },
      };
    }
  };
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "AudioContext", previous);
    else delete globalThis.AudioContext;
  });
  const player = new BvsAudioPlayer();
  player.unlock();
  return {
    packet(arrivalMs, id = 1) {
      advanceTo(arrivalMs / 1000);
      const time = timestamps.get(id) ?? 0n;
      player.enqueue(id, 0, 48000, 1, time, new Uint8Array(960 * 4));
      timestamps.set(id, time + 20_000n);
      return scheduled.at(-1);
    },
    drain() {
      advanceTo(Infinity);
      return player.getStats();
    },
    scheduled,
  };
}
