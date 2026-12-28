import type {
  A11yActionKind,
  AxNode,
  CursorRegion,
  MultiplayerPeer,
  Rect,
  SelectOptionItem,
  TabInfo,
} from "../bvs/types";
import type { NetSimStats } from "../transport/netsim";
import type { TransportKind } from "../transport/wt";
import type { SessionJoinMode } from "../session_conflict";
import type { RecorderStats } from "../recorder/cost_meter";
import type { AudioSyncClock } from "../audio/player";
import type { RenderStats, Thumb } from "./engine";

/** How a remote view connects; see `RemoteSession`. */
export interface RemoteSessionConfig {
  wsUrl: string;
  wtUrl: string | null;
  wtCertHashBase64: string | null;
  netProfile: string;
  /** Opened once, on the first connection. */
  initialRoute: string | null;
  viewportW: number;
  viewportH: number;
  dpr: number;
  /** Sent in `ClientHello`; a `#token` suffix lets the server detect self-nesting. */
  clientName: string;
  /** Minimum interval between `scrollSync` events. */
  scrollSyncIntervalMs: number;
  /**
   * Keep a flight recording of the last seconds (recorder/), holding at most `maxBytes` of
   * received frames: the page view does. Null: do not record.
   */
  record: { maxBytes: number } | null;
}

/** What a remote view tells the UI, whether it renders in a worker or on the main thread. */
export type RemoteViewEvent =
  | { type: "status"; connected: boolean; transport: TransportKind }
  /** The server closed the connection for good (see `FATAL_CLOSE_CODES`). */
  | { type: "fatalClose"; code: number; reason: string }
  /**
   * The browser was put to sleep for lack of use. The connection stays closed until resumed
   * (`setPaused(false)`), which wakes it.
   */
  | { type: "asleep" }
  /** Another device already holds an active session for this user; prompt to take over or share. */
  | { type: "sessionConflict"; reason: string }
  /** Another device took over this user's session; stays closed until the user acts. */
  | { type: "sessionTakenOver"; reason: string }
  /** The connection was refused or could not be made (native apps); nothing retries it. */
  | { type: "connectionFailed"; message: string }
  | {
      type: "pageMeta";
      url: string;
      title: string;
      cursor: number;
      canGoBack: boolean;
      canGoForward: boolean;
      isLoading: boolean;
    }
  /** The page the tab shows is withheld from this viewer, or shown again (main.ts). */
  | { type: "pageWithheld"; withheld: boolean }
  | { type: "clipboardCopy"; text: string }
  | { type: "tabList"; activeTabId: number; tabs: TabInfo[] }
  | { type: "a11yTree"; treeSeq: bigint; focusedNodeId: number; nodes: AxNode[] }
  | {
      type: "audioChunk";
      streamId: number;
      codec: number;
      sampleRate: number;
      channels: number;
      timestampUs: bigint;
      serverTimeUs?: bigint;
      data: Uint8Array;
    }
  | { type: "findResult"; activeMatch: number; totalMatches: number }
  | {
      type: "selectPopup";
      rect: Rect;
      selectedIndex: number;
      options: SelectOptionItem[];
    }
  | { type: "fileChooserOpened"; backendDomNodeId: number; multiple: boolean }
  | { type: "downloadReady"; downloadId: string; filename: string; sizeBytes: bigint }
  | { type: "cursorRegions"; scrollX: number; scrollY: number; regions: CursorRegion[] }
  | {
      type: "contextMenu";
      x: number;
      y: number;
      linkUrl: string;
      selectionText: string;
      isEditable: boolean;
      canGoBack: boolean;
      canGoForward: boolean;
    }
  | {
      type: "scrollSync";
      localX: number;
      localY: number;
      /** Multiplayer independent vertical scroll offset drawn on this frame. */
      mpScrollY?: number;
      /** Exact document-to-viewport affine transform composited on this frame. */
      viewScale?: number;
      viewOriginX?: number;
      viewOriginY?: number;
    }
  /** The remote scene's CSS size (or page clear color / document height) changed. */
  | {
      type: "sceneViewport";
      viewportW: number;
      viewportH: number;
      contentH?: number;
      clearColor?: number;
    }
  /** The remote scene is on the canvas, all of it, at the size the last `resize` gave the view. */
  | { type: "drawn"; viewportW: number; viewportH: number }
  /** Live multiplayer room roster, shared envelope viewport, and remote cursors. */
  | {
      type: "multiplayerState";
      selfPeerId: number;
      maxSeats: number;
      sharedViewportW: number;
      sharedViewportH: number;
      peers: MultiplayerPeer[];
    }
  /** Per-tab Figma-style page markup and live tab chat state (JSON). */
  | { type: "collabState"; tabId: number; payloadJson: string }
  /** The render worker failed. */
  | { type: "error"; message: string };

export interface RemoteViewStats {
  render: RenderStats;
  net: NetSimStats;
  localScrollX: number;
  localScrollY: number;
  serverScrollX: number;
  serverScrollY: number;
  /** The flight recorder's cost and state; null when the view does not record. */
  recorder: RecorderStats | null;
}

/** Fire-and-forget operations on a remote view, forwarded verbatim to a worker. */
export interface RemoteViewCommands {
  resize(viewportW: number, viewportH: number, dpr: number): void;
  navigate(url: string): void;
  navAction(action: 0 | 1 | 2): void;
  setDownlink(kbps: number): void;
  setAudioSync(clock: AudioSyncClock): void;
  setNetProfile(profileId: string): void;
  pointer(kind: 0 | 1 | 2, button: number, x: number, y: number, modifiers: number): void;
  wheel(x: number, y: number, deltaX: number, deltaY: number): void;
  cancelFling(): void;
  key(kind: 0 | 1, modifiers: number, code: string, key: string, text: string): void;
  clipboardPaste(text: string): void;
  tabCreate(url: string): void;
  tabSelect(tabId: number): void;
  tabClose(tabId: number): void;
  a11yAction(backendDomNodeId: number, action: A11yActionKind, value: string): void;
  findInPage(query: string, forward: boolean, next: boolean): void;
  selectOption(index: number): void;
  requestContextMenu(x: number, y: number): void;
  setViewZoom(scale: number, originX: number, originY: number, panX?: number, panY?: number): void;
  resetBench(): void;
  /** Drops (true) or re-opens (false) the connection to the browser. */
  setPaused(paused: boolean): void;
  /** Sets the multi-device session join mode (`ask`, `takeover`, `share`) for subsequent connects. */
  setSessionMode(mode: SessionJoinMode): void;
  /** Updates multiplayer display name (empty = unchanged) and cursor visibility (0 hide, 1 show, 2 unchanged). */
  presenceUpdate(name: string, cursorVisible: 0 | 1 | 2): void;
  /** Tells the renderer whether multiple active seats share the viewport. */
  setMultiplayerActive(active: boolean): void;
  /** Sets this viewer's independent vertical scroll offset in multiplayer mode. */
  setMultiplayerScroll(scrollY: number): void;
  /** Sends a per-tab collaboration action (page markup, comment pin/reply, tab chat). */
  sendCollabAction(payloadJson: string): void;
}

export type RemoteViewCommand = {
  [K in keyof RemoteViewCommands]: {
    type: "command";
    name: K;
    args: Parameters<RemoteViewCommands[K]>;
  };
}[keyof RemoteViewCommands];

/** A view's flight recording of its last few seconds (see recorder/recording.ts). */
export type RecordingExport = { bytes: Uint8Array } | { unavailable: string };

export type MainToWorkerMsg =
  | { type: "init"; canvas: OffscreenCanvas; config: RemoteSessionConfig }
  | RemoteViewCommand
  | { type: "fling"; x: number; y: number; vx: number; vy: number }
  | { type: "capturePng"; reqId: number }
  | { type: "captureThumb"; reqId: number; maxWidth: number }
  | { type: "exportRecording"; reqId: number };

export type WorkerToMainMsg =
  | RemoteViewEvent
  | ({ type: "stats" } & RemoteViewStats)
  | { type: "pngCaptured"; reqId: number; png: Uint8Array | null; stats?: RemoteViewStats }
  | { type: "recordingExported"; reqId: number; recording: RecordingExport }
  | { type: "thumbCaptured"; reqId: number; thumb: Thumb | null };
