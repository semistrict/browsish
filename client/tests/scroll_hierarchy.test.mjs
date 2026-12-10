import assert from "node:assert/strict";
import test from "node:test";

import { ScrollPredictor } from "../src/renderer/scroll.ts";

test("nested horizontal table tracks parent scroll; each wheel event moves one scroller", () => {
  const pred = new ScrollPredictor();
  pred.syncFromServer(
    [
      {
        scrollId: 3,
        parentScrollId: 0,
        viewportRect: [0, 0, 640, 800],
        contentW: 640,
        contentH: 4000,
        scrollX: 0,
        scrollY: 300,
      },
      {
        scrollId: 6,
        parentScrollId: 3,
        // Document-space (parent-unscrolled) container rect at y = 700..820
        viewportRect: [32, 700, 608, 820],
        contentW: 900,
        contentH: 120,
        scrollX: 0,
        scrollY: 0,
      },
    ],
    0n,
    0,
  );

  // At scrollY = 300, the table sits on screen at y = 400..520.
  assert.deepEqual(pred.getScreenViewportRect(6), [32, 400, 608, 520]);
  assert.equal(pred.hitTest(320, 450), 6);

  // A vertical wheel over the horizontally-scrollable table goes on to the document (scrollId=3),
  // which the table rides along with.
  assert.equal(pred.latchFor(6, 0, 80), 3);
  const res = pred.scrollBy(3, 0, 80, 1n, 0);
  assert.equal(res.changed, true);
  assert.deepEqual(pred.getOffset(6), { x: 0, y: 0 });
  assert.deepEqual(pred.getOffset(3), { x: 0, y: 380 });
  assert.deepEqual(pred.getCumulativeOffset(6), { x: 0, y: 380 });
  assert.deepEqual(pred.getScreenViewportRect(6), [32, 320, 608, 440]);

  // A diagonal wheel (dx=25, dy=40) the table can take part of goes to the table alone, as in
  // Chromium: its vertical part is dropped, not passed on to the document.
  assert.equal(pred.latchFor(6, 25, 40), 6);
  const diag = pred.scrollBy(6, 25, 40, 2n, 0);
  assert.equal(diag.changed, true);
  assert.deepEqual(pred.getOffset(6), { x: 25, y: 0 });
  assert.deepEqual(pred.getOffset(3), { x: 0, y: 380 });
  assert.deepEqual(pred.getCumulativeOffset(6), { x: 25, y: 380 });
});

test("stickyOffset clamps cleanly across engage, pinned, and disengage thresholds", () => {
  const pred = new ScrollPredictor();
  pred.syncFromServer(
    [
      {
        scrollId: 3,
        parentScrollId: 0,
        viewportRect: [0, 0, 1280, 800],
        contentW: 1280,
        contentH: 4000,
        scrollX: 0,
        scrollY: 0,
      },
    ],
    0n,
    0,
  );
  const sticky = { scrollId: 3, startX: 0, endX: 0, startY: 200, endY: 1200 };

  assert.deepEqual(pred.stickyOffset(sticky), { x: 0, y: 0 });

  pred.scrollBy(3, 0, 150, 1n, 0);
  assert.deepEqual(pred.stickyOffset(sticky), { x: 0, y: 0 });

  // Cross stick threshold (y = 200 -> 350): sticky offset grows 1:1 with scroll.
  pred.scrollBy(3, 0, 200, 2n, 0);
  assert.deepEqual(pred.stickyOffset(sticky), { x: 0, y: 150 });

  // Cross disengage threshold (y = 1400 > 1200): clamps at endY - startY = 1000.
  pred.scrollBy(3, 0, 1050, 3n, 0);
  assert.deepEqual(pred.stickyOffset(sticky), { x: 0, y: 1000 });
});

test("hitTest intersects ancestor viewports so clipped descendants cannot steal wheel events", () => {
  const pred = new ScrollPredictor();
  pred.syncFromServer(
    [
      {
        scrollId: 1,
        parentScrollId: 0,
        viewportRect: [0, 0, 800, 600],
        contentW: 800,
        contentH: 2000,
        scrollX: 0,
        scrollY: 0,
      },
      {
        scrollId: 2,
        parentScrollId: 1,
        viewportRect: [20, 50, 400, 150],
        contentW: 380,
        contentH: 800,
        scrollX: 0,
        scrollY: 0,
      },
      {
        scrollId: 3,
        parentScrollId: 2,
        viewportRect: [30, 170, 390, 250],
        contentW: 900,
        contentH: 80,
        scrollX: 0,
        scrollY: 0,
      },
    ],
    0n,
    0,
  );
  assert.equal(pred.getClippedScreenViewportRect(3), null);
  assert.equal(pred.hitTest(100, 200), 1);

  pred.scrollBy(2, 0, 100, 1n, 0);
  assert.equal(pred.hitTest(100, 100), 3);
});
