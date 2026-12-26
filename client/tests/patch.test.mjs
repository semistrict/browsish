import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { decodeServerMessage, encodeServerEnvelope, readServerEnvelope } from "../src/bvs/codec.ts";
import { MessageDecoder, MissingBaseError } from "../src/bvs/patch.ts";
import { ResourceMirror } from "../src/recorder/mirror.ts";

// Patches the server made: crates/bvs-proto/src/patch.rs says what a line holds, and its
// `display_list` is this one's twin.
const FIXTURE = new URL("../../crates/bvs-proto/tests/fixtures/display_list_patches.txt", import.meta.url);
const ID = 7n;
const HEADER_BYTES = 32;
const OP_BYTES = 9;
const OP_TRANSLATE = 0x04;

/** A `DefineDisplayList` of `rows` rows, the `edited` one moved. */
function displayList(rows, edited) {
  const payload = new Uint8Array(HEADER_BYTES + rows * OP_BYTES);
  const view = new DataView(payload.buffer);
  view.setBigUint64(0, ID, true);
  [0, 0, 800, 600].forEach((edge, i) => view.setFloat32(8 + i * 4, edge, true));
  view.setUint32(24, rows, true);
  view.setUint32(28, rows * OP_BYTES, true);
  for (let row = 0; row < rows; row++) {
    const at = HEADER_BYTES + row * OP_BYTES;
    view.setUint8(at, OP_TRANSLATE);
    view.setFloat32(at + 1, ((row * 7919) % 1009) / 7, true);
    view.setFloat32(at + 5, row === edited ? -1 : row * Math.fround(18.4), true);
  }
  return encodeServerEnvelope(0x04, payload);
}

const evict = (...displayLists) => {
  const payload = new Uint8Array(6 + displayLists.length * 8);
  const view = new DataView(payload.buffer);
  view.setUint16(4, displayLists.length, true);
  displayLists.forEach((id, i) => view.setBigUint64(6 + i * 8, id, true));
  return encodeServerEnvelope(0x05, payload);
};

const patches = readFileSync(FIXTURE, "utf8")
  .trim()
  .split("\n")
  .map((line) => {
    const [rows, edited, hex] = line.split(" ");
    return { rows: Number(rows), edited: Number(edited), frame: new Uint8Array(Buffer.from(hex, "hex")).buffer };
  });
const payload = (frame) => Buffer.from(readServerEnvelope(frame).payload);

test("a chain of patches restores every version of a display list", () => {
  const sizes = [...new Set(patches.map((p) => p.rows))];
  assert.deepEqual(sizes, [2, 500, 40_000]);
  for (const rows of sizes) {
    const decoder = new MessageDecoder();
    assert.equal(decoder.decode(displayList(rows)).restoredFrame, undefined);
    for (const { edited, frame } of patches.filter((p) => p.rows === rows)) {
      const msg = decoder.decode(frame);
      const whole = displayList(rows, edited);
      assert.ok(payload(msg.restoredFrame).equals(payload(whole)), `${rows} rows, row ${edited}`);
      const { restoredFrame, ...drawn } = msg;
      assert.deepEqual(drawn, new MessageDecoder().decode(whole));
    }
  }
});

test("a patch needs the version it was made against", () => {
  const { rows, frame } = patches.find((p) => p.rows === 500);
  assert.throws(() => decodeServerMessage(frame), /MessageDecoder/);
  const decoder = new MessageDecoder();
  assert.throws(() => decoder.decode(frame), MissingBaseError);
  decoder.decode(displayList(rows, 9));
  assert.throws(() => decoder.decode(frame), MissingBaseError);
  decoder.decode(displayList(rows));
  decoder.decode(evict(ID));
  assert.throws(() => decoder.decode(frame), MissingBaseError);
  decoder.decode(displayList(rows));
  decoder.decode(frame);
});

test("a recording that starts between patches replays from the whole display list", () => {
  const [first, ...later] = patches.filter((p) => p.rows === 500);
  assert.ok(later.length > 0);
  const live = new MessageDecoder();
  const mirror = new ResourceMirror();
  const receive = (frame) => mirror.observe(live.decode(frame), frame);
  receive(displayList(500));
  receive(first.frame);

  const replay = new MessageDecoder();
  for (const frame of mirror.snapshot().frames()) replay.decode(frame);
  for (const { edited, frame } of later) {
    assert.ok(payload(replay.decode(frame).restoredFrame).equals(payload(displayList(500, edited))));
  }
});
