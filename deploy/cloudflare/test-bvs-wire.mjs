import test from "node:test";
import assert from "node:assert/strict";
import {
  BvsImageEncoding,
  decodeClientMessage,
  encodeAccessibilityTree,
  encodeClipboardCopy,
  encodeDefineFont,
  encodeDefineImage,
  encodeEvictResources,
  encodeHelloAck,
  encodePageMeta,
  encodeTabList,
  packU64Set,
  parseBvsFramePacket,
  sniffImageEncoding,
} from "@browsish/control-plane/bvs_wire";
import {
  decodeServerMessage,
  encodeA11yAction,
  encodeClientHello,
  encodeClipboardPaste,
  encodeKeyEvent,
  encodeNavAction,
  encodeNavigate,
  encodePointerEvent,
  encodeScrollEvent,
  encodeTabClose,
  encodeTabCreate,
  encodeTabSelect,
  encodeViewportResize,
} from "../../client/src/bvs/codec.ts";

test("server messages encoded by bvs_wire decode identically in client/src/bvs/codec", () => {
  const hello = decodeServerMessage(encodeHelloAck("sess-42", 123456789n, 3).buffer);
  assert.deepEqual(hello, {
    kind: "HelloAck",
    sessionId: "sess-42",
    serverTimeUs: 123456789n,
    capabilities: 3,
  });

  const fontBytes = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0xde, 0xad]);
  const font = decodeServerMessage(
    encodeDefineFont(0x1122334455667788n, 2, "Inter", [{ tag: 0x77676874, value: 700 }], fontBytes)
      .buffer,
  );
  assert.equal(font.kind, "DefineFont");
  assert.equal(font.fontId, 0x1122334455667788n);
  assert.equal(font.ttcIndex, 2);
  assert.equal(font.familyHint, "Inter");
  assert.deepEqual(font.axes, [{ tag: 0x77676874, value: 700 }]);
  assert.deepEqual(font.data, fontBytes);

  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const img = decodeServerMessage(
    encodeDefineImage(99n, BvsImageEncoding.Png, 320, 240, pngBytes).buffer,
  );
  assert.equal(img.kind, "DefineImage");
  assert.equal(img.imageId, 99n);
  assert.equal(img.encoding, BvsImageEncoding.Png);
  assert.equal(img.width, 320);
  assert.equal(img.height, 240);
  assert.deepEqual(img.data, pngBytes);

  const evict = decodeServerMessage(encodeEvictResources([1n], [2n, 3n], [4n]).buffer);
  assert.deepEqual(evict, {
    kind: "EvictResources",
    fonts: [1n],
    images: [2n, 3n],
    displayLists: [4n],
  });

  const meta = decodeServerMessage(
    encodePageMeta({
      url: "https://example.com/",
      title: "Example",
      cursor: 1,
      canGoBack: true,
      canGoForward: false,
      isLoading: true,
    }).buffer,
  );
  assert.deepEqual(meta, {
    kind: "PageMeta",
    url: "https://example.com/",
    title: "Example",
    cursor: 1,
    canGoBack: true,
    canGoForward: false,
    isLoading: true,
  });

  const clip = decodeServerMessage(encodeClipboardCopy("hello world").buffer);
  assert.deepEqual(clip, { kind: "ClipboardCopy", text: "hello world" });

  const tabs = decodeServerMessage(
    encodeTabList(2, [
      { tabId: 1, title: "One", url: "https://one.test/", isLoading: false },
      { tabId: 2, title: "Two", url: "https://two.test/", isLoading: true },
    ]).buffer,
  );
  assert.deepEqual(tabs, {
    kind: "TabList",
    activeTabId: 2,
    tabs: [
      {
        tabId: 1,
        kind: "tab",
        title: "One",
        url: "https://one.test/",
        isLoading: false,
        faviconUrl: "",
        extensionId: "",
      },
      {
        tabId: 2,
        kind: "tab",
        title: "Two",
        url: "https://two.test/",
        isLoading: true,
        faviconUrl: "",
        extensionId: "",
      },
    ],
  });

  const ax = decodeServerMessage(
    encodeAccessibilityTree(7n, 2, [
      {
        nodeId: 1,
        parentId: 0,
        backendDomNodeId: 10,
        role: "RootWebArea",
        name: "Doc",
        description: "",
        value: "",
        bounds: [0, 0, 800, 600],
        flags: 0,
        headingLevel: 0,
        live: 0,
        href: "",
      },
    ]).buffer,
  );
  assert.equal(ax.kind, "AccessibilityTree");
  assert.equal(ax.treeSeq, 7n);
  assert.equal(ax.focusedNodeId, 2);
  assert.equal(ax.nodes.length, 1);
  assert.equal(ax.nodes[0].role, "RootWebArea");
  assert.deepEqual(ax.nodes[0].bounds, [0, 0, 800, 600]);
});

test("client messages encoded by client/src/bvs/codec decode identically in bvs_wire", () => {
  assert.deepEqual(decodeClientMessage(encodeClientHello(1280, 800, 2, "web")), {
    kind: "ClientHello",
    viewportW: 1280,
    viewportH: 800,
    dpr: 2,
    clientName: "web",
  });
  assert.deepEqual(decodeClientMessage(encodeViewportResize(1024, 768, 1.5)), {
    kind: "ViewportResize",
    viewportW: 1024,
    viewportH: 768,
    dpr: 1.5,
  });
  assert.deepEqual(decodeClientMessage(encodeNavigate("https://cloudflare.com")), {
    kind: "Navigate",
    url: "https://cloudflare.com",
  });
  assert.deepEqual(decodeClientMessage(encodePointerEvent(5n, 1, 0x10, 12.5, 34.5, 3)), {
    kind: "PointerEvent",
    seq: 5n,
    eventKind: 1,
    button: 0x10,
    x: 12.5,
    y: 34.5,
    modifiers: 3,
  });
  assert.deepEqual(decodeClientMessage(encodeScrollEvent(6n, 1, 100, 200, 0, 120, 0, 120)), {
    kind: "ScrollEvent",
    seq: 6n,
    scrollId: 1,
    x: 100,
    y: 200,
    deltaX: 0,
    deltaY: 120,
    predictedX: 0,
    predictedY: 120,
  });
  assert.deepEqual(decodeClientMessage(encodeKeyEvent(7n, 0, 1, "KeyA", "A", "A")), {
    kind: "KeyEvent",
    seq: 7n,
    eventKind: 0,
    modifiers: 1,
    code: "KeyA",
    key: "A",
    text: "A",
  });
  assert.deepEqual(decodeClientMessage(encodeNavAction(2)), { kind: "NavAction", action: 2 });
  assert.deepEqual(decodeClientMessage(encodeClipboardPaste("paste")), {
    kind: "ClipboardPaste",
    text: "paste",
  });
  assert.deepEqual(decodeClientMessage(encodeTabCreate("https://a.test")), {
    kind: "TabCreate",
    url: "https://a.test",
  });
  assert.deepEqual(decodeClientMessage(encodeTabSelect(3)), { kind: "TabSelect", tabId: 3 });
  assert.deepEqual(decodeClientMessage(encodeTabClose(3)), { kind: "TabClose", tabId: 3 });
  assert.deepEqual(decodeClientMessage(encodeA11yAction(42, 2, "hello")), {
    kind: "A11yAction",
    backendDomNodeId: 42,
    action: 2,
    value: "hello",
  });
});

test("sniffImageEncoding and packU64Set work as expected", () => {
  assert.equal(sniffImageEncoding(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), BvsImageEncoding.Png);
  assert.equal(sniffImageEncoding(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), BvsImageEncoding.Jpeg);
  assert.equal(
    sniffImageEncoding(new TextEncoder().encode("RIFF\x00\x00\x00\x00WEBP")),
    BvsImageEncoding.Webp,
  );
  assert.equal(
    sniffImageEncoding(new Uint8Array([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66])),
    BvsImageEncoding.Avif,
  );

  const packed = packU64Set([1n, 0xdeadbeefcafebaben]);
  assert.equal(packed.byteLength, 16);
  const dv = new DataView(packed.buffer);
  assert.equal(dv.getBigUint64(0, true), 1n);
  assert.equal(dv.getBigUint64(8, true), 0xdeadbeefcafebaben);
  assert.equal(parseBvsFramePacket(new Uint8Array(4)), null);
});
