export const BVS_MAGIC = 0x4256;
export const BVS_VERSION = 1;

export type Rect = [number, number, number, number]; // [left, top, right, bottom]
export type Matrix2d = [number, number, number, number, number, number];

export interface GradientStops {
  tileMode: number;
  matrix: Matrix2d;
  colors: Uint32Array;
  positions: Float32Array;
}

export type PaintShader =
  | ({ kind: "Linear"; x0: number; y0: number; x1: number; y1: number } & GradientStops)
  | ({ kind: "Radial"; cx: number; cy: number; radius: number } & GradientStops)
  | ({
      kind: "Conical";
      startX: number;
      startY: number;
      startR: number;
      endX: number;
      endY: number;
      endR: number;
    } & GradientStops)
  | ({
      kind: "Sweep";
      cx: number;
      cy: number;
      startAngle: number;
      endAngle: number;
    } & GradientStops)
  | { kind: "Image"; imageId: bigint; tmx: number; tmy: number; matrix: Matrix2d }
  | {
      kind: "Picture";
      displayListId: bigint;
      tile: Rect;
      tmx: number;
      tmy: number;
      matrix: Matrix2d;
    };

export interface DashEffect {
  phase: number;
  intervals: Float32Array;
}

export interface Paint {
  color: number;
  stroke: boolean;
  strokeWidth: number;
  antialias: boolean;
  blendMode: number;
  shader: PaintShader | null;
  blurSigma: number | null;
  dash: DashEffect | null;
}

export type PaintOp =
  | { kind: "Save" }
  | { kind: "Restore" }
  | {
      kind: "SaveLayer";
      bounds: Rect | null;
      alpha: number;
      blendMode: number;
      blurSigma: number;
    }
  | { kind: "Translate"; dx: number; dy: number }
  | { kind: "Scale"; sx: number; sy: number }
  | { kind: "ConcatMatrix"; matrix: Matrix2d }
  | { kind: "ClipRect"; rect: Rect; antialias: boolean; difference: boolean }
  | { kind: "ClipRRect"; rect: Rect; rx: number; ry: number; antialias: boolean; difference: boolean }
  | {
      kind: "ClipPath";
      verbs: Uint8Array;
      points: Float32Array;
      antialias: boolean;
      difference: boolean;
      evenOdd: boolean;
      inverse: boolean;
    }
  | { kind: "DrawRect"; rect: Rect; paint: Paint }
  | { kind: "DrawRRect"; rect: Rect; rx: number; ry: number; paint: Paint }
  | {
      kind: "DrawDRRect";
      outer: Rect;
      outerRx: number;
      outerRy: number;
      inner: Rect;
      innerRx: number;
      innerRy: number;
      paint: Paint;
    }
  | { kind: "DrawOval"; rect: Rect; paint: Paint }
  | { kind: "DrawCircle"; cx: number; cy: number; radius: number; paint: Paint }
  | { kind: "DrawLine"; x0: number; y0: number; x1: number; y1: number; paint: Paint }
  | {
      kind: "DrawPath";
      verbs: Uint8Array;
      points: Float32Array;
      evenOdd: boolean;
      inverse: boolean;
      paint: Paint;
    }
  | {
      kind: "DrawImageRect";
      imageId: bigint;
      src: Rect;
      dst: Rect;
      sampling: number;
      alpha: number;
    }
  | {
      kind: "DrawGlyphs";
      fontId: bigint;
      size: number;
      originX: number;
      originY: number;
      paint: Paint;
      glyphs: Uint16Array;
      positions: Float32Array;
    }
  | {
      kind: "DrawText";
      fontId: bigint;
      size: number;
      x: number;
      y: number;
      paint: Paint;
      text: string;
    };

export interface ScrollNode {
  scrollId: number;
  parentScrollId: number;
  viewportRect: Rect;
  contentW: number;
  contentH: number;
  scrollX: number;
  scrollY: number;
  /** How it takes wheel input; absent when the browser did not say (older builds). */
  input?: ScrollInput;
}

/** CSS `overscroll-behavior` on one axis. */
export type OverscrollBehavior = "auto" | "contain" | "none";

/**
 * What a scroller does with wheel input, as Chromium decides it (bvs_proto::ScrollInput): which
 * axes the user may scroll, whether it is the viewport, and its `overscroll-behavior`.
 */
export interface ScrollInput {
  userScrollableX: boolean;
  userScrollableY: boolean;
  /** The visual viewport, which scrolls when pinch-zoomed. */
  innerViewport: boolean;
  /** The layout viewport: the document's own scroller. */
  outerViewport: boolean;
  overscrollX: OverscrollBehavior;
  overscrollY: OverscrollBehavior;
}

export type LayerQuadKind =
  | { kind: "DisplayList"; displayListId: bigint }
  | { kind: "SolidColor"; rect: Rect; color: number }
  | { kind: "ExternalTexture"; surfaceId: bigint; dstRect: Rect };

export interface StickyConstraint {
  scrollId: number;
  startX: number;
  endX: number;
  startY: number;
  endY: number;
}

export interface LayerQuad {
  layerId: number;
  scrollId: number;
  clipScrollId: number;
  opacity: number;
  transform: Matrix2d;
  clipRect: Rect | null;
  payload: LayerQuadKind;
  blendMode: number;
  filterBlurSigma: number;
  backdropBlurSigma: number;
  sticky?: StickyConstraint;
}

export interface SelectOptionItem {
  index: number;
  label: string;
  disabled: boolean;
  group: string;
}

/** Browser surface behind a tab-list entry (mirrors `bvs_proto::TabKind`). */
export type TabKind = "tab" | "extension_popup" | "extension_side_panel" | "offscreen_document";

export interface TabInfo {
  tabId: number;
  kind: TabKind;
  title: string;
  url: string;
  isLoading: boolean;
  faviconUrl: string;
  /** The extension that owns a popup, side panel or offscreen document; empty for tabs. */
  extensionId: string;
}

export const AX_FLAG_FOCUSABLE = 1 << 0;
export const AX_FLAG_FOCUSED = 1 << 1;
export const AX_FLAG_DISABLED = 1 << 2;
export const AX_FLAG_CHECKED = 1 << 3;
export const AX_FLAG_CHECKED_MIXED = 1 << 4;
export const AX_FLAG_EXPANDED = 1 << 5;
export const AX_FLAG_HAS_EXPANDED = 1 << 6;
export const AX_FLAG_SELECTED = 1 << 7;
export const AX_FLAG_REQUIRED = 1 << 8;
export const AX_FLAG_READONLY = 1 << 9;
export const AX_FLAG_MULTILINE = 1 << 10;
export const AX_FLAG_PRESSED = 1 << 11;
export const AX_FLAG_MODAL = 1 << 12;

export interface AxNode {
  nodeId: number;
  parentId: number;
  backendDomNodeId: number;
  role: string;
  name: string;
  description: string;
  value: string;
  bounds: Rect | null;
  flags: number;
  headingLevel: number;
  live: number;
  href: string;
}

export type A11yActionKind = 0 | 1 | 2; // 0=Focus, 1=Click, 2=SetValue

export interface LazyDisplayListOps {
  opCount: number;
  bytes: Uint8Array;
}

/**
 * The caret at the end of the plain text field that has the focus (docs/PROTOCOL.md, "Typing
 * ahead"). Lengths are CSS px of the viewport.
 */
export interface TextCaret {
  /** Changes when another field gets the focus. */
  fieldId: number;
  /** Length of the text, in UTF-16 units. */
  length: number;
  /** How many more the field takes. */
  room: number;
  /** Where the text's box starts: Chromium puts the caret on a whole px of it, then of the page. */
  left: number;
  /** Where the text ends, and the next letter starts. */
  x: number;
  /** The line the next letter goes on, on which the caret is from `top` to `bottom`. */
  baseline: number;
  top: number;
  bottom: number;
  /** The box the text shows in. */
  clip: Rect;
  color: number;
  /** Pages hide the caret by making it transparent. */
  caretColor: number;
  letterSpacing: number;
  /** The `DefineAlphabet` the letters come from. */
  alphabetId: bigint;
  /** This viewer's last key press or click that the page had handled (its `seq`, 0: unknown). */
  lastPress: bigint;
}

/** How one character looks in a font at a size. */
export interface AlphabetGlyph {
  /** A UTF-16 unit. */
  character: number;
  glyph: number;
  advance: number;
}

export type ServerMessage =
  | {
      kind: "HelloAck";
      sessionId: string;
      serverTimeUs: bigint;
      capabilities: number;
    }
  | {
      kind: "DefineFont";
      fontId: bigint;
      ttcIndex: number;
      familyHint: string;
      axes: Array<{ tag: number; value: number }>;
      data: Uint8Array;
    }
  | {
      kind: "DefineImage";
      imageId: bigint;
      encoding: number;
      width: number;
      height: number;
      data: Uint8Array;
    }
  | {
      kind: "DefineDisplayList";
      displayListId: bigint;
      bounds: Rect;
      ops: PaintOp[];
      lazyOps?: LazyDisplayListOps;
      /** The frame of the whole display list, if it came as a patch (see `patch.ts`). */
      restoredFrame?: ArrayBuffer;
    }
  | {
      kind: "EvictResources";
      fonts: bigint[];
      images: bigint[];
      displayLists: bigint[];
    }
  | {
      kind: "SceneFrame";
      frameSeq: bigint;
      ackInputSeq: bigint;
      viewportW: number;
      viewportH: number;
      dpr: number;
      clearColor: number;
      scrollNodes: ScrollNode[];
      layers: LayerQuad[];
      textCaret: TextCaret | null;
    }
  | {
      kind: "DefineAlphabet";
      alphabetId: bigint;
      fontId: bigint;
      size: number;
      glyphs: AlphabetGlyph[];
    }
  | {
      /** Chromium has handled this viewer's key presses and clicks up to `seq`. */
      kind: "InputAck";
      seq: bigint;
    }
  | {
      kind: "PageMeta";
      url: string;
      title: string;
      cursor: number;
      canGoBack: boolean;
      canGoForward: boolean;
      isLoading: boolean;
    }
  | {
      kind: "ClipboardCopy";
      text: string;
    }
  | {
      kind: "TabList";
      activeTabId: number;
      tabs: TabInfo[];
    }
  | {
      kind: "AccessibilityTree";
      treeSeq: bigint;
      focusedNodeId: number;
      nodes: AxNode[];
    }
  | {
      kind: "UpdateExternalTexture";
      surfaceId: bigint;
      codec: number;
      width: number;
      height: number;
      timestampUs: bigint;
      isKeyframe: boolean;
      temporalLayer: number;
      isPassthrough: boolean;
      data: Uint8Array;
    }
  | {
      kind: "AudioChunk";
      streamId: number;
      codec: number;
      sampleRate: number;
      channels: number;
      timestampUs: bigint;
      data: Uint8Array;
    }
  | {
      kind: "FindResult";
      activeMatch: number;
      totalMatches: number;
    }
  | {
      kind: "SelectPopup";
      rect: Rect;
      selectedIndex: number;
      options: SelectOptionItem[];
    }
  | {
      kind: "FileChooserOpened";
      backendDomNodeId: number;
      multiple: boolean;
    }
  | {
      kind: "DownloadReady";
      downloadId: string;
      filename: string;
      sizeBytes: bigint;
    }
  | {
      kind: "CursorRegions";
      scrollX: number;
      scrollY: number;
      regions: CursorRegion[];
    }
  | {
      kind: "ContextMenu";
      x: number;
      y: number;
      linkUrl: string;
      selectionText: string;
      isEditable: boolean;
      canGoBack: boolean;
      canGoForward: boolean;
    }
  | {
      kind: "ConfigureExternalVideo";
      surfaceId: bigint;
      configSeq: number;
      codec: number;
      codedWidth: number;
      codedHeight: number;
      visibleWidth: number;
      visibleHeight: number;
      codecString: string;
      description: Uint8Array;
    }
  | {
      kind: "PresentExternalTexture";
      surfaceId: bigint;
      configSeq: number;
      timestampUs: bigint;
    }
  | {
      kind: "MultiplayerState";
      selfPeerId: number;
      maxSeats: number;
      sharedViewportW: number;
      sharedViewportH: number;
      peers: MultiplayerPeer[];
    }
  | {
      /** The page the tab shows is outside what this viewer's link reaches (see main.ts). */
      kind: "PageWithheld";
      withheld: boolean;
    }
  | {
      /** Authoritative per-tab Figma-style page markup and tab chat snapshot (JSON). */
      kind: "CollabState";
      tabId: number;
      payloadJson: string;
    };

export const MAX_MULTIPLAYER_SEATS = 4;
export const SEAT_SPECTATOR = 0xff;
export const PEER_FLAG_READ_ONLY = 1 << 0;
export const PEER_FLAG_CURSOR_VISIBLE = 1 << 1;
export const PEER_FLAG_TYPING = 1 << 2;
/** Peer is connected via a single-tab share link rather than a whole-browser link. */
export const PEER_FLAG_TAB_LINK = 1 << 3;

export interface MultiplayerPeer {
  peerId: number;
  seat: number;
  color: number;
  name: string;
  tabId: number;
  viewportW: number;
  viewportH: number;
  scrollY: number;
  cursorX: number;
  cursorY: number;
  cursorKind: number;
  buttons: number;
  flags: number;
  clickSeq: number;
}

export const MEDIA_CODEC_BIT_H264 = 1 << 0;
export const MEDIA_CODEC_BIT_VP8 = 1 << 1;
export const MEDIA_CODEC_BIT_VP9 = 1 << 2;
export const MEDIA_CODEC_BIT_AV1 = 1 << 3;

export const CURSOR_REGION_FIXED = 1 << 0;
export const CURSOR_REGION_PASS_THROUGH = 1 << 1;
export const CURSOR_REGION_EDITABLE = 1 << 2;

export interface CursorRegion {
  rect: Rect;
  cursor: number;
  flags: number;
}

export const CURSOR_CSS: Record<number, string> = {
  0: "default",
  1: "pointer",
  2: "text",
  3: "grab",
  4: "grabbing",
  5: "not-allowed",
  6: "ew-resize",
  7: "ns-resize",
  8: "nesw-resize",
  9: "nwse-resize",
  10: "move",
  11: "crosshair",
  12: "wait",
  13: "progress",
  14: "help",
  15: "zoom-in",
  16: "zoom-out",
  17: "copy",
  18: "alias",
  19: "cell",
  20: "vertical-text",
  21: "context-menu",
  22: "none",
};
