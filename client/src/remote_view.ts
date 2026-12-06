// A canvas showing one remote target: the page a viewer streams, or an extension popup or
// side panel. Renders in a worker (OffscreenCanvas) when it can, else on the main thread.

import { RemoteSession } from "./renderer/session";
import type {
  MainToWorkerMsg,
  RemoteSessionConfig,
  RemoteViewCommands,
  RemoteViewEvent,
  RemoteViewStats,
  WorkerToMainMsg,
} from "./renderer/worker-protocol";

export type { RemoteViewEvent, RemoteViewStats } from "./renderer/worker-protocol";

export interface RemoteView extends RemoteViewCommands {
  /** Starts a kinetic fling; false when there is nothing to scroll. */
  fling(x: number, y: number, vx: number, vy: number): boolean;
  capturePng(): Promise<Uint8Array | null>;
  latestStats(): RemoteViewStats | null;
  /** Closes the connection for good and frees the renderer. */
  dispose(): void;
}

export interface RemoteViewOptions extends Omit<RemoteSessionConfig, "scrollSyncIntervalMs"> {
  useWorker: boolean;
  /** CanvasKit's software surface, for software-GL hosts (main thread only). */
  forceSoftware: boolean;
}

/** postMessage traffic is not free; cursor hit-testing needs ~15 scroll updates a second. */
const WORKER_SCROLL_SYNC_MS = 66;

export async function createRemoteView(
  canvas: HTMLCanvasElement,
  options: RemoteViewOptions,
  onEvent: (event: RemoteViewEvent) => void,
): Promise<RemoteView> {
  const { useWorker, forceSoftware, ...connection } = options;
  if (useWorker) {
    return createWorkerView(canvas, { ...connection, scrollSyncIntervalMs: WORKER_SCROLL_SYNC_MS }, onEvent);
  }
  const session = await RemoteSession.create(
    canvas,
    "MainThread",
    forceSoftware,
    { ...connection, scrollSyncIntervalMs: 0 },
    onEvent,
  );
  return mainThreadView(session);
}

function createWorkerView(
  canvas: HTMLCanvasElement,
  config: RemoteSessionConfig,
  onEvent: (event: RemoteViewEvent) => void,
): RemoteView {
  const offscreen = canvas.transferControlToOffscreen();
  const worker = new Worker(new URL("./renderer/worker.ts", import.meta.url), { type: "module" });
  let stats: RemoteViewStats | null = null;
  let nextCaptureId = 1;
  const pendingCaptures = new Map<number, (png: Uint8Array | null) => void>();
  const send = (msg: MainToWorkerMsg, transfer?: Transferable[]) => {
    if (transfer) worker.postMessage(msg, transfer);
    else worker.postMessage(msg);
  };

  worker.addEventListener("message", (ev: MessageEvent<WorkerToMainMsg>) => {
    const msg = ev.data;
    switch (msg.type) {
      case "stats":
        stats = {
          render: msg.render,
          net: msg.net,
          localScrollY: msg.localScrollY,
          serverScrollY: msg.serverScrollY,
        };
        break;
      case "pngCaptured":
        pendingCaptures.get(msg.reqId)?.(msg.png);
        pendingCaptures.delete(msg.reqId);
        break;
      default:
        onEvent(msg);
    }
  });
  send({ type: "init", canvas: offscreen, config }, [offscreen]);

  return {
    ...forwardCommands((name, args) => send({ type: "command", name, args } as MainToWorkerMsg)),
    fling: (x, y, vx, vy) => {
      send({ type: "fling", x, y, vx, vy });
      return true;
    },
    capturePng: () =>
      new Promise((resolve) => {
        const reqId = nextCaptureId++;
        pendingCaptures.set(reqId, resolve);
        send({ type: "capturePng", reqId });
      }),
    latestStats: () => stats,
    dispose: () => {
      worker.terminate();
      for (const resolve of pendingCaptures.values()) resolve(null);
      pendingCaptures.clear();
    },
  };
}

function mainThreadView(session: RemoteSession): RemoteView {
  return {
    ...forwardCommands((name, args) => (session[name] as (...a: unknown[]) => void).apply(session, args)),
    fling: (x, y, vx, vy) => session.fling(x, y, vx, vy),
    capturePng: async () => session.capturePng(),
    latestStats: () => session.stats(),
    dispose: () => session.dispose(),
  };
}

/** Every command; the record type makes the compiler check none is missing. */
const COMMANDS: Record<keyof RemoteViewCommands, true> = {
  resize: true,
  navigate: true,
  navAction: true,
  setNetProfile: true,
  pointer: true,
  wheel: true,
  cancelFling: true,
  key: true,
  clipboardPaste: true,
  tabCreate: true,
  tabSelect: true,
  tabClose: true,
  a11yAction: true,
  findInPage: true,
  selectOption: true,
  requestContextMenu: true,
  setViewZoom: true,
  resetBench: true,
  setPaused: true,
};

/** Every command, each handing its name and arguments to `forward`. */
function forwardCommands(
  forward: (name: keyof RemoteViewCommands, args: unknown[]) => void,
): RemoteViewCommands {
  const names = Object.keys(COMMANDS) as (keyof RemoteViewCommands)[];
  const commands = Object.fromEntries(
    names.map((name) => [name, (...args: unknown[]) => forward(name, args)]),
  );
  return commands as unknown as RemoteViewCommands;
}
