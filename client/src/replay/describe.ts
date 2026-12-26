// Human-readable names for what a recording's log holds.

import type { LogEntry } from "../recorder/recording";

/** BVS server message types, by the `msg_type` byte of a frame's header (docs/PROTOCOL.md). */
const SERVER_MESSAGE_NAMES: Record<number, string> = {
  0x01: "HelloAck",
  0x02: "DefineFont",
  0x03: "DefineImage",
  0x04: "DefineDisplayList",
  0x05: "EvictResources",
  0x06: "SceneFrame",
  0x07: "PageMeta",
  0x08: "ClipboardCopy",
  0x09: "TabList",
  0x0a: "AccessibilityTree",
  0x0b: "UpdateExternalTexture",
  0x0c: "AudioChunk",
  0x0e: "FindResult",
  0x0f: "SelectPopup",
  0x10: "FileChooserOpened",
  0x11: "DownloadReady",
  0x12: "CursorRegions",
  0x13: "ContextMenu",
  0x14: "ConfigureExternalVideo",
  0x15: "PresentExternalTexture",
  0x19: "DefineAlphabet",
  0x1a: "InputAck",
};

/** The message type byte of a BVS frame. */
export function serverMessageType(frame: ArrayBuffer): number {
  return frame.byteLength > 3 ? new Uint8Array(frame, 3, 1)[0] : -1;
}

export function serverMessageName(frame: ArrayBuffer): string {
  const type = serverMessageType(frame);
  return SERVER_MESSAGE_NAMES[type] ?? `message 0x${type.toString(16)}`;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(2)} MB`;
}

function formatArgs(args: unknown[]): string {
  return args
    .map((a) => (typeof a === "number" ? String(Math.round(a * 100) / 100) : JSON.stringify(a)))
    .join(", ");
}

/** One line describing a log entry. */
export function describeEntry(entry: LogEntry): string {
  switch (entry.kind) {
    case "draw":
      return entry.print
        ? `frame drawn: scene ${entry.print.frameSeq}, scroll (${entry.print.scrollX.toFixed(1)}, ${entry.print.scrollY.toFixed(1)})` +
          (entry.print.cameraY ? `, camera ${entry.print.cameraY.toFixed(1)}` : "")
        : "frame: nothing to draw";
    case "async":
      return `async step ${entry.op} ${entry.ok ? "completed" : "failed"}`;
    case "input": {
      const input = entry.input;
      switch (input.kind) {
        case "server":
          return `← ${serverMessageName(input.frame)} (${formatBytes(input.frame.byteLength)})`;
        case "command":
          return `${input.name}(${formatArgs(input.args)})`;
        case "fling":
          return `fling at (${input.x}, ${input.y}) with velocity (${input.vx.toFixed(2)}, ${input.vy.toFixed(2)}) px/ms`;
        case "capture":
          return "screenshot taken";
        case "link":
          return input.event.type === "fatalClose"
            ? `connection closed for good: ${input.event.code} ${input.event.reason}`
            : `connection ${input.event.type}`;
      }
    }
  }
}
