import assert from "node:assert/strict";
import { shimKeyEvent } from "@browsish/control-plane/key_event_shim";

// Mirrors client/src/bvs/codec.ts encodeKeyEvent.
function keyEvent(kind, code, key, text) {
  const enc = new TextEncoder();
  const parts = [code, key, text].map((s) => enc.encode(s));
  const payloadLen = 10 + parts.reduce((n, p) => n + 2 + p.byteLength, 0);
  const out = new Uint8Array(10 + payloadLen);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, 0x4256, true);
  dv.setUint8(2, 1);
  dv.setUint8(3, 0x85);
  dv.setUint32(6, payloadLen, true);
  dv.setBigUint64(10, 7n, true);
  dv.setUint8(18, kind);
  dv.setUint8(19, 1);
  let at = 20;
  for (const p of parts) {
    dv.setUint16(at, p.byteLength, true);
    out.set(p, at + 2);
    at += 2 + p.byteLength;
  }
  return out;
}

// Punctuation loses its key, keeps code and text, and the header length stays consistent.
assert.deepEqual(shimKeyEvent(keyEvent(0, "Period", ".", ".")), keyEvent(0, "Period", "", "."));
assert.deepEqual(shimKeyEvent(keyEvent(1, "Period", ".", "")), keyEvent(1, "Period", "", ""));
assert.deepEqual(shimKeyEvent(keyEvent(0, "Quote", "'", "'")), keyEvent(0, "Quote", "", "'"));
assert.deepEqual(shimKeyEvent(keyEvent(0, "Digit2", "@", "@")), keyEvent(0, "Digit2", "@", "@"));
assert.deepEqual(shimKeyEvent(keyEvent(0, "BracketLeft", "{", "{")), keyEvent(0, "BracketLeft", "", "{"));
// Mobile soft-keyboard taps carry no code.
assert.deepEqual(shimKeyEvent(keyEvent(0, "", ".", ".")), keyEvent(0, "", "", "."));
assert.deepEqual(shimKeyEvent(keyEvent(0, "", "é", "é")), keyEvent(0, "", "", "é"));

// Keys the old server already maps correctly pass through untouched.
for (const [code, key, text] of [
  ["KeyA", "a", "a"],
  ["Digit1", "1", "1"],
  ["Backspace", "Backspace", ""],
  ["ArrowLeft", "ArrowLeft", ""],
  ["Space", " ", " "],
  ["", "a", "a"],
  ["Numpad1", "1", "1"],
]) {
  const frame = keyEvent(0, code, key, text);
  assert.equal(shimKeyEvent(frame), frame, `${code}/${key} must pass through`);
}

// Other messages and malformed frames pass through untouched.
const hello = new Uint8Array([0x56, 0x42, 1, 0x80, 0, 0, 0, 0, 0, 0]);
assert.equal(shimKeyEvent(hello), hello);
const truncated = keyEvent(0, "Period", ".", ".").subarray(0, 24);
assert.equal(shimKeyEvent(truncated), truncated);

console.log("key event shim tests passed");
