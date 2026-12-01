import assert from "node:assert/strict";
import test from "node:test";

import { imageShaderMatrix, imageSourceRect } from "../src/renderer/image_geometry.ts";

const declared = [2880, 1620];
const src = [720, 405, 2160, 1215];
const matrix = [0.25, -0.5, 37, 0.75, 0.5, -19];

test("sprite source rectangles map from logical coordinates to decoded pixels", () => {
  assert.deepEqual(imageSourceRect(src, declared, 1440, 810), [360, 202.5, 1080, 607.5]);
});

test("image shader tiles keep their logical transform and translation", () => {
  assert.deepEqual(imageShaderMatrix(matrix, declared, 1440, 810), [
    0.5, -1, 37, 1.5, 1, -19,
  ]);
});

test("rounding the decoded dimensions compensates each axis independently", () => {
  assert.deepEqual(imageSourceRect([0, 0, 300, 101], [300, 101], 150, 50), [
    0, 0, 150, 50,
  ]);
  assert.deepEqual(imageShaderMatrix([1, 1, 0, 1, 1, 0], [300, 101], 150, 50), [
    2, 2.02, 0, 2, 2.02, 0,
  ]);
});

test("images decoded at their logical size preserve their draw coordinates", () => {
  assert.strictEqual(imageSourceRect(src, declared, ...declared), src);
  assert.strictEqual(imageShaderMatrix(matrix, declared, ...declared), matrix);
});
