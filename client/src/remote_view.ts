// A canvas showing one remote target: the page a viewer streams, or an extension popup or
// side panel. Renders in a worker (OffscreenCanvas) when it can, else on the main thread.

import type { Thumb } from "./renderer/engine";
import { RemoteSession } from "./renderer/session";
import type {
  MainToWorkerMsg,
  RecordingExport,
  RemoteSessionConfig,
  RemoteViewCommands,
  RemoteViewEvent,
  RemoteViewStats,
  WorkerToMainMsg,
} from "./renderer/worker-protocol";

export type {
  RecordingExport,
  RemoteViewEvent,
  RemoteViewStats,
} from "./renderer/worker-protocol";

export interface RemoteView extends RemoteViewCommands {
  /** Starts a kinetic fling; false when there is nothing to scroll. */
  fling(x: number, y: number, vx: number, vy: number): boolean;
  capturePng(): Promise<Uint8Array | null>;
  captureFrame(): Promise<{ png: Uint8Array | null; stats: RemoteViewStats | null }>;
  /** The flight recording of the last few seconds (see recorder/). */
  exportRecording(): Promise<RecordingExport>;
  /** A small copy of what the view draws (null: it cannot say, as the native renderer). */
  captureThumb(maxWidth: number): Promise<Thumb | null>;
  latestStats(): RemoteViewStats | null;
  noteAudio?(): void;
  /** Closes the connection for good and frees the renderer. */
  dispose(): void;
}

export interface RemoteViewOptions extends Omit<RemoteSessionConfig, "scrollSyncIntervalMs"> {
  useWorker: boolean;
  /** CanvasKit's software surface, for software-GL hosts (main thread only). */
  forceSoftware: boolean;
  /** When true and running inside the native Browsish desktop WKWebView, render on Metal. */
  preferNativeMetal?: boolean;
}

export interface BrowsishNativeBridge {
  version: string;
  platform: string;
  capabilities?: {
    capture?: boolean;
    recording?: boolean;
    audioStream?: boolean;
  };
  handlesTouchScroll?(): boolean;
  createView(viewId: number, config: RemoteSessionConfig): void;
  setViewRect(
    viewId: number,
    rect: { x: number; y: number; width: number; height: number; visible: boolean },
  ): void;
  command(viewId: number, name: string, args: unknown[]): void;
  fling(viewId: number, x: number, y: number, vx: number, vy: number): void;
  disposeView(viewId: number): void;
  onViewEvent(viewId: number, cb: (ev: Record<string, unknown>) => void): () => void;
  setActiveInstance?(baseUrl: string | null): void;
  setExitNode?(enabled: boolean, allowLan?: boolean): void;
  getExitNodeState?(): Record<string, unknown>;
  onExitNodeState?(cb: (state: Record<string, unknown>) => void): () => void;
  setChromeVisible?(visible: boolean): void;
  revealDownload?(path: string): void;
}

declare global {
  interface Window {
    __BROWSISH_NATIVE__?: BrowsishNativeBridge;
  }
}

let nextNativeViewId = 1;

/**
 * Emit `scrollSync` once per composited frame whenever scroll or camera transform changes
 * (zero traffic while idle), keeping page annotations and pins frame-locked at 60-120fps.
 */
const WORKER_SCROLL_SYNC_MS = 0;

export async function createRemoteView(
  canvas: HTMLCanvasElement,
  options: RemoteViewOptions,
  onEvent: (event: RemoteViewEvent) => void,
): Promise<RemoteView> {
  const { useWorker, forceSoftware, preferNativeMetal, ...connection } = options;
  if (preferNativeMetal && typeof window !== "undefined" && window.__BROWSISH_NATIVE__) {
    return createNativeMetalView(
      window.__BROWSISH_NATIVE__,
      canvas,
      { ...connection, scrollSyncIntervalMs: 16 },
      onEvent,
    );
  }
  if (useWorker) {
    return createWorkerView(canvas, { ...connection, scrollSyncIntervalMs: WORKER_SCROLL_SYNC_MS }, onEvent);
  }
  const session = await RemoteSession.create(
    canvas,
    "MainThread",
    forceSoftware,
    { ...connection, scrollSyncIntervalMs: 0 },
    afterStep(onEvent),
  );
  return mainThreadView(session);
}

/**
 * Hands a main-thread core's events to the UI once the core's current step is over, as a
 * worker's arrive. The UI answers some events with commands (a scroll that hides the toolbar
 * resizes the view): taken in the middle of drawing a frame, such a command would change the
 * frame, yet be logged after it, and the frame's replay would differ (docs/RECORDING.md).
 */
function afterStep(onEvent: (event: RemoteViewEvent) => void): (event: RemoteViewEvent) => void {
  return (event) => queueMicrotask(() => onEvent(event));
}

function base64ToUint8(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function createNativeMetalView(
  native: BrowsishNativeBridge,
  canvas: HTMLCanvasElement,
  config: RemoteSessionConfig,
  onEvent: (event: RemoteViewEvent) => void,
): RemoteView {
  const viewId = nextNativeViewId++;
  let stats: RemoteViewStats | null = null;
  let disposed = false;
  let lastAudio = -Infinity;
  let nextReqId = 1;
  const pendingCaptures = new Map<
    number,
    (res: { png: Uint8Array | null; stats: RemoteViewStats | null }) => void
  >();
  const pendingThumbs = new Map<number, (thumb: Thumb | null) => void>();
  const pendingRecordings = new Map<number, (res: RecordingExport) => void>();
  const recordingChunks = new Map<number, Uint8Array>();

  document.documentElement.classList.add("browsish-native-metal");

  const syncRect = () => {
    if (disposed) return;
    const r = canvas.getBoundingClientRect();
    native.setViewRect(viewId, {
      x: r.left,
      y: r.top,
      width: Math.max(0, r.width),
      height: Math.max(0, r.height),
      visible: r.width > 0 && r.height > 0,
    });
  };

  const unsubscribe = native.onViewEvent(viewId, (raw) => {
    if (disposed || !raw || typeof raw.type !== "string") return;
    if (raw.type === "capturePngResult") {
      const reqId = Number(raw.reqId ?? 0);
      const resolve = pendingCaptures.get(reqId);
      if (resolve) {
        pendingCaptures.delete(reqId);
        const png = typeof raw.pngB64 === "string" ? base64ToUint8(raw.pngB64) : null;
        resolve({ png, stats });
      }
      return;
    }
    if (raw.type === "captureThumbResult") {
      const reqId = Number(raw.reqId ?? 0);
      const resolve = pendingThumbs.get(reqId);
      if (resolve) {
        pendingThumbs.delete(reqId);
        const width = Number(raw.width ?? 0);
        const height = Number(raw.height ?? 0);
        const frameSeq = Number(raw.frameSeq ?? 0);
        if (typeof raw.rgbaB64 === "string" && width > 0 && height > 0) {
          resolve({ width, height, frameSeq, rgba: base64ToUint8(raw.rgbaB64) });
        } else {
          resolve(null);
        }
      }
      return;
    }
    if (raw.type === "exportRecordingChunk") {
      const reqId = Number(raw.reqId ?? 0);
      const offset = Number(raw.offset ?? 0);
      const totalBytes = Number(raw.totalBytes ?? 0);
      if (typeof raw.dataB64 === "string" && totalBytes > 0 && pendingRecordings.has(reqId)) {
        let buf = recordingChunks.get(reqId);
        if (!buf || buf.byteLength !== totalBytes) {
          buf = new Uint8Array(totalBytes);
          recordingChunks.set(reqId, buf);
        }
        const chunk = base64ToUint8(raw.dataB64);
        if (offset >= 0 && offset + chunk.byteLength <= buf.byteLength) {
          buf.set(chunk, offset);
        }
      }
      return;
    }
    if (raw.type === "exportRecordingResult") {
      const reqId = Number(raw.reqId ?? 0);
      const resolve = pendingRecordings.get(reqId);
      const buf = recordingChunks.get(reqId);
      recordingChunks.delete(reqId);
      if (resolve) {
        pendingRecordings.delete(reqId);
        if (typeof raw.unavailable === "string") {
          resolve({ unavailable: raw.unavailable });
        } else if (buf && buf.byteLength > 0) {
          resolve({ bytes: buf });
        } else {
          resolve({ unavailable: "empty recording" });
        }
      }
      return;
    }
    if (raw.type === "stats") {
      stats = {
        render: raw.render as RemoteViewStats["render"],
        net: raw.net as RemoteViewStats["net"],
        localScrollX: Number(raw.localScrollX ?? 0),
        localScrollY: Number(raw.localScrollY ?? 0),
        serverScrollX: Number(raw.serverScrollX ?? 0),
        serverScrollY: Number(raw.serverScrollY ?? 0),
        recorder: null,
      };
      return;
    }
    if (raw.type === "a11yTree") {
      onEvent({
        type: "a11yTree",
        treeSeq: BigInt(String(raw.treeSeq ?? 0)),
        focusedNodeId: Number(raw.focusedNodeId ?? 0),
        nodes: (raw.nodes as never[]) ?? [],
      });
      return;
    }
    if (raw.type === "audioChunk") {
      onEvent({
        type: "audioChunk",
        streamId: Number(raw.streamId ?? 0),
        codec: Number(raw.codec ?? 0),
        sampleRate: Number(raw.sampleRate ?? 48000),
        channels: Number(raw.channels ?? 2),
        timestampUs: BigInt(String(raw.timestampUs ?? 0)),
        serverTimeUs: BigInt(String(raw.serverTimeUs ?? 0)),
        data: typeof raw.dataB64 === "string" ? base64ToUint8(raw.dataB64) : new Uint8Array(0),
      });
      return;
    }
    if (raw.type === "downloadReady") {
      onEvent({
        type: "downloadReady",
        downloadId: String(raw.downloadId ?? ""),
        filename: String(raw.filename ?? ""),
        sizeBytes: BigInt(String(raw.sizeBytes ?? 0)),
      });
      return;
    }
    onEvent(raw as unknown as RemoteViewEvent);
  });

  native.createView(viewId, config);
  syncRect();

  const ro = new ResizeObserver(() => syncRect());
  ro.observe(canvas);
  const onWinResize = () => syncRect();
  window.addEventListener("resize", onWinResize);
  const onUnload = () => {
    if (!disposed) {
      disposed = true;
      native.disposeView(viewId);
    }
  };
  window.addEventListener("pagehide", onUnload);

  const captureFrame = (): Promise<{ png: Uint8Array | null; stats: RemoteViewStats | null }> => {
    if (disposed || !native.capabilities?.capture) {
      return Promise.resolve({ png: null, stats });
    }
    return new Promise((resolve) => {
      const reqId = nextReqId++;
      const timer = window.setTimeout(() => {
        if (pendingCaptures.delete(reqId)) resolve({ png: null, stats });
      }, 10_000);
      pendingCaptures.set(reqId, (res) => {
        window.clearTimeout(timer);
        resolve(res);
      });
      native.command(viewId, "capturePng", [reqId]);
    });
  };

  const captureThumb = (maxWidth: number): Promise<Thumb | null> => {
    if (disposed || !native.capabilities?.capture) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const reqId = nextReqId++;
      const timer = window.setTimeout(() => {
        if (pendingThumbs.delete(reqId)) resolve(null);
      }, 5_000);
      pendingThumbs.set(reqId, (thumb) => {
        window.clearTimeout(timer);
        resolve(thumb);
      });
      native.command(viewId, "captureThumb", [reqId, maxWidth]);
    });
  };

  const exportRecording = (): Promise<RecordingExport> => {
    if (disposed) {
      return Promise.resolve({ unavailable: "view disposed" });
    }
    if (!native.capabilities?.recording) {
      return Promise.resolve({ unavailable: "update the native app to record problem reports" });
    }
    return new Promise((resolve) => {
      const reqId = nextReqId++;
      const timer = window.setTimeout(() => {
        recordingChunks.delete(reqId);
        if (pendingRecordings.delete(reqId)) {
          resolve({ unavailable: "timed out exporting recording" });
        }
      }, 15_000);
      pendingRecordings.set(reqId, (res) => {
        window.clearTimeout(timer);
        resolve(res);
      });
      native.command(viewId, "exportRecording", [reqId]);
    });
  };

  return {
    ...forwardCommands((name, args) => {
      if (disposed) return;
      if (name === "resize") syncRect();
      native.command(viewId, name, args);
    }),
    noteAudio() {
      const now = performance.now();
      if (disposed || now - lastAudio < 1000) return;
      lastAudio = now;
      native.command(viewId, "noteAudio", []);
    },
    fling: (x, y, vx, vy) => {
      if (disposed) return false;
      native.fling(viewId, x, y, vx, vy);
      return true;
    },
    capturePng: async () => (await captureFrame()).png,
    captureFrame,
    exportRecording,
    captureThumb,
    latestStats: () => stats,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      for (const resolve of pendingCaptures.values()) resolve({ png: null, stats });
      pendingCaptures.clear();
      for (const resolve of pendingThumbs.values()) resolve(null);
      pendingThumbs.clear();
      for (const resolve of pendingRecordings.values()) {
        resolve({ unavailable: "view disposed" });
      }
      pendingRecordings.clear();
      recordingChunks.clear();
      ro.disconnect();
      window.removeEventListener("resize", onWinResize);
      window.removeEventListener("pagehide", onUnload);
      unsubscribe();
      document.documentElement.classList.remove("browsish-native-metal");
      native.disposeView(viewId);
    },
  };
}

function createWorkerView(
  canvas: HTMLCanvasElement,
  config: RemoteSessionConfig,
  onEvent: (event: RemoteViewEvent) => void,
): RemoteView {
  const offscreen = canvas.transferControlToOffscreen();
  const worker = new Worker(new URL("./renderer/worker.ts", import.meta.url), { type: "module" });
  let stats: RemoteViewStats | null = null;
  let nextRequestId = 1;
  const pendingCaptures = new Map<
    number,
    (res: { png: Uint8Array | null; stats: RemoteViewStats | null }) => void
  >();
  const pendingRecordings = new Map<number, (res: RecordingExport) => void>();
  const pendingThumbs = new Map<number, (thumb: Thumb | null) => void>();
  const send = (msg: MainToWorkerMsg, transfer?: Transferable[]) => {
    if (transfer) worker.postMessage(msg, transfer);
    else worker.postMessage(msg);
  };

  worker.addEventListener("error", (ev: ErrorEvent) => {
    const detail = ev.message || (ev.error instanceof Error ? ev.error.stack || ev.error.message : String(ev.error ?? "worker error"));
    console.error("[browsish] render worker error:", detail, ev.filename, ev.lineno);
    onEvent({ type: "error", message: detail });
  });
  worker.addEventListener("message", (ev: MessageEvent<WorkerToMainMsg>) => {
    const msg = ev.data;
    switch (msg.type) {
      case "stats": {
        const { type: _, ...latest } = msg;
        stats = latest;
        break;
      }
      case "pngCaptured": {
        if (msg.stats) stats = msg.stats;
        pendingCaptures.get(msg.reqId)?.({ png: msg.png, stats: msg.stats ?? stats });
        pendingCaptures.delete(msg.reqId);
        break;
      }
      case "recordingExported":
        pendingRecordings.get(msg.reqId)?.(msg.recording);
        pendingRecordings.delete(msg.reqId);
        break;
      case "thumbCaptured":
        pendingThumbs.get(msg.reqId)?.(msg.thumb);
        pendingThumbs.delete(msg.reqId);
        break;
      default:
        onEvent(msg);
    }
  });
  send({ type: "init", canvas: offscreen, config }, [offscreen]);

  const captureFrame = (): Promise<{ png: Uint8Array | null; stats: RemoteViewStats | null }> =>
    new Promise((resolve) => {
      const reqId = nextRequestId++;
      pendingCaptures.set(reqId, resolve);
      send({ type: "capturePng", reqId });
    });
  const exportRecording = (): Promise<RecordingExport> =>
    new Promise((resolve) => {
      const reqId = nextRequestId++;
      pendingRecordings.set(reqId, resolve);
      send({ type: "exportRecording", reqId });
    });

  return {
    ...forwardCommands((name, args) => send({ type: "command", name, args } as MainToWorkerMsg)),
    fling: (x, y, vx, vy) => {
      send({ type: "fling", x, y, vx, vy });
      return true;
    },
    capturePng: async () => (await captureFrame()).png,
    captureFrame,
    exportRecording,
    captureThumb: (maxWidth) =>
      new Promise((resolve) => {
        const reqId = nextRequestId++;
        pendingThumbs.set(reqId, resolve);
        send({ type: "captureThumb", reqId, maxWidth });
      }),
    latestStats: () => stats,
    dispose: () => {
      worker.terminate();
      for (const resolve of pendingThumbs.values()) resolve(null);
      pendingThumbs.clear();
      for (const resolve of pendingCaptures.values()) resolve({ png: null, stats });
      pendingCaptures.clear();
      for (const resolve of pendingRecordings.values()) resolve({ unavailable: "view closed" });
      pendingRecordings.clear();
    },
  };
}

function mainThreadView(session: RemoteSession): RemoteView {
  return {
    ...forwardCommands((name, args) => session.input({ kind: "command", name, args })),
    fling: (x, y, vx, vy) => session.input({ kind: "fling", x, y, vx, vy }),
    capturePng: async () => session.capturePng(),
    captureFrame: async () => {
      const png = session.capturePng();
      const stats = session.stats();
      return { png, stats };
    },
    exportRecording: async () => session.exportRecording(),
    captureThumb: async (maxWidth) => session.snapshotThumb(maxWidth),
    latestStats: () => session.stats(),
    dispose: () => session.dispose(),
  };
}

/** Every command; the record type makes the compiler check none is missing. */
const COMMANDS: Record<keyof RemoteViewCommands, true> = {
  resize: true,
  navigate: true,
  navAction: true,
  setDownlink: true,
  setAudioSync: true,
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
  setSessionMode: true,
  presenceUpdate: true,
  setMultiplayerActive: true,
  setMultiplayerScroll: true,
  sendCollabAction: true,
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
