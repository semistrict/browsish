// BVS v1 binary wire codec (server-side encoder + client-message decoder) and
// parser for the packed frame packet emitted by kitesurf-core's renderBvsFrame.

export const BVS_MAGIC = 0x4256; // 'B','V' as u16 LE (matches crates/bvs-proto)
export const BVS_VERSION = 1;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const BvsImageEncoding = {
  Png: 0,
  Jpeg: 1,
  Webp: 2,
  Avif: 3,
  Rgba8888: 4,
} as const;

export interface BvsFontAxis {
  tag: number;
  value: number;
}

export interface BvsTabEntry {
  tabId: number;
  title: string;
  url: string;
  isLoading: boolean;
  faviconUrl?: string;
}

export interface BvsAxNode {
  nodeId: number;
  parentId: number;
  backendDomNodeId: number;
  role: string;
  name: string;
  description: string;
  value: string;
  bounds: [number, number, number, number] | null;
  flags: number;
  headingLevel: number;
  live: number;
  href: string;
}

export type ClientMessage =
  | { kind: "ClientHello"; viewportW: number; viewportH: number; dpr: number; clientName: string }
  | { kind: "ViewportResize"; viewportW: number; viewportH: number; dpr: number }
  | { kind: "Navigate"; url: string }
  | {
      kind: "PointerEvent";
      seq: bigint;
      eventKind: 0 | 1 | 2;
      button: number;
      x: number;
      y: number;
      modifiers: number;
    }
  | {
      kind: "ScrollEvent";
      seq: bigint;
      scrollId: number;
      x: number;
      y: number;
      deltaX: number;
      deltaY: number;
      predictedX: number;
      predictedY: number;
    }
  | {
      kind: "KeyEvent";
      seq: bigint;
      eventKind: 0 | 1;
      modifiers: number;
      code: string;
      key: string;
      text: string;
    }
  | { kind: "NavAction"; action: 0 | 1 | 2 }
  | { kind: "ClipboardPaste"; text: string }
  | { kind: "TabCreate"; url: string }
  | { kind: "TabSelect"; tabId: number }
  | { kind: "TabClose"; tabId: number }
  | { kind: "A11yAction"; backendDomNodeId: number; action: number; value: string }
  | { kind: "FindInPage"; query: string; forward: boolean; next: boolean }
  | { kind: "SelectOption"; index: number }
  | { kind: "ContextMenuRequest"; x: number; y: number }
  | { kind: "Other"; msgType: number };

class BinWriter {
  private buf: ArrayBuffer;
  private view: DataView;
  private bytes: Uint8Array;
  private pos = 0;

  constructor(cap = 256) {
    this.buf = new ArrayBuffer(cap);
    this.view = new DataView(this.buf);
    this.bytes = new Uint8Array(this.buf);
  }

  private ensure(extra: number): void {
    if (this.pos + extra <= this.buf.byteLength) return;
    let next = Math.max(256, this.buf.byteLength * 2);
    while (next < this.pos + extra) next *= 2;
    const grown = new ArrayBuffer(next);
    new Uint8Array(grown).set(this.bytes.subarray(0, this.pos));
    this.buf = grown;
    this.view = new DataView(this.buf);
    this.bytes = new Uint8Array(this.buf);
  }

  u8(v: number): void {
    this.ensure(1);
    this.view.setUint8(this.pos, v & 0xff);
    this.pos += 1;
  }

  u16(v: number): void {
    this.ensure(2);
    this.view.setUint16(this.pos, v & 0xffff, true);
    this.pos += 2;
  }

  u32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  u64(v: bigint): void {
    this.ensure(8);
    this.view.setBigUint64(this.pos, BigInt.asUintN(64, v), true);
    this.pos += 8;
  }

  f32(v: number): void {
    this.ensure(4);
    this.view.setFloat32(this.pos, v, true);
    this.pos += 4;
  }

  raw(data: Uint8Array): void {
    this.ensure(data.byteLength);
    this.bytes.set(data, this.pos);
    this.pos += data.byteLength;
  }

  str(s: string): void {
    let encoded = textEncoder.encode(s);
    if (encoded.byteLength > 0xffff) {
      let end = 0xffff;
      while (end > 0 && (encoded[end] & 0xc0) === 0x80) end -= 1;
      encoded = encoded.subarray(0, end);
    }
    this.u16(encoded.byteLength);
    this.raw(encoded);
  }

  optRect(rect: [number, number, number, number] | null): void {
    if (!rect) {
      this.f32(Number.NaN);
      this.f32(Number.NaN);
      this.f32(Number.NaN);
      this.f32(Number.NaN);
    } else {
      this.f32(rect[0]);
      this.f32(rect[1]);
      this.f32(rect[2]);
      this.f32(rect[3]);
    }
  }

  wrap(msgType: number): Uint8Array {
    const out = new Uint8Array(10 + this.pos);
    const dv = new DataView(out.buffer);
    dv.setUint16(0, BVS_MAGIC, true);
    dv.setUint8(2, BVS_VERSION);
    dv.setUint8(3, msgType);
    dv.setUint8(4, 0); // uncompressed
    dv.setUint8(5, 0);
    dv.setUint32(6, this.pos, true);
    out.set(this.bytes.subarray(0, this.pos), 10);
    return out;
  }
}

class BinReader {
  private readonly view: DataView;
  private readonly bytes: Uint8Array;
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

  remaining(): number {
    return Math.max(0, this.bytes.byteLength - this.pos);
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

  slice(len: number): Uint8Array {
    if (len < 0 || this.pos + len > this.bytes.byteLength) {
      throw new RangeError(`EOF: need ${len} bytes at ${this.pos} of ${this.bytes.byteLength}`);
    }
    const out = this.bytes.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }

  str(): string {
    const len = this.u16();
    return textDecoder.decode(this.slice(len));
  }
}

export function decodeClientMessage(buf: ArrayBuffer | Uint8Array): ClientMessage {
  const r = new BinReader(buf);
  const magic = r.u16();
  if (magic !== BVS_MAGIC) throw new Error(`Bad BVS magic 0x${magic.toString(16)}`);
  const version = r.u8();
  if (version !== BVS_VERSION) throw new Error(`Unsupported BVS version ${version}`);
  const msgType = r.u8();
  const _flags = r.u8();
  const _reserved = r.u8();
  const payloadLen = r.u32();
  const payload = r.slice(payloadLen);
  const p = new BinReader(payload);

  switch (msgType) {
    case 0x80:
      return {
        kind: "ClientHello",
        viewportW: p.f32(),
        viewportH: p.f32(),
        dpr: p.f32(),
        clientName: p.str(),
      };
    case 0x81:
      return {
        kind: "ViewportResize",
        viewportW: p.f32(),
        viewportH: p.f32(),
        dpr: p.f32(),
      };
    case 0x82:
      return { kind: "Navigate", url: p.str() };
    case 0x83:
      return {
        kind: "PointerEvent",
        seq: p.u64(),
        eventKind: p.u8() as 0 | 1 | 2,
        button: p.u8(),
        x: p.f32(),
        y: p.f32(),
        modifiers: p.u8(),
      };
    case 0x84:
      return {
        kind: "ScrollEvent",
        seq: p.u64(),
        scrollId: p.u32(),
        x: p.f32(),
        y: p.f32(),
        deltaX: p.f32(),
        deltaY: p.f32(),
        predictedX: p.f32(),
        predictedY: p.f32(),
      };
    case 0x85:
      return {
        kind: "KeyEvent",
        seq: p.u64(),
        eventKind: p.u8() as 0 | 1,
        modifiers: p.u8(),
        code: p.str(),
        key: p.str(),
        text: p.str(),
      };
    case 0x86:
      return { kind: "NavAction", action: p.u8() as 0 | 1 | 2 };
    case 0x87:
      return { kind: "ClipboardPaste", text: p.str() };
    case 0x88:
      return { kind: "TabCreate", url: p.str() };
    case 0x89:
      return { kind: "TabSelect", tabId: p.u32() };
    case 0x8a:
      return { kind: "TabClose", tabId: p.u32() };
    case 0x8b:
      return {
        kind: "A11yAction",
        backendDomNodeId: p.u32(),
        action: p.u8(),
        value: p.str(),
      };
    case 0x8c:
      return {
        kind: "FindInPage",
        query: p.str(),
        forward: p.u8() !== 0,
        next: p.u8() !== 0,
      };
    case 0x8d:
      return { kind: "SelectOption", index: p.u32() };
    case 0x8e:
      return { kind: "ContextMenuRequest", x: p.f32(), y: p.f32() };
    default:
      return { kind: "Other", msgType };
  }
}

export function encodeHelloAck(
  sessionId: string,
  serverTimeUs: bigint,
  capabilities = 0,
): Uint8Array {
  const w = new BinWriter(64);
  w.str(sessionId);
  w.u64(serverTimeUs);
  w.u32(capabilities);
  return w.wrap(0x01);
}

export function encodeDefineFont(
  fontId: bigint,
  ttcIndex: number,
  familyHint: string,
  axes: readonly BvsFontAxis[],
  data: Uint8Array,
): Uint8Array {
  const w = new BinWriter(64 + axes.length * 8 + data.byteLength);
  w.u64(fontId);
  w.u32(ttcIndex);
  w.str(familyHint);
  w.u16(axes.length);
  for (const a of axes) {
    w.u32(a.tag);
    w.f32(a.value);
  }
  w.u32(data.byteLength);
  w.raw(data);
  return w.wrap(0x02);
}

export function encodeDefineImage(
  imageId: bigint,
  encoding: number,
  width: number,
  height: number,
  data: Uint8Array,
): Uint8Array {
  const w = new BinWriter(32 + data.byteLength);
  w.u64(imageId);
  w.u8(encoding);
  w.u32(width);
  w.u32(height);
  w.u32(data.byteLength);
  w.raw(data);
  return w.wrap(0x03);
}

export function encodeEvictResources(
  fonts: readonly bigint[],
  images: readonly bigint[],
  displayLists: readonly bigint[],
): Uint8Array {
  const w = new BinWriter(16 + (fonts.length + images.length + displayLists.length) * 8);
  w.u16(fonts.length);
  for (const id of fonts) w.u64(id);
  w.u16(images.length);
  for (const id of images) w.u64(id);
  w.u16(displayLists.length);
  for (const id of displayLists) w.u64(id);
  return w.wrap(0x05);
}

export function encodePageMeta(meta: {
  url: string;
  title: string;
  cursor?: number;
  canGoBack: boolean;
  canGoForward: boolean;
  isLoading: boolean;
}): Uint8Array {
  const w = new BinWriter(128);
  w.str(meta.url);
  w.str(meta.title);
  w.u8(meta.cursor ?? 0);
  w.u8(meta.canGoBack ? 1 : 0);
  w.u8(meta.canGoForward ? 1 : 0);
  w.u8(meta.isLoading ? 1 : 0);
  return w.wrap(0x07);
}

export function encodeClipboardCopy(text: string): Uint8Array {
  const w = new BinWriter(64 + text.length);
  w.str(text);
  return w.wrap(0x08);
}

export function encodeTabList(activeTabId: number, tabs: readonly BvsTabEntry[]): Uint8Array {
  const w = new BinWriter(64 + tabs.length * 64);
  w.u32(activeTabId);
  w.u16(tabs.length);
  for (const t of tabs) {
    w.u32(t.tabId);
    w.u8(0); // TabKind::Tab
    w.str(t.title);
    w.str(t.url);
    w.u8(t.isLoading ? 1 : 0);
    w.str(t.faviconUrl ?? "");
    w.str(""); // extensionId
  }
  return w.wrap(0x09);
}

export function encodeAccessibilityTree(
  treeSeq: bigint,
  focusedNodeId: number,
  nodes: readonly BvsAxNode[],
): Uint8Array {
  const w = new BinWriter(128 + nodes.length * 64);
  w.u64(treeSeq);
  w.u32(focusedNodeId);
  w.u32(nodes.length);
  for (const n of nodes) {
    w.u32(n.nodeId);
    w.u32(n.parentId);
    w.u32(n.backendDomNodeId);
    w.str(n.role);
    w.str(n.name);
    w.str(n.description);
    w.str(n.value);
    w.optRect(n.bounds);
    w.u16(n.flags);
    w.u8(n.headingLevel);
    w.u8(n.live);
    w.str(n.href);
  }
  return w.wrap(0x0a);
}

export interface ParsedBvsFontDesc {
  fontId: bigint;
  ttcIndex: number;
  axes: BvsFontAxis[];
  source:
    | { kind: "asset"; path: string }
    | { kind: "engineKey"; key: bigint }
    | { kind: "url"; url: string }
    | { kind: "inline"; bytes: Uint8Array };
}

export interface ParsedBvsImageDesc {
  imageId: bigint;
  encoding: number;
  width: number;
  height: number;
  source:
    | { kind: "engineKey"; key: bigint }
    | { kind: "inline"; bytes: Uint8Array };
}

export interface ParsedBvsFramePacket {
  dlId: bigint;
  contentW: number;
  contentH: number;
  scrollX: number;
  scrollY: number;
  opCount: number;
  dlFrame: Uint8Array;
  sceneFrame: Uint8Array;
  newFonts: ParsedBvsFontDesc[];
  newImages: ParsedBvsImageDesc[];
}

export function packU64Set(ids: Iterable<bigint>): Uint8Array {
  const list = Array.isArray(ids) ? ids : Array.from(ids);
  const out = new Uint8Array(list.length * 8);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < list.length; i++) {
    dv.setBigUint64(i * 8, BigInt.asUintN(64, list[i]), true);
  }
  return out;
}

export function sniffImageEncoding(bytes: Uint8Array, fallback: number = BvsImageEncoding.Png): number {
  if (bytes.byteLength >= 4) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      return BvsImageEncoding.Png;
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
      return BvsImageEncoding.Jpeg;
    }
    if (
      bytes.byteLength >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return BvsImageEncoding.Webp;
    }
    if (
      bytes.byteLength >= 12 &&
      bytes[4] === 0x66 &&
      bytes[5] === 0x74 &&
      bytes[6] === 0x79 &&
      bytes[7] === 0x70
    ) {
      return BvsImageEncoding.Avif;
    }
  }
  return fallback;
}

export function parseBvsFramePacket(packet: Uint8Array): ParsedBvsFramePacket | null {
  if (packet.byteLength < 32) return null;
  const r = new BinReader(packet);
  const dlId = r.u64();
  const contentW = r.f32();
  const contentH = r.f32();
  const scrollX = r.f32();
  const scrollY = r.f32();
  const opCount = r.u32();
  const dlLen = r.u32();
  const dlFrame = r.slice(dlLen);
  const sfLen = r.u32();
  const sceneFrame = r.slice(sfLen);

  const fontCount = r.u32();
  const newFonts: ParsedBvsFontDesc[] = new Array(fontCount);
  for (let i = 0; i < fontCount; i++) {
    const fontId = r.u64();
    const ttcIndex = r.u32();
    const axesCount = r.u16();
    const axes: BvsFontAxis[] = new Array(axesCount);
    for (let j = 0; j < axesCount; j++) {
      axes[j] = { tag: r.u32(), value: r.f32() };
    }
    const kind = r.u8();
    const len = r.u32();
    const payload = r.slice(len);
    let source: ParsedBvsFontDesc["source"];
    if (kind === 0) {
      source = { kind: "asset", path: textDecoder.decode(payload) };
    } else if (kind === 1) {
      source = { kind: "engineKey", key: BigInt(textDecoder.decode(payload)) };
    } else if (kind === 2) {
      source = { kind: "url", url: textDecoder.decode(payload) };
    } else {
      source = { kind: "inline", bytes: payload };
    }
    newFonts[i] = { fontId, ttcIndex, axes, source };
  }

  const imageCount = r.u32();
  const newImages: ParsedBvsImageDesc[] = new Array(imageCount);
  for (let i = 0; i < imageCount; i++) {
    const imageId = r.u64();
    const encoding = r.u8();
    const width = r.u32();
    const height = r.u32();
    const kind = r.u8();
    const len = r.u32();
    const payload = r.slice(len);
    let source: ParsedBvsImageDesc["source"];
    if (kind === 0 && payload.byteLength === 8) {
      const dv = new DataView(payload.buffer, payload.byteOffset, 8);
      source = { kind: "engineKey", key: dv.getBigUint64(0, true) };
    } else {
      source = { kind: "inline", bytes: payload };
    }
    newImages[i] = { imageId, encoding, width, height, source };
  }

  return {
    dlId,
    contentW,
    contentH,
    scrollX,
    scrollY,
    opCount,
    dlFrame,
    sceneFrame,
    newFonts,
    newImages,
  };
}
