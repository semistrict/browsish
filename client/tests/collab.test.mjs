import assert from "node:assert/strict";
import test from "node:test";
import { decodeServerMessage, encodeCollabAction } from "../src/bvs/codec.ts";
import {
  buildArrowHeadPath,
  buildMarkSignature,
  buildSmoothSvgPath,
  CollabController,
  computeVectorShapeBounds,
  docPointToView,
  pageKeyFromUrl,
  renderProceduralAvatarSvg,
  shouldUseGpuSvgLayer,
  unionDocBounds,
  viewPointToDoc,
} from "../src/collab.ts";
import { computeMultiplayerSceneFit, computeSceneFit } from "../src/renderer/viewport.ts";

test("pageKeyFromUrl strips URL hashes while preserving origin, path, and query", () => {
  assert.equal(
    pageKeyFromUrl("https://news.ycombinator.com/item?id=123#comment-45"),
    "https://news.ycombinator.com/item?id=123",
  );
  assert.equal(
    pageKeyFromUrl("https://en.wikipedia.org/wiki/Web_browser#History"),
    "https://en.wikipedia.org/wiki/Web_browser",
  );
  assert.equal(pageKeyFromUrl("browsish://demo#top"), "browsish://demo");
  assert.equal(pageKeyFromUrl(""), "");
});

test("buildSmoothSvgPath and buildArrowHeadPath generate valid SVG geometry", () => {
  assert.equal(buildSmoothSvgPath([]), "");
  assert.match(buildSmoothSvgPath([[10, 20], [50, 80]]), /^M 10 20 L 50 80$/);
  const smooth = buildSmoothSvgPath([
    [0, 0],
    [20, 10],
    [40, 30],
    [60, 20],
  ]);
  assert.ok(smooth.startsWith("M 0 0 Q "), smooth);
  assert.ok(smooth.endsWith(" L 60 20"), smooth);

  const head = buildArrowHeadPath(0, 0, 100, 0, 12);
  assert.ok(head.includes("L 100 0 L"), head);
  assert.equal(buildArrowHeadPath(5, 5, 5, 5, 12), "");
});

test("renderProceduralAvatarSvg uses Bouncer avatar spec when valid and falls back safely", () => {
  const a1 = renderProceduralAvatarSvg("Ada Lovelace", "#38bdf8");
  const a2 = renderProceduralAvatarSvg("Ada Lovelace", "#38bdf8");
  const b = renderProceduralAvatarSvg("Grace Hopper", "#fb7185");
  assert.equal(a1, a2);
  assert.notEqual(a1, b);
  assert.ok(a1.startsWith("<svg "));
  assert.ok(a1.endsWith("</svg>"));

  const bouncerAvatar = {
    style: "critter",
    shape: "circle",
    palette: ["#ff8fab", "#ffd166", "#06d6a0"],
    seed: "AAAAAAAAAAAAAAAAAAAAAA",
    color: "#ff8fab",
    url: "https://bouncer.semistrict.com/avatar/v1/critter/circle/ff8fab.ffd166.06d6a0/AAAAAAAAAAAAAAAAAAAAAA.svg",
  };
  const bouncerSvg = renderProceduralAvatarSvg("Ada Lovelace", "#38bdf8", bouncerAvatar);
  assert.ok(bouncerSvg.startsWith("<svg "));
  assert.ok(bouncerSvg.endsWith("</svg>"));
  assert.notEqual(bouncerSvg, a1);
  assert.ok(bouncerSvg.includes("<title>Ada Lovelace</title>"));
});

test("BVS codec encodes CollabAction (0x92) and decodes CollabState (0x18)", () => {
  const payload = JSON.stringify({ type: "send_chat", tabId: 2, text: "Hello tab!" });
  const encoded = encodeCollabAction(payload);
  assert.equal(encoded[0], 0x56);
  assert.equal(encoded[1], 0x42);
  assert.equal(encoded[2], 1);
  assert.equal(encoded[3], 0x92);

  // Hand-build a CollabState (0x18) server frame matching Rust's wire format:
  // 10-byte envelope + u32 tabId + u32 byteLen + UTF-8 JSON bytes
  const stateJson = JSON.stringify({
    tabId: 2,
    marks: [],
    chat: [{ id: 1, authorPeerId: 1, authorName: "Ada", text: "Hello tab!" }],
    typingPeers: [],
  });
  const jsonBytes = new TextEncoder().encode(stateJson);
  const bodyLen = 4 + 4 + jsonBytes.byteLength;
  const buf = new Uint8Array(10 + bodyLen);
  const view = new DataView(buf.buffer);
  buf[0] = 0x56;
  buf[1] = 0x42;
  buf[2] = 1;
  buf[3] = 0x18;
  buf[4] = 0;
  buf[5] = 0;
  view.setUint32(6, bodyLen, true);
  view.setUint32(10, 2, true);
  view.setUint32(14, jsonBytes.byteLength, true);
  buf.set(jsonBytes, 18);

  const decoded = decodeServerMessage(buf);
  assert.equal(decoded.kind, "CollabState");
  assert.equal(decoded.tabId, 2);
  assert.equal(decoded.payloadJson, stateJson);
});

test("docPointToView and viewPointToDoc match CanvasKit composite math across solo, multiplayer, and zoom", () => {
  // Solo scroll + zoom
  const soloFit = computeSceneFit(1200, 800, 1200, 800);
  const zoom = { scale: 1.5, panX: -120, panY: -80 };
  const localScrollX = 45.25;
  const localScrollY = 612.5;
  const soloT = {
    scale: soloFit.scale * zoom.scale,
    originX: (soloFit.offsetX - localScrollX * soloFit.scale) * zoom.scale + zoom.panX,
    originY: (soloFit.offsetY - localScrollY * soloFit.scale) * zoom.scale + zoom.panY,
    viewportW: 1200,
    viewportH: 800,
  };
  const v1 = docPointToView(soloT, 340.5, 910.25);
  const back1 = viewPointToDoc(soloT, v1.x, v1.y);
  assert.ok(Math.abs(back1.x - 340.5) < 1e-6);
  assert.ok(Math.abs(back1.y - 910.25) < 1e-6);

  // Multiplayer independent scroll with narrower viewport scaling AND carried-over solo localScrollY
  const mpFit = computeMultiplayerSceneFit(900, 700, 1200, 3200, 420.5);
  const mpT = {
    scale: mpFit.scale,
    originX: mpFit.offsetX - 0 * mpFit.scale,
    originY: mpFit.offsetY - 150 * mpFit.scale,
    viewportW: 900,
    viewportH: 700,
  };
  const docPt = { x: 600, y: 1000 };
  const v2 = docPointToView(mpT, docPt.x, docPt.y);
  // Effective sceneY = 1000 - 150 = 850, then shifted by -420.5 and scaled by 900/1200 = 0.75
  assert.ok(Math.abs(v2.x - 600 * 0.75) < 1e-6);
  assert.ok(Math.abs(v2.y - (850 - 420.5) * 0.75) < 1e-6);
  const back2 = viewPointToDoc(mpT, v2.x, v2.y);
  assert.ok(Math.abs(back2.x - docPt.x) < 1e-6);
  assert.ok(Math.abs(back2.y - docPt.y) < 1e-6);
});

test("vector doc bounds and GPU SVG layer promotion select GPU mode for normal spans and fallback for huge/zoomed spans", () => {
  const b1 = computeVectorShapeBounds("pen", 4.5, [
    [100, 200],
    [350, 480],
  ]);
  const b2 = computeVectorShapeBounds("arrow", 4.5, [
    [500, 300],
    [700, 620],
  ]);
  assert.ok(b1 && b2);
  const u = unionDocBounds([b1, b2]);
  assert.ok(u);
  assert.equal(shouldUseGpuSvgLayer(u, 1), true);
  assert.equal(shouldUseGpuSvgLayer(u, 0.75), true);
  // Deep zoom falls back to viewport-sized vector transform for crispness
  assert.equal(shouldUseGpuSvgLayer(u, 2.0), false);

  // Huge sparse vertical span (>4096px) falls back to viewport-sized vector transform
  const far = computeVectorShapeBounds("rect", 4.5, [
    [100, 8000],
    [400, 8200],
  ]);
  const huge = unionDocBounds([b1, far]);
  assert.equal(shouldUseGpuSvgLayer(huge, 1), false);
  assert.equal(shouldUseGpuSvgLayer(null, 1), false);
});

test("buildMarkSignature stays stable for unchanged marks and changes on edits/replies/resolve", () => {
  const base = {
    id: 42,
    pageKey: "https://example.com/",
    authorPeerId: 1,
    authorSeat: 0,
    authorColor: 0xff38bdf8,
    authorName: "Ada",
    createdAtMs: 1000,
    kind: "comment",
    color: "#38bdf8",
    strokeWidth: 4.5,
    points: [[120, 340]],
    text: "Check alignment",
    pinNumber: 1,
    resolved: false,
    replies: [],
  };
  const s1 = buildMarkSignature(base);
  const s2 = buildMarkSignature({ ...base });
  assert.equal(s1, s2);

  const sResolved = buildMarkSignature({ ...base, resolved: true });
  assert.notEqual(s1, sResolved);

  const sReplied = buildMarkSignature({
    ...base,
    replies: [
      {
        id: 1,
        authorPeerId: 2,
        authorSeat: 1,
        authorColor: 0xfffb7185,
        authorName: "Grace",
        createdAtMs: 2000,
        text: "Fixed!",
      },
    ],
  });
  assert.notEqual(s1, sReplied);
});

test("CollabController retains DOM & SVG nodes and performs zero layout reads across scroll ticks", () => {
  const counters = {
    createElement: 0,
    createElementNS: 0,
    replaceChildren: 0,
    layoutReads: 0,
  };

  class FakeClassList {
    constructor() {
      this.set = new Set();
    }
    add(...cls) {
      for (const c of cls) this.set.add(c);
    }
    remove(...cls) {
      for (const c of cls) this.set.delete(c);
    }
    toggle(c, force) {
      if (force === undefined) {
        if (this.set.has(c)) this.set.delete(c);
        else this.set.add(c);
      } else if (force) {
        this.set.add(c);
      } else {
        this.set.delete(c);
      }
    }
    contains(c) {
      return this.set.has(c);
    }
  }

  class FakeEl {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.id = "";
      this.className = "";
      this.classList = new FakeClassList();
      this.dataset = {};
      this.style = {};
      this.attributes = new Map();
      this.children = [];
      this.parentElement = null;
      this.listeners = new Map();
      this.hidden = false;
      this.textContent = "";
      this.innerHTML = "";
      this.value = "";
    }
    get clientWidth() {
      counters.layoutReads += 1;
      return 1200;
    }
    get clientHeight() {
      counters.layoutReads += 1;
      return 800;
    }
    get offsetWidth() {
      counters.layoutReads += 1;
      return 310;
    }
    getBoundingClientRect() {
      counters.layoutReads += 1;
      return { left: 0, top: 0, width: 1200, height: 800 };
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === "class") this.className = String(v);
      if (k === "hidden") this.hidden = true;
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === "hidden") this.hidden = false;
    }
    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    append(...nodes) {
      for (const n of nodes) this.appendChild(n);
    }
    insertBefore(node) {
      return this.appendChild(node);
    }
    replaceChildren(...nodes) {
      counters.replaceChildren += 1;
      for (const c of this.children) c.parentElement = null;
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    }
    replaceWith(next) {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) {
        next.parentElement = this.parentElement;
        this.parentElement.children[idx] = next;
        this.parentElement = null;
      }
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatch(type, ev = {}) {
      for (const fn of this.listeners.get(type) ?? []) {
        fn({ stopPropagation() {}, preventDefault() {}, ...ev });
      }
    }
    closest() {
      return null;
    }
  }

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = {
    createElement(tag) {
      counters.createElement += 1;
      return new FakeEl(tag);
    },
    createElementNS(_ns, tag) {
      counters.createElementNS += 1;
      return new FakeEl(tag);
    },
    getElementById() {
      return null;
    },
  };
  globalThis.window = {
    addEventListener() {},
    setTimeout() {
      return 1;
    },
    clearTimeout() {},
  };

  try {
    const wrap = new FakeEl("main");
    const chrome = new FakeEl("header");
    let transform = { scale: 1, originX: 0, originY: 0, viewportW: 1200, viewportH: 800 };

    const ctrl = new CollabController(
      wrap,
      chrome,
      {
        getViewportTransform: () => transform,
        scrollToDocY: () => {},
        getActiveTabId: () => 1,
        getCurrentUrl: () => "https://example.com/article",
        getCurrentTabTitle: () => "Article",
        getSelfPeerId: () => 1,
        getSelfColorHex: () => "#38bdf8",
        sendCollabAction: () => {},
        focusCanvas: () => {},
      },
      false,
    );

    ctrl.onCollabState(
      1,
      JSON.stringify({
        tabId: 1,
        marks: [
          {
            id: 1,
            pageKey: "https://example.com/article",
            authorPeerId: 1,
            authorSeat: 0,
            authorColor: 0xff38bdf8,
            authorName: "Ada",
            createdAtMs: 1000,
            kind: "pen",
            color: "#38bdf8",
            strokeWidth: 4.5,
            points: [
              [100, 200],
              [220, 260],
              [340, 320],
            ],
            replies: [],
          },
          {
            id: 2,
            pageKey: "https://example.com/article",
            authorPeerId: 1,
            authorSeat: 0,
            authorColor: 0xfffb7185,
            authorName: "Ada",
            createdAtMs: 1100,
            kind: "comment",
            color: "#fb7185",
            strokeWidth: 4.5,
            points: [[420, 300]],
            text: "Check spacing",
            pinNumber: 1,
            resolved: false,
            replies: [],
          },
          {
            id: 3,
            pageKey: "https://example.com/article",
            authorPeerId: 1,
            authorSeat: 0,
            authorColor: 0xff34d399,
            authorName: "Ada",
            createdAtMs: 1200,
            kind: "text",
            color: "#34d399",
            strokeWidth: 4.5,
            points: [[160, 520]],
            text: "Looks crisp",
            replies: [],
          },
        ],
        chat: [],
        typingPeers: [],
      }),
    );

    const overlay = wrap.children[0];
    const svgEl = overlay.children[0];
    const pinsLayer = overlay.children[2];
    assert.equal(pinsLayer.children.length, 2);

    // Click the comment pin to open its floating thread card
    const commentAnchor = pinsLayer.children.find((el) => el.className === "collab-pin-anchor");
    assert.ok(commentAnchor);
    commentAnchor.children[0].dispatch("click");
    const openCard = pinsLayer.children.find((el) => el.className === "collab-pin-card");
    assert.ok(openCard);

    // Reset counters before scrolling 50 sub-pixel frames
    counters.createElement = 0;
    counters.createElementNS = 0;
    counters.replaceChildren = 0;
    counters.layoutReads = 0;

    for (let i = 1; i <= 50; i++) {
      transform = {
        scale: 1,
        originX: 0,
        originY: -(i * 12.25),
        viewportW: 1200,
        viewportH: 800,
      };
      ctrl.reposition();
    }

    assert.equal(counters.createElement, 0, "scroll must not create HTML elements");
    assert.equal(counters.createElementNS, 0, "scroll must not create SVG elements");
    assert.equal(counters.replaceChildren, 0, "scroll must not call replaceChildren()");
    assert.equal(counters.layoutReads, 0, "scroll must not trigger layout reads");

    // Verify open card is the exact same DOM instance (preserving reply input focus/value)
    assert.equal(
      pinsLayer.children.find((el) => el.className === "collab-pin-card"),
      openCard,
    );

    // Verify GPU-composited sub-pixel transform on SVG and retained pin anchor (originY = -612.5)
    assert.match(svgEl.style.transform, /^translate3d\(/);
    // Pin at docY=300 scrolled by -612.5 -> vy = -312.5 (< -160) -> cleanly hidden off-screen
    assert.equal(commentAnchor.hidden, true);
    assert.equal(openCard.hidden, true);

    // Scroll back up to originY = -100.25 -> pin at vy = 199.75 is visible and sub-pixel positioned
    transform = { scale: 1, originX: 0, originY: -100.25, viewportW: 1200, viewportH: 800 };
    ctrl.reposition();
    assert.equal(commentAnchor.hidden, false);
    assert.equal(commentAnchor.style.transform, "translate3d(420.00px, 199.75px, 0)");
    assert.equal(openCard.hidden, false);
    assert.match(openCard.style.transform, /^translate3d\(/);

    // Toggle marks visibility off and back on -> SVG must cleanly reappear
    const dock = wrap.children[1];
    const visBtn = dock.children.find(
      (el) => el.getAttribute("aria-label") === "Toggle annotations visibility",
    );
    assert.ok(visBtn);
    visBtn.dispatch("click");
    assert.equal(svgEl.hidden, true);
    assert.equal(pinsLayer.hidden, true);
    visBtn.dispatch("click");
    assert.equal(svgEl.hidden, false);
    assert.equal(pinsLayer.hidden, false);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});
