import type {
  A11yActionKind,
  AxNode,
  CursorRegion,
  Rect,
  SelectOptionItem,
  TabInfo,
} from "../bvs/types";
import type { NetSimStats } from "../transport/netsim";
import type { TransportKind } from "../transport/wt";
import type { RenderStats } from "./engine";

export type MainToWorkerMsg =
  | {
      type: "init";
      canvas: OffscreenCanvas;
      wsUrl: string;
      wtUrl: string | null;
      wtCertHashBase64: string | null;
      initialNetProfile: string;
      initialRoute: string | null;
      viewportW: number;
      viewportH: number;
      dpr: number;
      clientToken: string;
    }
  | { type: "resize"; viewportW: number; viewportH: number; dpr: number }
  | { type: "navigate"; url: string }
  | { type: "navAction"; action: 0 | 1 | 2 }
  | { type: "setNetProfile"; profileId: string }
  | { type: "pointer"; kind: 0 | 1 | 2; button: number; x: number; y: number; modifiers: number }
  | { type: "wheel"; x: number; y: number; deltaX: number; deltaY: number }
  | { type: "fling"; x: number; y: number; vx: number; vy: number }
  | { type: "cancelFling" }
  | { type: "key"; kind: 0 | 1; modifiers: number; code: string; key: string; text: string }
  | { type: "clipboardPaste"; text: string }
  | { type: "tabCreate"; url: string }
  | { type: "tabSelect"; tabId: number }
  | { type: "tabClose"; tabId: number }
  | { type: "a11yAction"; backendDomNodeId: number; action: A11yActionKind; value: string }
  | { type: "findInPage"; query: string; forward: boolean; next: boolean }
  | { type: "selectOption"; index: number }
  | { type: "contextMenuRequest"; x: number; y: number }
  | { type: "resetBench" }
  | {
      type: "setViewZoom";
      scale: number;
      originX: number;
      originY: number;
      panX?: number;
      panY?: number;
    }
  | { type: "capturePng"; reqId: number }
  | { type: "setPaused"; paused: boolean };

export type WorkerToMainMsg =
  | { type: "status"; connected: boolean; transport: TransportKind }
  | {
      type: "pageMeta";
      url: string;
      title: string;
      cursor: number;
      canGoBack: boolean;
      canGoForward: boolean;
      isLoading: boolean;
    }
  | {
      type: "stats";
      render: RenderStats;
      net: NetSimStats;
      localScrollY: number;
      serverScrollY: number;
    }
  | { type: "pngCaptured"; reqId: number; png: Uint8Array | null }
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
  | { type: "scrollSync"; localX: number; localY: number }
  | { type: "sceneViewport"; viewportW: number; viewportH: number }
  | { type: "selfNested"; reason: string }
  | { type: "error"; message: string };
