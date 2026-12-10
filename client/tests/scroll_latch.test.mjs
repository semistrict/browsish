// Which scroller a wheel event moves, as Chromium decides it (cc's InputHandler::FindNodeToLatch
// and ScrollLatchedScroller), how deltas are packed for the browser so each packet moves what
// moved here, and the touch rails that keep a vertical swipe vertical.

import assert from "node:assert/strict";
import test from "node:test";

import { ScrollPredictor, ScrollWire } from "../src/renderer/scroll.ts";
import { ScrollRails } from "../src/renderer/scroll_rails.ts";

const PAGE = 1;
const ROW = 2;

/**
 * A phone-sized page (430x775) with a horizontally scrolling, snapping card row: the layout of
 * report R-AVUI6D4ZB8LUR (claude.ai/explore), where a vertical swipe over the row did nothing
 * in Chromium while the viewer scrolled the page.
 */
function pageWithRow({ rowX = 0 } = {}) {
  const pred = new ScrollPredictor();
  pred.syncFromServer(
    [
      {
        scrollId: PAGE,
        parentScrollId: 0,
        viewportRect: [0, 0, 430, 775],
        contentW: 430,
        contentH: 3964,
        scrollX: 0,
        scrollY: 800,
      },
      {
        scrollId: ROW,
        parentScrollId: PAGE,
        // Document space: the row sits at y = 1400..1650, on screen at 600..850 at scrollY 800.
        viewportRect: [12, 1400, 418, 1650],
        contentW: 9008,
        contentH: 250,
        scrollX: rowX,
        scrollY: 0,
      },
    ],
    0n,
    0,
  );
  return pred;
}

test("a wheel event goes to the innermost scroller that can take it, on either axis", () => {
  const pred = pageWithRow();
  assert.equal(pred.hitTest(312, 652), ROW);
  // The report's swipe: a pixel of rightward drift hands the whole event to the row.
  assert.equal(pred.latchFor(ROW, 1.3, 17.7), ROW);
  // Straight down: the row cannot take it, so the page does.
  assert.equal(pred.latchFor(ROW, 0, 22), PAGE);
  // Leftward drift with the row at its start: the row cannot go left, so the page does.
  assert.equal(pred.latchFor(ROW, -1.3, 23), PAGE);
  // ... but once the row has room to its left, it takes that event too.
  assert.equal(pageWithRow({ rowX: 40 }).latchFor(ROW, -1.3, 23), ROW);
  // A zero delta latches where it lands.
  assert.equal(pred.latchFor(ROW, 0, 0), ROW);
});

test("only the latched scroller moves: what it cannot take is dropped", () => {
  const pred = pageWithRow();
  const moved = pred.scrollBy(ROW, 1.3, 17.7, 1n, 0);
  assert.equal(moved.changed, true);
  assert.deepEqual(pred.getOffset(ROW), { x: 1.3, y: 0 });
  assert.deepEqual(pred.getOffset(PAGE), { x: 0, y: 800 });
});

test("a scroller at the top of the tree hands what it cannot take to the viewport", () => {
  const pred = new ScrollPredictor();
  pred.syncFromServer(
    [
      {
        scrollId: PAGE,
        parentScrollId: 0,
        viewportRect: [0, 0, 400, 800],
        contentW: 400,
        contentH: 3000,
        scrollX: 0,
        scrollY: 0,
      },
      {
        // A menu in position: fixed scrolls with nothing, so it sits at the top of the tree.
        scrollId: 7,
        parentScrollId: 0,
        viewportRect: [0, 100, 200, 300],
        contentW: 200,
        contentH: 600,
        scrollX: 0,
        scrollY: 0,
      },
    ],
    0n,
    0,
  );
  assert.equal(pred.hitTest(50, 150), 7);
  assert.equal(pred.latchFor(7, 0, 500), 7);
  pred.scrollBy(7, 0, 500, 1n, 0);
  assert.deepEqual(pred.getOffset(7), { x: 0, y: 400 });
  // At its end the menu cannot go further down, and the next event goes on to the page.
  assert.equal(pred.latchFor(7, 0, 10), PAGE);
  assert.equal(pred.latchFor(7, 0, -10), 7);
});

test("when the document does not scroll, a wheel an inner scroller cannot take moves nothing", () => {
  const pred = new ScrollPredictor();
  pred.syncFromServer(
    [
      {
        // The app's own scrolling pane below a 60 px header; the document itself is not scrollable.
        scrollId: 4,
        parentScrollId: 0,
        viewportRect: [0, 60, 430, 775],
        contentW: 430,
        contentH: 4000,
        scrollX: 0,
        scrollY: 0,
      },
    ],
    0n,
    0,
  );
  assert.equal(pred.latchFor(4, 0, 40), 4);
  assert.equal(pred.latchFor(4, 0, -40), null);
});

test("packets carry deltas that move the same scroller, and split where Chromium would choose another", () => {
  const pred = pageWithRow();
  const sent = [];
  const wire = new ScrollWire(pred, (packet) => sent.push({ ...packet }), 33);

  // The first delta of a swipe leaves at once, alone, so the browser chooses with it as we did.
  assert.equal(wire.wheel(ROW, 312, 652, 0, 10, 1n, 1000), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].latchId, PAGE);
  assert.deepEqual([sent[0].deltaX, sent[0].deltaY], [0, 10]);

  // Within the packet interval, deltas join the packet being built...
  wire.wheel(ROW, 312, 652, 0, 10, 2n, 1008);
  assert.equal(sent.length, 1);
  // ... unless, summed with it, Chromium would hand them to another scroller: that delta
  // starts a packet of its own, and moves the row here.
  wire.wheel(ROW, 312, 652, 2, 10, 3n, 1016);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].latchId, PAGE);
  assert.deepEqual([sent[1].deltaX, sent[1].deltaY, sent[1].seq], [0, 10, 2n]);
  assert.deepEqual(pred.getOffset(PAGE), { x: 0, y: 820 });
  assert.deepEqual(pred.getOffset(ROW), { x: 2, y: 0 });

  // Packets leave on the core's clock, at the next display frame past the interval.
  wire.tick(1040);
  assert.equal(sent.length, 2);
  wire.tick(1049);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].latchId, ROW);
  assert.deepEqual([sent[2].deltaX, sent[2].deltaY, sent[2].predX], [2, 10, 2]);
});

test("a packet joins deltas judged from where its scroller stood when it began", () => {
  const pred = pageWithRow({ rowX: 3 });
  const sent = [];
  const wire = new ScrollWire(pred, (packet) => sent.push({ ...packet }), 33);
  wire.wheel(ROW, 312, 652, 0, 5, 1n, 0);
  // Row at 3: a leftward delta of 2 goes to the row, and moves it to 1.
  wire.wheel(ROW, 312, 652, -2, 5, 2n, 10);
  assert.deepEqual(pred.getOffset(ROW), { x: 1, y: 0 });
  // Summed, the packet's -4 from 3 still leaves the row room to move: it joins.
  wire.wheel(ROW, 312, 652, -2, 5, 3n, 20);
  assert.equal(sent.length, 1);
  wire.tick(40);
  assert.equal(sent.length, 2);
  assert.deepEqual([sent[1].latchId, sent[1].deltaX, sent[1].predX], [ROW, -4, 0]);
});

test("the packet being built is state: a restored wire carries on exactly as the live one", () => {
  const live = pageWithRow();
  const liveSent = [];
  const wire = new ScrollWire(live, (packet) => liveSent.push({ ...packet }), 33);
  wire.wheel(ROW, 312, 652, 0, 10, 1n, 1000);
  wire.wheel(ROW, 312, 652, 0, 10, 2n, 1010);
  const state = structuredClone(wire.captureState());
  const scroll = structuredClone(live.captureState());

  const replayed = new ScrollPredictor();
  replayed.restoreState(scroll);
  const replaySent = [];
  const again = new ScrollWire(replayed, (packet) => replaySent.push({ ...packet }), 33);
  again.restoreState(state);

  for (const w of [wire, again]) {
    w.wheel(ROW, 312, 652, 3, 10, 3n, 1020);
    w.tick(1060);
  }
  assert.deepEqual(replaySent, liveSent.slice(1));
  assert.deepEqual(replayed.getOffset(ROW), live.getOffset(ROW));
  assert.deepEqual(replayed.getOffset(PAGE), live.getOffset(PAGE));
});

test("a drag that sets out vertically drops its sideways jitter, and so does its fling", () => {
  const rails = new ScrollRails(8, 430, 932);
  rails.down(300, 600);
  rails.move(301, 590);
  assert.equal(rails.current, "vertical");
  assert.deepEqual(rails.scroll(1.3, 17.7), { dx: 0, dy: 17.7 });
  assert.deepEqual(rails.scroll(-0.7, 10), { dx: 0, dy: 10 });
  assert.deepEqual(rails.fling(-0.2, 0.9), { vx: 0, vy: 0.9 });
});

test("a diagonal drag is not railed, and a railed drag that strays a channel off its axis breaks free", () => {
  const diagonal = new ScrollRails(8, 430, 932);
  diagonal.down(0, 0);
  diagonal.move(7, 7);
  diagonal.move(20, 20);
  assert.equal(diagonal.current, "free");
  assert.deepEqual(diagonal.scroll(5, 5), { dx: 5, dy: 5 });

  const rails = new ScrollRails(8, 430, 932);
  rails.down(0, 0);
  rails.move(1, 12);
  assert.equal(rails.current, "vertical");
  // The channel on a 430x932 display is about 25.6 px of sideways travel in all.
  for (let i = 0; i < 5; i++) assert.deepEqual(rails.scroll(5, 1), { dx: 0, dy: 1 });
  assert.deepEqual(rails.scroll(5, 1), { dx: 5, dy: 1 });
  assert.equal(rails.current, "free");
});

test("travelling a channel along the rail forgives the sideways wander so far", () => {
  const rails = new ScrollRails(8, 430, 932);
  rails.down(0, 0);
  rails.move(0, 12);
  for (let i = 0; i < 20; i++) {
    // 4 px sideways per 30 px down never adds up to a channel before the count restarts.
    assert.deepEqual(rails.scroll(4, 30), { dx: 0, dy: 30 });
  }
  assert.equal(rails.current, "vertical");
});

/** How a scroller takes wheel input, as the browser reports it (bvs ScrollInput). */
function input(overrides = {}) {
  return {
    userScrollableX: true,
    userScrollableY: true,
    innerViewport: false,
    outerViewport: false,
    overscrollX: "auto",
    overscrollY: "auto",
    ...overrides,
  };
}

test("with the browser's word, overscroll-behavior keeps a scroller's events from going on", () => {
  const pred = new ScrollPredictor();
  pred.syncFromServer(
    [
      {
        scrollId: PAGE,
        parentScrollId: 0,
        viewportRect: [0, 0, 430, 775],
        contentW: 430,
        contentH: 3964,
        scrollX: 0,
        scrollY: 0,
        input: input({ outerViewport: true, userScrollableX: false }),
      },
      {
        // A chat pane with overscroll-behavior: contain, scrolled to its end.
        scrollId: 9,
        parentScrollId: PAGE,
        viewportRect: [0, 100, 430, 500],
        contentW: 430,
        contentH: 1200,
        scrollX: 0,
        scrollY: 800,
        input: input({ userScrollableX: false, overscrollY: "contain" }),
      },
    ],
    0n,
    0,
  );
  // Further down, it can take nothing, and Chromium latches to it rather than the page.
  assert.equal(pred.latchFor(9, 0, 40), 9);
  assert.equal(pred.scrollBy(9, 0, 40, 1n, 0).changed, false);
  // Back up, it scrolls itself.
  assert.equal(pred.latchFor(9, 0, -40), 9);
  // overscroll-behavior on y does not hold a purely horizontal event, which the pane cannot take.
  assert.equal(pred.latchFor(9, 30, 0), PAGE);
});

test("with the browser's word, a scroller the user cannot scroll sideways takes no sideways delta", () => {
  const pred = new ScrollPredictor();
  pred.syncFromServer(
    [
      {
        // The document, below a 60 px header: the browser says it is the viewport, though it
        // does not start at the view's corner.
        scrollId: PAGE,
        parentScrollId: 0,
        viewportRect: [0, 60, 430, 775],
        contentW: 430,
        contentH: 3964,
        scrollX: 0,
        scrollY: 0,
        input: input({ outerViewport: true, userScrollableX: false }),
      },
      {
        // overflow-x: hidden, overflow-y: auto, with wide content.
        scrollId: 5,
        parentScrollId: PAGE,
        viewportRect: [0, 100, 430, 400],
        contentW: 900,
        contentH: 300,
        scrollX: 0,
        scrollY: 0,
        input: input({ userScrollableX: false, userScrollableY: false }),
      },
    ],
    0n,
    0,
  );
  // Overflowing to the right is not enough: the user may not scroll it that way.
  assert.equal(pred.latchFor(5, 2, 20), PAGE);
  pred.scrollBy(5, 30, 0, 1n, 0);
  assert.deepEqual(pred.getOffset(5), { x: 0, y: 0 });
});

/** A page that scrolls, the scene Chromium sends of it (`scrollY`, acknowledging `ack`). */
function pageAt(scrollY) {
  return [
    {
      scrollId: PAGE,
      parentScrollId: 0,
      viewportRect: [0, 0, 430, 775],
      contentW: 430,
      contentH: 3964,
      scrollX: 0,
      scrollY,
    },
  ];
}

/** Swipes the page down `packets` packets of `step` px, one each 40 ms, with a scene after each. */
function swipe(pred, wire, { packets, step, chromium }) {
  let now = 1000;
  for (let i = 1; i <= packets; i++) {
    now += 40;
    wire.wheel(PAGE, 200, 400, 0, step, BigInt(i), now);
    // The scene that acknowledges the packet: Chromium where `chromium` says it is.
    pred.syncFromServer(pageAt(chromium(i)), BigInt(i), now + 5);
  }
}

test("mid-gesture, a scene that has not caught up with the packet it acknowledges moves nothing", () => {
  const pred = new ScrollPredictor();
  pred.syncFromServer(pageAt(0), 0n, 0);
  const wire = new ScrollWire(pred, () => {}, 33);
  // Chromium one packet behind, as when a scene is drawn just before the scroll lands.
  swipe(pred, wire, { packets: 20, step: 30, chromium: (i) => (i - 1) * 30 });
  assert.deepEqual(pred.getOffset(PAGE), { x: 0, y: 600 });
});

test("mid-gesture, when Chromium does not follow, the viewer moves to it without waiting for the end", () => {
  const pred = new ScrollPredictor();
  pred.syncFromServer(pageAt(0), 0n, 0);
  const wire = new ScrollWire(pred, () => {}, 33);
  // The page cancels the wheel: Chromium stays at 0 while the viewer scrolls on.
  const seen = [];
  let now = 1000;
  for (let i = 1; i <= 10; i++) {
    now += 40;
    wire.wheel(PAGE, 200, 400, 0, 20, BigInt(i), now);
    pred.syncFromServer(pageAt(0), BigInt(i), now + 5);
    seen.push(pred.getOffset(PAGE).y);
  }
  // Once Chromium is well off course for two scenes, the viewer goes to it, and stays with it
  // for the rest of the gesture instead of running ahead again.
  assert.ok(Math.max(...seen) <= 80, `the viewer ran at most 80 px ahead (${seen.join(", ")})`);
  assert.deepEqual(seen.slice(4), [0, 0, 0, 0, 0, 0], `then stays with Chromium (${seen.join(", ")})`);

  // When the gesture is over, the next one predicts again.
  pred.syncFromServer(pageAt(0), 10n, now + 500);
  wire.wheel(PAGE, 200, 400, 0, 20, 11n, now + 600);
  assert.deepEqual(pred.getOffset(PAGE), { x: 0, y: 20 });
});

test("mid-gesture, duplicate scenes on the same ackInputSeq never double-count or flash backwards", () => {
  const pred = new ScrollPredictor();
  pred.syncFromServer(pageAt(0), 0n, 0);
  const wire = new ScrollWire(pred, () => {}, 33);
  // Rapid swipe to y=437 before Chromium commits its first scrolled frame (report R-AVUHW76AULOXB).
  wire.wheel(PAGE, 200, 400, 0, 220, 30n, 1000);
  wire.wheel(PAGE, 200, 400, 0, 217, 38n, 1040);
  assert.equal(pred.getOffset(PAGE).y, 437);

  // Two scenes arrive 3ms apart acknowledging the same packet (ack=38): first still at 0, second at 32.
  pred.syncFromServer(pageAt(0), 38n, 1050);
  pred.syncFromServer(pageAt(32), 38n, 1053);
  // Must stay smoothly at 437 instead of flashing backwards -405px to 32.
  assert.equal(pred.getOffset(PAGE).y, 437);

  // 15ms later Chromium catches up to 416 on ack=48.
  wire.wheel(PAGE, 200, 400, 0, 10, 48n, 1060);
  pred.syncFromServer(pageAt(416), 48n, 1068);
  assert.equal(pred.getOffset(PAGE).y, 447);
});

test("mid-gesture, Chromium lagging behind a decelerating fling while advancing forward never snaps back", () => {
  const pred = new ScrollPredictor();
  pred.syncFromServer(pageAt(1762), 178n, 0);
  const wire = new ScrollWire(pred, () => {}, 33);
  // Decelerating fling running ~500px ahead while Chromium steadily catches up (report R-AVUHVED15DJSM).
  const steps = [
    { seq: 180n, dy: 280, srvY: 1762, t: 1000 },
    { seq: 184n, dy: 200, srvY: 1762, t: 1035 },
    { seq: 187n, dy: 122, srvY: 1817, t: 1070 },
    { seq: 189n, dy: 10, srvY: 1822, t: 1105 },
    { seq: 194n, dy: 8, srvY: 2093, t: 1140 },
    { seq: 202n, dy: 6, srvY: 2254, t: 1175 },
  ];
  let prevY = pred.getOffset(PAGE).y;
  for (const s of steps) {
    wire.wheel(PAGE, 200, 400, 0, s.dy, s.seq, s.t);
    pred.syncFromServer(pageAt(s.srvY), s.seq, s.t + 5);
    const curY = pred.getOffset(PAGE).y;
    assert.ok(curY >= prevY, `scrollY snapped backwards from ${prevY} to ${curY} at seq=${s.seq}`);
    prevY = curY;
  }
  assert.equal(pred.getOffset(PAGE).y, 1762 + 280 + 200 + 122 + 10 + 8 + 6);
});
