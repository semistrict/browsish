// What the render core (`RemoteSession` + `BrowsishRenderer`) consumes and what it holds.
// See host.ts for the other half: time and asynchronous completions.

import type { ServerMessage } from "../bvs/types";
import type { RendererState } from "./engine";
import type { ScrollWireState } from "./scroll";
import type { RemoteViewCommands } from "./worker-protocol";

/** What happened to the session's connection to the browser. */
export type LinkEvent =
  | { type: "open" }
  | { type: "close" }
  | { type: "asleep" }
  | { type: "sessionConflict"; reason: string }
  | { type: "sessionTakenOver"; reason: string }
  | { type: "fatalClose"; code: number; reason: string };

/** Everything from outside that changes the core, in the order it arrives. */
export type CoreInput =
  /** One BVS frame from the server, as received. */
  | { kind: "server"; frame: ArrayBuffer }
  /** A viewer command (scroll, resize, zoom, navigate, ...). */
  | { kind: "command"; name: keyof RemoteViewCommands; args: unknown[] }
  | { kind: "fling"; x: number; y: number; vx: number; vy: number }
  /** A screenshot: it compiles every pending display list first, so it changes state. */
  | { kind: "capture" }
  | { kind: "link"; event: LinkEvent };

/** Notes each input as the live core takes it (see `FlightRecorder`). */
export interface InputLog {
  /** `msg` is the decoded form of a `server` input. */
  record(input: CoreInput, msg?: ServerMessage): void;
}

/** The core's own state that replaying its resources and scene does not rebuild. */
export interface CoreState {
  viewport: { w: number; h: number; dpr: number };
  inputSeq: bigint;
  lastActiveTabId: number;
  renderer: RendererState;
  /** The scroll packet being built; absent in recordings made before packets were state. */
  scrollWire?: ScrollWireState;
}
