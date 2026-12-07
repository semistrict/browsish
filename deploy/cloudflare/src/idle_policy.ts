// When a running browser goes to sleep: its profile saved to R2 and its container stopped, so
// it costs nothing until someone wakes it.
//
// Two rules, checked on every alarm:
//
// - idle: nobody is connected and nothing has happened for IDLE_SHUTDOWN_MS. Whoever left is
//   not coming straight back.
// - inactive: nobody has used the browser (a key, a click, a scroll, a navigation, a CDP or MCP
//   command, audio playing) for INPUT_IDLE_SHUTDOWN_MS, even though a viewer is still connected.
//   A tab left open in the background keeps its viewer connected forever; this is what stops
//   it holding a container all day. Its viewers are told the browser fell asleep, and wake it
//   again with a click.
//
// Containers on images from before the input clock existed do not report it; only the idle rule
// applies to them until they restart onto a newer image.

/** How long a browser with no viewers connected stays up after the last thing that happened. */
export const IDLE_SHUTDOWN_MS = 10 * 60 * 1000;
/** How long a browser stays up with no input, whoever is connected. */
export const INPUT_IDLE_SHUTDOWN_MS = 30 * 60 * 1000;

/** WebSocket close code telling a viewer the browser fell asleep: show it, don't reconnect. */
export const WS_CLOSE_ASLEEP = 4011;
export const WS_CLOSE_ASLEEP_REASON = "browsish:asleep";

export interface ActivityReading {
  /** Viewers (and CDP clients) connected to the browser. */
  activeClients: number;
  /** When anything last happened (epoch ms). */
  lastActivityMs: number;
  /** When someone last used the browser (epoch ms), or null when the container cannot say. */
  lastInputMs: number | null;
}

export type IdleVerdict =
  | { sleep: false }
  | { sleep: true; rule: "idle" | "inactive"; quietMs: number };

export function idleVerdict(now: number, reading: ActivityReading): IdleVerdict {
  const idleMs = Math.max(0, now - reading.lastActivityMs);
  if (reading.activeClients === 0 && idleMs >= IDLE_SHUTDOWN_MS) {
    return { sleep: true, rule: "idle", quietMs: idleMs };
  }
  if (reading.lastInputMs !== null) {
    const inputIdleMs = Math.max(0, now - reading.lastInputMs);
    if (inputIdleMs >= INPUT_IDLE_SHUTDOWN_MS) {
      return { sleep: true, rule: "inactive", quietMs: inputIdleMs };
    }
  }
  return { sleep: false };
}
