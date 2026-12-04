import assert from "node:assert/strict";
import test from "node:test";

import {
  computeSceneFit,
  scenePointToView,
  viewPointToScene,
} from "../src/renderer/viewport.ts";

test("matched viewport returns exact 1:1 identity fit without letterboxing", () => {
  const fit = computeSceneFit(390, 740, 390, 740);
  assert.deepEqual(fit, { scale: 1, offsetX: 0, offsetY: 0, letterboxed: false });
});

test("portrait scene in landscape viewport scales uniformly and centers horizontally", () => {
  const fit = computeSceneFit(844, 330, 390, 740);
  assert.equal(fit.letterboxed, true);
  assert.ok(Math.abs(fit.scale - 330 / 740) < 1e-9);
  assert.equal(fit.offsetY, 0);
  const expectedDrawnW = 390 * fit.scale;
  assert.ok(Math.abs(fit.offsetX - (844 - expectedDrawnW) / 2) < 1e-9);
});

test("landscape scene in portrait viewport scales uniformly and centers vertically", () => {
  const fit = computeSceneFit(390, 740, 844, 330);
  assert.equal(fit.letterboxed, true);
  assert.ok(Math.abs(fit.scale - 390 / 844) < 1e-9);
  assert.equal(fit.offsetX, 0);
  const expectedDrawnH = 330 * fit.scale;
  assert.ok(Math.abs(fit.offsetY - (740 - expectedDrawnH) / 2) < 1e-9);
});

test("viewPointToScene and scenePointToView are exact inverses under letterbox + zoom", () => {
  const fit = computeSceneFit(844, 330, 390, 740);
  const zoom = { scale: 2.0, panX: -120, panY: -45 };
  const orig = { x: 195, y: 370 };
  const view = scenePointToView(zoom, fit, orig.x, orig.y);
  const back = viewPointToScene(zoom, fit, view.x, view.y);
  assert.ok(Math.abs(back.x - orig.x) < 1e-9);
  assert.ok(Math.abs(back.y - orig.y) < 1e-9);
});
