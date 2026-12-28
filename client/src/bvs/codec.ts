import { decompress as zstdDecompress } from "fzstd";
import {
  type A11yActionKind,
  type AlphabetGlyph,
  type AxNode,
  BVS_MAGIC,
  BVS_VERSION,
  type CursorRegion,
  type LayerQuad,
  type LazyDisplayListOps,
  type Matrix2d,
  type OverscrollBehavior,
  type Paint,
  type PaintOp,
  type Rect,
  type ScrollInput,
  type ScrollNode,
  type ServerMessage,
  type TabInfo,
  type TabKind,
  type TextCaret,
} from "./types.ts";

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();
const IS_LITTLE_ENDIAN = new Uint16Array(new Uint8Array([1, 0]).buffer)[0] === 1;

class BinReader {
  private view: DataView;
  private bytes: Uint8Array;
  private pos = 0;

  constructor(buf: ArrayBuffer | Uint8Array) {
    if (buf instanceof Uint8Array) {
      this.bytes = buf;
      this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    } else {
      this.bytes = new Uint8Array(buf);
      this.view = new DataView(buf);
    }
  }

  u8(): number {
    const v = this.view.getUint8(this.pos);
    this.pos += 1;
    return v;
  }

  u16(): number {
    const v = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }

  u32(): number {
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  u64(): bigint {
    const v = this.view.getBigUint64(this.pos, true);
    this.pos += 8;
    return v;
  }

  f32(): number {
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  u16Array(count: number): Uint16Array {
    if (count === 0) return new Uint16Array(0);
    const out = new Uint16Array(count);
    if (IS_LITTLE_ENDIAN) {
      new Uint8Array(out.buffer).set(this.slice(count * 2));
    } else {
      for (let i = 0; i < count; i++) out[i] = this.u16();
    }
    return out;
  }

  u32Array(count: number): Uint32Array {
    if (count === 0) return new Uint32Array(0);
    const out = new Uint32Array(count);
    if (IS_LITTLE_ENDIAN) {
      new Uint8Array(out.buffer).set(this.slice(count * 4));
    } else {
      for (let i = 0; i < count; i++) out[i] = this.u32();
    }
    return out;
  }

  f32Array(count: number): Float32Array {
    if (count === 0) return new Float32Array(0);
    const out = new Float32Array(count);
    if (IS_LITTLE_ENDIAN) {
      new Uint8Array(out.buffer).set(this.slice(count * 4));
    } else {
      for (let i = 0; i < count; i++) out[i] = this.f32();
    }
    return out;
  }

  slice(len: number): Uint8Array {
    if (len < 0 || this.pos + len > this.bytes.byteLength) {
      throw new RangeError(
        `Unexpected EOF: requested ${len} bytes at offset ${this.pos} (len=${this.bytes.byteLength})`,
      );
    }
    const out = this.bytes.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }

  remaining(): number {
    return Math.max(0, this.bytes.byteLength - this.pos);
  }

  str(): string {
    const len = this.u16();
    return textDecoder.decode(this.slice(len));
  }

  rect(): Rect {
    return [this.f32(), this.f32(), this.f32(), this.f32()];
  }

  optRect(): Rect | null {
    const r = this.rect();
    return Number.isNaN(r[0]) ? null : r;
  }

  matrix(): Matrix2d {
    return [this.f32(), this.f32(), this.f32(), this.f32(), this.f32(), this.f32()];
  }

  gradientStops() {
    const tileMode = this.u8();
    const matrix = this.matrix();
    const n = this.u8();
    const colors = this.u32Array(n);
    const positions = this.f32Array(n);
    return { tileMode, matrix, colors, positions };
  }

  paint(): Paint {
    const flags = this.u8();
    const color = this.u32();
    const stroke = (flags & 1) !== 0;
    const antialias = (flags & 2) !== 0;
    const strokeWidth = stroke ? this.f32() : 0;
    const blendMode = this.u8();
    let shader: Paint["shader"] = null;
    if ((flags & 4) !== 0) {
      const kind = this.u8();
      if (kind === 0) {
        const x0 = this.f32();
        const y0 = this.f32();
        const x1 = this.f32();
        const y1 = this.f32();
        shader = { kind: "Linear", x0, y0, x1, y1, ...this.gradientStops() };
      } else if (kind === 1) {
        const cx = this.f32();
        const cy = this.f32();
        const radius = this.f32();
        shader = { kind: "Radial", cx, cy, radius, ...this.gradientStops() };
      } else if (kind === 2) {
        const startX = this.f32();
        const startY = this.f32();
        const startR = this.f32();
        const endX = this.f32();
        const endY = this.f32();
        const endR = this.f32();
        shader = {
          kind: "Conical",
          startX,
          startY,
          startR,
          endX,
          endY,
          endR,
          ...this.gradientStops(),
        };
      } else if (kind === 3) {
        const cx = this.f32();
        const cy = this.f32();
        const startAngle = this.f32();
        const endAngle = this.f32();
        shader = { kind: "Sweep", cx, cy, startAngle, endAngle, ...this.gradientStops() };
      } else if (kind === 4) {
        const imageId = this.u64();
        const tmx = this.u8();
        const tmy = this.u8();
        const matrix = this.matrix();
        shader = { kind: "Image", imageId, tmx, tmy, matrix };
      } else if (kind === 5) {
        const displayListId = this.u64();
        const tile = this.rect();
        const tmx = this.u8();
        const tmy = this.u8();
        const matrix = this.matrix();
        shader = { kind: "Picture", displayListId, tile, tmx, tmy, matrix };
      } else {
        throw new Error(`Unknown PaintShader kind ${kind}`);
      }
    }
    const blurSigma = (flags & 8) !== 0 ? this.f32() : null;
    let dash: Paint["dash"] = null;
    if ((flags & 16) !== 0) {
      const phase = this.f32();
      const n = this.u8();
      const intervals = this.f32Array(n);
      dash = { phase, intervals };
    }
    return {
      color,
      stroke,
      strokeWidth,
      antialias,
      blendMode,
      shader,
      blurSigma,
      dash,
    };
  }

  paintOp(): PaintOp {
    const op = this.u8();
    switch (op) {
      case 0x01:
        return { kind: "Save" };
      case 0x02:
        return { kind: "Restore" };
      case 0x03:
        return {
          kind: "SaveLayer",
          bounds: this.optRect(),
          alpha: this.u8(),
          blendMode: this.u8(),
          blurSigma: this.f32(),
        };
      case 0x04:
        return { kind: "Translate", dx: this.f32(), dy: this.f32() };
      case 0x05:
        return { kind: "Scale", sx: this.f32(), sy: this.f32() };
      case 0x06:
        return { kind: "ConcatMatrix", matrix: this.matrix() };
      case 0x07: {
        const rect = this.rect();
        const flags = this.u8();
        return { kind: "ClipRect", rect, antialias: (flags & 1) !== 0, difference: (flags & 2) !== 0 };
      }
      case 0x08: {
        const rect = this.rect();
        const rx = this.f32();
        const ry = this.f32();
        const flags = this.u8();
        return {
          kind: "ClipRRect",
          rect,
          rx,
          ry,
          antialias: (flags & 1) !== 0,
          difference: (flags & 2) !== 0,
        };
      }
      case 0x09: {
        const vLen = this.u32();
        const verbs = new Uint8Array(this.slice(vLen));
        const pLen = this.u32();
        const points = this.f32Array(pLen);
        const flags = this.u8();
        return {
          kind: "ClipPath",
          verbs,
          points,
          antialias: (flags & 1) !== 0,
          difference: (flags & 2) !== 0,
          evenOdd: (flags & 4) !== 0,
          inverse: (flags & 8) !== 0,
        };
      }
      case 0x10:
        return { kind: "DrawRect", rect: this.rect(), paint: this.paint() };
      case 0x11:
        return {
          kind: "DrawRRect",
          rect: this.rect(),
          rx: this.f32(),
          ry: this.f32(),
          paint: this.paint(),
        };
      case 0x18:
        return {
          kind: "DrawDRRect",
          outer: this.rect(),
          outerRx: this.f32(),
          outerRy: this.f32(),
          inner: this.rect(),
          innerRx: this.f32(),
          innerRy: this.f32(),
          paint: this.paint(),
        };
      case 0x19:
        return {
          kind: "DrawOval",
          rect: this.rect(),
          paint: this.paint(),
        };
      case 0x12:
        return {
          kind: "DrawCircle",
          cx: this.f32(),
          cy: this.f32(),
          radius: this.f32(),
          paint: this.paint(),
        };
      case 0x13:
        return {
          kind: "DrawLine",
          x0: this.f32(),
          y0: this.f32(),
          x1: this.f32(),
          y1: this.f32(),
          paint: this.paint(),
        };
      case 0x14: {
        const vLen = this.u32();
        const verbs = new Uint8Array(this.slice(vLen));
        const pLen = this.u32();
        const points = this.f32Array(pLen);
        const pathFlags = this.u8();
        const paint = this.paint();
        return {
          kind: "DrawPath",
          verbs,
          points,
          evenOdd: (pathFlags & 1) !== 0,
          inverse: (pathFlags & 2) !== 0,
          paint,
        };
      }
      case 0x15:
        return {
          kind: "DrawImageRect",
          imageId: this.u64(),
          src: this.rect(),
          dst: this.rect(),
          sampling: this.u8(),
          alpha: this.u8(),
        };
      case 0x16: {
        const fontId = this.u64();
        const size = this.f32();
        const originX = this.f32();
        const originY = this.f32();
        const paint = this.paint();
        const count = this.u16();
        const glyphs = this.u16Array(count);
        const positions = this.f32Array(count * 2);
        return { kind: "DrawGlyphs", fontId, size, originX, originY, paint, glyphs, positions };
      }
      case 0x17:
        return {
          kind: "DrawText",
          fontId: this.u64(),
          size: this.f32(),
          x: this.f32(),
          y: this.f32(),
          paint: this.paint(),
          text: this.str(),
        };
      default:
        throw new Error(`Unknown PaintOp opcode 0x${op.toString(16)}`);
    }
  }
}

const TAB_KINDS: readonly TabKind[] = [
  "tab",
  "extension_popup",
  "extension_side_panel",
  "offscreen_document",
];

function decodeTabKind(raw: number): TabKind {
  const kind = TAB_KINDS[raw];
  if (!kind) throw new Error(`Unknown TabKind ${raw}`);
  return kind;
}

export class DisplayListOpStream {
  private readonly reader: BinReader;
  readonly opCount: number;
  index = 0;

  constructor(lazy: LazyDisplayListOps) {
    this.reader = new BinReader(lazy.bytes);
    this.opCount = lazy.opCount;
  }

  hasNext(): boolean {
    return this.index < this.opCount;
  }

  next(): PaintOp {
    this.index += 1;
    return this.reader.paintOp();
  }
}

export function decodeDisplayListOps(lazy: LazyDisplayListOps): PaintOp[] {
  const reader = new BinReader(lazy.bytes);
  const ops: PaintOp[] = new Array(lazy.opCount);
  for (let i = 0; i < lazy.opCount; i++) {
    ops[i] = reader.paintOp();
  }
  return ops;
}

/**
 * A scroll node's input byte (bvs_proto::ScrollInput::to_bits): bit 0 user-scrollable x, bit 1
 * y, bit 2 inner viewport, bit 3 outer viewport, bits 4-5 overscroll-behavior x, bits 6-7 y.
 */
export function scrollInputFromBits(bits: number): ScrollInput {
  const overscroll = (v: number): OverscrollBehavior =>
    (v & 3) === 1 ? "contain" : (v & 3) === 2 ? "none" : "auto";
  return {
    userScrollableX: (bits & 1) !== 0,
    userScrollableY: (bits & 2) !== 0,
    innerViewport: (bits & 4) !== 0,
    outerViewport: (bits & 8) !== 0,
    overscrollX: overscroll(bits >> 4),
    overscrollY: overscroll(bits >> 6),
  };
}

const FLAG_ZSTD = 1 << 0;
/** The payload is a patch against one received before (see `patch.ts`). */
const FLAG_PATCH = 1 << 1;
const ENVELOPE_HEADER_LEN = 10;
/** Size of an encoded `TextCaret`. */
const TEXT_CARET_BYTES = 76;

export interface ServerEnvelope {
  msgType: number;
  meta: number;
  patch: boolean;
  /** Decompressed; a view of the frame if it was not compressed. */
  payload: Uint8Array;
}

export function readServerEnvelope(frame: ArrayBuffer): ServerEnvelope {
  const r = new BinReader(frame);
  const magic = r.u16();
  if (magic !== BVS_MAGIC) throw new Error(`Bad BVS magic 0x${magic.toString(16)}`);
  const version = r.u8();
  if (version !== BVS_VERSION) throw new Error(`Unsupported BVS version ${version}`);
  const msgType = r.u8();
  const flags = r.u8();
  const meta = r.u8(); // reserved / media_flags
  const payloadLen = r.u32();
  if (payloadLen !== r.remaining()) {
    throw new RangeError(`BVS payload length mismatch: header=${payloadLen}, actual=${r.remaining()}`);
  }
  const body = r.slice(payloadLen);
  const payload = (flags & FLAG_ZSTD) !== 0 ? zstdDecompress(body) : body;
  return { msgType, meta, patch: (flags & FLAG_PATCH) !== 0, payload };
}

/** `payload` as an uncompressed frame. */
export function encodeServerEnvelope(msgType: number, payload: Uint8Array): ArrayBuffer {
  const frame = new Uint8Array(ENVELOPE_HEADER_LEN + payload.length);
  const view = new DataView(frame.buffer);
  view.setUint16(0, BVS_MAGIC, true);
  view.setUint8(2, BVS_VERSION);
  view.setUint8(3, msgType);
  view.setUint32(6, payload.length, true);
  frame.set(payload, ENVELOPE_HEADER_LEN);
  return frame.buffer;
}

interface DecodeOptions {
  lazyDisplayLists?: boolean;
}

export function decodeServerMessage(buf: ArrayBuffer, opts?: DecodeOptions): ServerMessage {
  return decodeServerEnvelope(readServerEnvelope(buf), opts);
}

export function decodeServerEnvelope(envelope: ServerEnvelope, opts?: DecodeOptions): ServerMessage {
  const { msgType, meta, patch, payload } = envelope;
  if (patch) throw new Error("A patch needs a MessageDecoder (patch.ts)");
  const p = new BinReader(payload);

  switch (msgType) {
    case 0x01:
      return {
        kind: "HelloAck",
        sessionId: p.str(),
        serverTimeUs: p.u64(),
        capabilities: p.u32(),
      };
    case 0x02: {
      const fontId = p.u64();
      const ttcIndex = p.u32();
      const familyHint = p.str();
      const axisCount = p.u16();
      const axes: Array<{ tag: number; value: number }> = [];
      for (let i = 0; i < axisCount; i++) {
        axes.push({ tag: p.u32(), value: p.f32() });
      }
      const dataLen = p.u32();
      const data = new Uint8Array(p.slice(dataLen));
      return { kind: "DefineFont", fontId, ttcIndex, familyHint, axes, data };
    }
    case 0x03: {
      const imageId = p.u64();
      const encoding = p.u8();
      const width = p.u32();
      const height = p.u32();
      const dataLen = p.u32();
      const data = new Uint8Array(p.slice(dataLen));
      return { kind: "DefineImage", imageId, encoding, width, height, data };
    }
    case 0x04: {
      const displayListId = p.u64();
      const bounds = p.rect();
      const opCount = p.u32();
      const opsLen = p.u32();
      const rawOps = p.slice(opsLen);
      if (opts?.lazyDisplayLists) {
        return {
          kind: "DefineDisplayList",
          displayListId,
          bounds,
          ops: [],
          lazyOps: { opCount, bytes: rawOps },
        };
      }
      const opsReader = new BinReader(rawOps);
      const ops: PaintOp[] = new Array(opCount);
      for (let i = 0; i < opCount; i++) {
        ops[i] = opsReader.paintOp();
      }
      return { kind: "DefineDisplayList", displayListId, bounds, ops };
    }
    case 0x05: {
      const fc = p.u16();
      const fonts: bigint[] = [];
      for (let i = 0; i < fc; i++) fonts.push(p.u64());
      const ic = p.u16();
      const images: bigint[] = [];
      for (let i = 0; i < ic; i++) images.push(p.u64());
      const dc = p.u16();
      const displayLists: bigint[] = [];
      for (let i = 0; i < dc; i++) displayLists.push(p.u64());
      return { kind: "EvictResources", fonts, images, displayLists };
    }
    case 0x06: {
      const frameSeq = p.u64();
      const ackInputSeq = p.u64();
      const viewportW = p.f32();
      const viewportH = p.f32();
      const dpr = p.f32();
      const clearColor = p.u32();
      const snCount = p.u16();
      const scrollNodes: ScrollNode[] = new Array(snCount);
      for (let i = 0; i < snCount; i++) {
        scrollNodes[i] = {
          scrollId: p.u32(),
          parentScrollId: p.u32(),
          viewportRect: p.rect(),
          contentW: p.f32(),
          contentH: p.f32(),
          scrollX: p.f32(),
          scrollY: p.f32(),
        };
      }
      const lCount = p.u16();
      const layers: LayerQuad[] = new Array(lCount);
      for (let i = 0; i < lCount; i++) {
        const layerId = p.u32();
        const scrollId = p.u32();
        const clipScrollId = p.u32();
        const kindTag = p.u8();
        const opacity = p.f32();
        const transform = p.matrix();
        const clipRect = p.optRect();
        let payloadKind: LayerQuad["payload"];
        if (kindTag === 0) {
          payloadKind = { kind: "DisplayList", displayListId: p.u64() };
        } else if (kindTag === 1) {
          payloadKind = { kind: "SolidColor", rect: p.rect(), color: p.u32() };
        } else {
          payloadKind = { kind: "ExternalTexture", surfaceId: p.u64(), dstRect: p.rect() };
        }
        const blendMode = p.u8();
        const filterBlurSigma = p.f32();
        const backdropBlurSigma = p.f32();
        layers[i] = {
          layerId,
          scrollId,
          clipScrollId,
          opacity,
          transform,
          clipRect,
          payload: payloadKind,
          blendMode,
          filterBlurSigma,
          backdropBlurSigma,
        };
      }
      if (p.remaining() >= 2) {
        const stickyCount = p.u16();
        for (let i = 0; i < stickyCount && p.remaining() >= 22; i++) {
          const layerIdx = p.u16();
          const st = {
            scrollId: p.u32(),
            startX: p.f32(),
            endX: p.f32(),
            startY: p.f32(),
            endY: p.f32(),
          };
          if (layerIdx < layers.length) {
            layers[layerIdx].sticky = st;
          }
        }
      }
      if (p.remaining() >= 2) {
        const inputCount = p.u16();
        for (let i = 0; i < inputCount && p.remaining() >= 1; i++) {
          const input = scrollInputFromBits(p.u8());
          if (i < scrollNodes.length) scrollNodes[i].input = input;
        }
      }
      const textCaret: TextCaret | null =
        p.remaining() >= TEXT_CARET_BYTES
          ? {
              fieldId: p.u32(),
              length: p.u32(),
              room: p.u32(),
              left: p.f32(),
              x: p.f32(),
              baseline: p.f32(),
              top: p.f32(),
              bottom: p.f32(),
              clip: p.rect(),
              color: p.u32(),
              caretColor: p.u32(),
              letterSpacing: p.f32(),
              alphabetId: p.u64(),
              lastPress: p.u64(),
            }
          : null;
      return {
        kind: "SceneFrame",
        frameSeq,
        ackInputSeq,
        viewportW,
        viewportH,
        dpr,
        clearColor,
        scrollNodes,
        layers,
        textCaret,
      };
    }
    case 0x07:
      return {
        kind: "PageMeta",
        url: p.str(),
        title: p.str(),
        cursor: p.u8(),
        canGoBack: p.u8() !== 0,
        canGoForward: p.u8() !== 0,
        isLoading: p.u8() !== 0,
      };
    case 0x08:
      return {
        kind: "ClipboardCopy",
        text: p.str(),
      };
    case 0x09: {
      const activeTabId = p.u32();
      const count = p.u16();
      const tabs: TabInfo[] = new Array(count);
      for (let i = 0; i < count; i++) {
        tabs[i] = {
          tabId: p.u32(),
          kind: decodeTabKind(p.u8()),
          title: p.str(),
          url: p.str(),
          isLoading: p.u8() !== 0,
          faviconUrl: p.str(),
          extensionId: p.str(),
        };
      }
      return { kind: "TabList", activeTabId, tabs };
    }
    case 0x0a: {
      const treeSeq = p.u64();
      const focusedNodeId = p.u32();
      const count = p.u32();
      const nodes: AxNode[] = new Array(count);
      for (let i = 0; i < count; i++) {
        nodes[i] = {
          nodeId: p.u32(),
          parentId: p.u32(),
          backendDomNodeId: p.u32(),
          role: p.str(),
          name: p.str(),
          description: p.str(),
          value: p.str(),
          bounds: p.optRect(),
          flags: p.u16(),
          headingLevel: p.u8(),
          live: p.u8(),
          href: p.str(),
        };
      }
      return { kind: "AccessibilityTree", treeSeq, focusedNodeId, nodes };
    }
    case 0x0b: {
      const surfaceId = p.u64();
      const codec = p.u8();
      const width = p.u32();
      const height = p.u32();
      const timestampUs = p.u64();
      const isKeyframe = p.u8() !== 0;
      const len = p.u32();
      const data = new Uint8Array(p.slice(len));
      return {
        kind: "UpdateExternalTexture",
        surfaceId,
        codec,
        width,
        height,
        timestampUs,
        isKeyframe,
        temporalLayer: meta & 0x03,
        isPassthrough: (meta & 0x08) !== 0,
        data,
      };
    }
    case 0x0c: {
      const streamId = p.u32();
      const codec = p.u8();
      const sampleRate = p.u32();
      const channels = p.u8();
      const timestampUs = p.u64();
      const len = p.u32();
      const data = new Uint8Array(p.slice(len));
      const serverTimeUs = p.remaining() >= 8 ? p.u64() : 0n;
      return {
        kind: "AudioChunk",
        streamId,
        codec,
        sampleRate,
        channels,
        timestampUs,
        data,
        serverTimeUs,
      };
    }
    case 0x0e:
      return {
        kind: "FindResult",
        activeMatch: p.u32(),
        totalMatches: p.u32(),
      };
    case 0x0f: {
      const rect = p.rect();
      const selectedIndex = p.u32() | 0;
      const count = p.u16();
      const options = new Array(count);
      for (let i = 0; i < count; i++) {
        options[i] = {
          index: p.u32(),
          label: p.str(),
          disabled: p.u8() !== 0,
          group: p.str(),
        };
      }
      return { kind: "SelectPopup", rect, selectedIndex, options };
    }
    case 0x10:
      return {
        kind: "FileChooserOpened",
        backendDomNodeId: p.u32(),
        multiple: p.u8() !== 0,
      };
    case 0x11:
      return {
        kind: "DownloadReady",
        downloadId: p.str(),
        filename: p.str(),
        sizeBytes: p.u64(),
      };
    case 0x12: {
      const scrollX = p.f32();
      const scrollY = p.f32();
      const count = p.u16();
      const regions: CursorRegion[] = new Array(count);
      for (let i = 0; i < count; i++) {
        regions[i] = {
          rect: p.rect(),
          cursor: p.u8(),
          flags: p.u8(),
        };
      }
      return { kind: "CursorRegions", scrollX, scrollY, regions };
    }
    case 0x13:
      return {
        kind: "ContextMenu",
        x: p.f32(),
        y: p.f32(),
        linkUrl: p.str(),
        selectionText: p.str(),
        isEditable: p.u8() !== 0,
        canGoBack: p.u8() !== 0,
        canGoForward: p.u8() !== 0,
      };
    case 0x14: {
      const surfaceId = p.u64();
      const configSeq = p.u32();
      const codec = p.u8();
      const codedWidth = p.u32();
      const codedHeight = p.u32();
      const visibleWidth = p.u32();
      const visibleHeight = p.u32();
      const codecString = p.str();
      const descLen = p.u32();
      const description = new Uint8Array(p.slice(descLen));
      return {
        kind: "ConfigureExternalVideo",
        surfaceId,
        configSeq,
        codec,
        codedWidth,
        codedHeight,
        visibleWidth,
        visibleHeight,
        codecString,
        description,
      };
    }
    case 0x15: {
      const surfaceId = p.u64();
      const configSeq = p.u32();
      const timestampUs = p.u64();
      const serverTimeUs = p.remaining() >= 8 ? p.u64() : 0n;
      return {
        kind: "PresentExternalTexture",
        surfaceId,
        configSeq,
        timestampUs,
        serverTimeUs,
      };
    }
    case 0x16: {
      const selfPeerId = p.u32();
      const maxSeats = p.u8();
      const sharedViewportW = p.f32();
      const sharedViewportH = p.f32();
      const count = p.u16();
      const peers = [];
      for (let i = 0; i < count; i++) {
        peers.push({
          peerId: p.u32(),
          seat: p.u8(),
          color: p.u32(),
          name: p.str(),
          tabId: p.u32(),
          viewportW: p.f32(),
          viewportH: p.f32(),
          scrollY: p.f32(),
          cursorX: p.f32(),
          cursorY: p.f32(),
          cursorKind: p.u8(),
          buttons: p.u8(),
          flags: p.u8(),
          clickSeq: p.u32(),
        });
      }
      return {
        kind: "MultiplayerState",
        selfPeerId,
        maxSeats,
        sharedViewportW,
        sharedViewportH,
        peers,
      };
    }
    case 0x17:
      return { kind: "PageWithheld", withheld: p.u8() !== 0 };
    case 0x19: {
      const alphabetId = p.u64();
      const fontId = p.u64();
      const size = p.f32();
      const count = p.u16();
      const glyphs: AlphabetGlyph[] = new Array(count);
      for (let i = 0; i < count; i++) {
        glyphs[i] = { character: p.u16(), glyph: p.u16(), advance: p.f32() };
      }
      return { kind: "DefineAlphabet", alphabetId, fontId, size, glyphs };
    }
    case 0x18: {
      const tabId = p.u32();
      const len = p.u32();
      const payloadJson = textDecoder.decode(p.slice(len));
      return { kind: "CollabState", tabId, payloadJson };
    }
    default:
      throw new Error(`Unknown BVS server message 0x${msgType.toString(16)}`);
  }
}

class BinWriter {
  private buf: ArrayBuffer;
  private view: DataView;
  private bytes: Uint8Array;
  private pos = 0;

  constructor(cap = 128) {
    this.buf = new ArrayBuffer(cap);
    this.view = new DataView(this.buf);
    this.bytes = new Uint8Array(this.buf);
  }

  private ensure(extra: number) {
    if (this.pos + extra <= this.buf.byteLength) return;
    let next = this.buf.byteLength * 2;
    while (next < this.pos + extra) next *= 2;
    const grown = new ArrayBuffer(next);
    new Uint8Array(grown).set(this.bytes.subarray(0, this.pos));
    this.buf = grown;
    this.view = new DataView(this.buf);
    this.bytes = new Uint8Array(this.buf);
  }

  u8(v: number) {
    this.ensure(1);
    this.view.setUint8(this.pos, v);
    this.pos += 1;
  }

  u16(v: number) {
    this.ensure(2);
    this.view.setUint16(this.pos, v, true);
    this.pos += 2;
  }

  u32(v: number) {
    this.ensure(4);
    this.view.setUint32(this.pos, v, true);
    this.pos += 4;
  }

  u64(v: bigint) {
    this.ensure(8);
    this.view.setBigUint64(this.pos, v, true);
    this.pos += 8;
  }

  f32(v: number) {
    this.ensure(4);
    this.view.setFloat32(this.pos, v, true);
    this.pos += 4;
  }

  str(s: string) {
    let encoded = textEncoder.encode(s);
    if (encoded.byteLength > 0xffff) {
      let end = 0xffff;
      // Back up past any UTF-8 continuation bytes (10xxxxxx) so we never split a codepoint.
      while (end > 0 && (encoded[end] & 0xc0) === 0x80) {
        end -= 1;
      }
      encoded = encoded.subarray(0, end);
    }
    this.u16(encoded.byteLength);
    this.ensure(encoded.byteLength);
    this.bytes.set(encoded, this.pos);
    this.pos += encoded.byteLength;
  }

  str32(s: string) {
    const encoded = textEncoder.encode(s);
    this.u32(encoded.byteLength);
    this.ensure(encoded.byteLength);
    this.bytes.set(encoded, this.pos);
    this.pos += encoded.byteLength;
  }

  wrap(msgType: number): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(10 + this.pos);
    const dv = new DataView(out.buffer);
    dv.setUint16(0, BVS_MAGIC, true);
    dv.setUint8(2, BVS_VERSION);
    dv.setUint8(3, msgType);
    dv.setUint8(4, 0);
    dv.setUint8(5, 0);
    dv.setUint32(6, this.pos, true);
    out.set(this.bytes.subarray(0, this.pos), 10);
    return out;
  }
}

export function encodeClientHello(
  viewportW: number,
  viewportH: number,
  dpr: number,
  clientName: string,
): Uint8Array<ArrayBuffer> {
  const w = new BinWriter();
  w.f32(viewportW);
  w.f32(viewportH);
  w.f32(dpr);
  w.str(clientName);
  return w.wrap(0x80);
}

export function encodeViewportResize(viewportW: number, viewportH: number, dpr: number): Uint8Array<ArrayBuffer> {
  const w = new BinWriter();
  w.f32(viewportW);
  w.f32(viewportH);
  w.f32(dpr);
  return w.wrap(0x81);
}

export function encodeNavigate(url: string): Uint8Array<ArrayBuffer> {
  const w = new BinWriter();
  w.str(url);
  return w.wrap(0x82);
}

export function encodePointerEvent(
  seq: bigint,
  kind: 0 | 1 | 2,
  button: number,
  x: number,
  y: number,
  modifiers: number,
): Uint8Array<ArrayBuffer> {
  const w = new BinWriter();
  w.u64(seq);
  w.u8(kind);
  w.u8(button);
  w.f32(x);
  w.f32(y);
  w.u8(modifiers);
  return w.wrap(0x83);
}

export function encodeScrollEvent(
  seq: bigint,
  scrollId: number,
  x: number,
  y: number,
  deltaX: number,
  deltaY: number,
  predictedX: number,
  predictedY: number,
): Uint8Array<ArrayBuffer> {
  const w = new BinWriter();
  w.u64(seq);
  w.u32(scrollId);
  w.f32(x);
  w.f32(y);
  w.f32(deltaX);
  w.f32(deltaY);
  w.f32(predictedX);
  w.f32(predictedY);
  return w.wrap(0x84);
}

export function encodeKeyEvent(
  seq: bigint,
  kind: 0 | 1,
  modifiers: number,
  code: string,
  key: string,
  text: string,
): Uint8Array<ArrayBuffer> {
  const w = new BinWriter();
  w.u64(seq);
  w.u8(kind);
  w.u8(modifiers);
  w.str(code);
  w.str(key);
  w.str(text);
  return w.wrap(0x85);
}

export function encodeNavAction(action: 0 | 1 | 2): Uint8Array<ArrayBuffer> {
  const w = new BinWriter();
  w.u8(action);
  return w.wrap(0x86);
}

export function encodeClipboardPaste(text: string): Uint8Array<ArrayBuffer> {
  const w = new BinWriter();
  w.str(text);
  return w.wrap(0x87);
}

export function encodeTabCreate(url: string): Uint8Array<ArrayBuffer> {
  const w = new BinWriter();
  w.str(url);
  return w.wrap(0x88);
}

export function encodeTabSelect(tabId: number): Uint8Array<ArrayBuffer> {
  const w = new BinWriter();
  w.u32(tabId);
  return w.wrap(0x89);
}

export function encodeTabClose(tabId: number): Uint8Array<ArrayBuffer> {
  const w = new BinWriter();
  w.u32(tabId);
  return w.wrap(0x8a);
}

export function encodeA11yAction(
  backendDomNodeId: number,
  action: A11yActionKind,
  value = "",
): Uint8Array<ArrayBuffer> {
  const w = new BinWriter();
  w.u32(backendDomNodeId);
  w.u8(action);
  w.str(value);
  return w.wrap(0x8b);
}

export function encodeFindInPage(query: string, forward: boolean, next: boolean): Uint8Array<ArrayBuffer> {
  const w = new BinWriter();
  w.str(query);
  w.u8(forward ? 1 : 0);
  w.u8(next ? 1 : 0);
  return w.wrap(0x8c);
}

export function encodeSelectOption(index: number): Uint8Array<ArrayBuffer> {
  const w = new BinWriter();
  w.u32(index >>> 0);
  return w.wrap(0x8d);
}

export function encodeContextMenuRequest(x: number, y: number): Uint8Array<ArrayBuffer> {
  const w = new BinWriter();
  w.f32(x);
  w.f32(y);
  return w.wrap(0x8e);
}

export function encodeMediaFeedback(
  lastMileKbps: number,
  supportedCodecs: number,
  requestKeyframeSurfaceId = 0n,
): Uint8Array<ArrayBuffer> {
  const w = new BinWriter();
  w.u32(Math.max(0, Math.round(lastMileKbps)) >>> 0);
  w.u8(supportedCodecs & 0xff);
  w.u64(requestKeyframeSurfaceId);
  return w.wrap(0x8f);
}

export function encodePresenceUpdate(name: string, cursorVisible: 0 | 1 | 2): Uint8Array<ArrayBuffer> {
  const w = new BinWriter();
  w.str(name);
  w.u8(cursorVisible);
  return w.wrap(0x90);
}

export function encodeMultiplayerScroll(scrollY: number): Uint8Array<ArrayBuffer> {
  const w = new BinWriter();
  w.f32(scrollY);
  return w.wrap(0x91);
}

export function encodeCollabAction(payloadJson: string): Uint8Array<ArrayBuffer> {
  const w = new BinWriter();
  w.str32(payloadJson);
  return w.wrap(0x92);
}
