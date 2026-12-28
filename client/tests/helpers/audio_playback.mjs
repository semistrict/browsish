import assert from "node:assert/strict";
import { BvsAudioPlayer } from "../../src/audio/player.ts";

// Drive the real scheduler with decoded sample counts and a manual device
// clock. Deliver ended events before the next arrival, as only outstanding
// sources can be cut off by a later burst.
export function playback(t, roundTripMs = 0, { onSyncChange, withPlaybackRate = false } = {}) {
  let now = 0;
  const scheduled = [];
  const active = new Set();
  const timestamps = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  function advanceTo(time) {
    if (time < now) throw new Error("Audio clock moved backwards");
    now = time;
    for (const source of active) {
      const playDuration = source.duration / (source.playbackRate?.value ?? 1);
      if (source.stopped || source.at + playDuration <= now) {
        active.delete(source);
        source.onended?.();
      }
    }
  }
  globalThis.AudioContext = class {
    state = "running";
    get currentTime() { return now; }
    createBuffer(_, frames, hz) {
      const data = new Float32Array(frames);
      return { duration: frames / hz, numberOfChannels: 1, getChannelData: () => data };
    }
    createBufferSource() {
      const src = {
        connect() {},
        disconnect() {},
        start(at, offset = 0, duration = this.buffer.duration) {
          assert.equal(offset, 0);
          this.duration = duration;
          this.at = Math.max(at, now);
          scheduled.push(this);
          active.add(this);
        },
        stop() { this.stopped = true; },
      };
      if (withPlaybackRate) src.playbackRate = { value: 1 };
      return src;
    }
  };
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "AudioContext", previous);
    else delete globalThis.AudioContext;
  });
  const player = new BvsAudioPlayer(() => roundTripMs, onSyncChange);
  player.unlock();
  return {
    packet(arrivalMs, id = 1, amplitude = 0.25, serverTimeUs = 0n) {
      advanceTo(arrivalMs / 1000);
      const time = timestamps.get(id) ?? 0n;
      player.enqueue(
        id,
        0,
        48000,
        1,
        time,
        new Uint8Array(new Float32Array(960).fill(amplitude).buffer),
        serverTimeUs,
      );
      timestamps.set(id, time + 20_000n);
      return scheduled.at(-1);
    },
    drain() {
      advanceTo(Infinity);
      return player.getStats();
    },
    player,
    scheduled,
  };
}
