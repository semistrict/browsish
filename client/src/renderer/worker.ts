// Render worker: hosts one `RemoteSession` on an OffscreenCanvas and relays its events.

import { RemoteSession } from "./session";
import type { MainToWorkerMsg, WorkerToMainMsg } from "./worker-protocol";

const STATS_INTERVAL_MS = 150;

let session: RemoteSession | null = null;

function post(msg: WorkerToMainMsg, transfer?: Transferable[]): void {
  const scope = self as unknown as {
    postMessage(message: unknown, transfer?: Transferable[]): void;
  };
  if (transfer) {
    scope.postMessage(msg, transfer);
  } else {
    scope.postMessage(msg);
  }
}

/** Messages that arrive while the renderer boots, replayed once it is up. */
let pending: MainToWorkerMsg[] | null = [];

function handle(msg: MainToWorkerMsg, session: RemoteSession): void {
  switch (msg.type) {
    case "init":
      break;
    case "command": {
      const command = session[msg.name] as (...args: unknown[]) => void;
      command.apply(session, msg.args);
      break;
    }
    case "fling":
      session.fling(msg.x, msg.y, msg.vx, msg.vy);
      break;
    case "capturePng": {
      const png = session.capturePng();
      const stats = session.stats();
      post({ type: "pngCaptured", reqId: msg.reqId, png, stats }, png ? [png.buffer] : undefined);
      break;
    }
  }
}

function report(err: unknown): void {
  post({ type: "error", message: err instanceof Error ? err.message : String(err) });
}

self.addEventListener("message", async (ev: MessageEvent<MainToWorkerMsg>) => {
  const msg = ev.data;
  if (msg.type !== "init") {
    if (pending) pending.push(msg);
    else if (session) {
      try {
        handle(msg, session);
      } catch (err) {
        report(err);
      }
    }
    return;
  }
  try {
    const ready = await RemoteSession.create(msg.canvas, "OffscreenWorker", false, msg.config, post);
    session = ready;
    for (const queued of pending ?? []) handle(queued, ready);
    pending = null;
    globalThis.setInterval(() => post({ type: "stats", ...ready.stats() }), STATS_INTERVAL_MS);
  } catch (err) {
    report(err);
  }
});
