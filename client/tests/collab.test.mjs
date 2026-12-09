import assert from "node:assert/strict";
import test from "node:test";
import { decodeServerMessage, encodeCollabAction } from "../src/bvs/codec.ts";
import {
  buildArrowHeadPath,
  buildSmoothSvgPath,
  pageKeyFromUrl,
  renderProceduralAvatarSvg,
} from "../src/collab.ts";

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

test("renderProceduralAvatarSvg is deterministic and safe for arbitrary seeds", () => {
  const a1 = renderProceduralAvatarSvg("Ada Lovelace", "#38bdf8");
  const a2 = renderProceduralAvatarSvg("Ada Lovelace", "#38bdf8");
  const b = renderProceduralAvatarSvg("Grace Hopper", "#fb7185");
  assert.equal(a1, a2);
  assert.notEqual(a1, b);
  assert.ok(a1.startsWith("<svg "));
  assert.ok(a1.endsWith("</svg>"));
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
