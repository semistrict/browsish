// The mismatch watch's comparison: where two small pictures of a page differ, and where that is.

import assert from "node:assert/strict";
import test from "node:test";

import { cellsRegion, differingCells } from "../src/report/mismatch_watch.ts";

/** A `w`×`h` gray picture of `value`, with `patch` (x, y, w, h, value) painted on it. */
function gray(w, h, value, patch) {
  const data = new Uint8Array(w * h).fill(value);
  if (patch) {
    for (let y = patch.y; y < patch.y + patch.h; y++) {
      for (let x = patch.x; x < patch.x + patch.w; x++) data[y * w + x] = patch.value;
    }
  }
  return { width: w, height: h, data };
}

test("small differences (antialiasing, JPEG) are not mismatches", () => {
  const a = gray(80, 48, 120);
  const b = gray(80, 48, 140); // 20 levels off everywhere
  assert.equal(differingCells(a, b).size, 0);
  const speck = gray(80, 48, 120, { x: 10, y: 10, w: 2, h: 2, value: 255 }); // 4 px of 64
  assert.equal(differingCells(a, speck).size, 0, "a speck in a cell is not enough");
});

test("a block drawn wrong shows up in its cells, and maps back to the page", () => {
  const a = gray(80, 48, 200);
  const b = gray(80, 48, 200, { x: 16, y: 8, w: 16, h: 8, value: 0 });
  const cells = differingCells(a, b);
  assert.deepEqual([...cells].sort((x, y) => x - y), [12, 13], "row 1, columns 2 and 3");
  assert.deepEqual(cellsRegion(cells, 80, 48, { w: 1280, h: 768 }), { x: 256, y: 128, w: 256, h: 128 });
  assert.equal(cellsRegion([], 80, 48, { w: 1280, h: 768 }), null);
  assert.equal(differingCells(a, gray(40, 48, 0)).size, 0, "pictures of different sizes are not compared");
});
