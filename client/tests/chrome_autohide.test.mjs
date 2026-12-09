import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  CHROME_COLLAPSE_DELTA_PX,
  CHROME_COLLAPSE_MIN_SCROLL_Y,
  CHROME_HOVER_HIDE_DELAY_MS,
  CHROME_HOVER_REVEAL_DELAY_MS,
  CHROME_MIN_SCROLLABLE_EXTRA_PX,
  CHROME_RESIZE_CLAMP_IGNORE_MS,
  CHROME_REVEAL_DELTA_PX,
  CHROME_TOP_REVEAL_Y,
  createChromeAutoHideController,
  resolveAutoHideEnabled,
} from "../src/chrome_autohide.ts";

function makeFakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        let earliestId = null;
        let earliest = null;
        for (const [id, t] of timers.entries()) {
          if (t.at <= target && (earliest === null || t.at < earliest.at)) {
            earliest = t;
            earliestId = id;
          }
        }
        if (earliest === null) break;
        now = earliest.at;
        timers.delete(earliestId);
        earliest.fn();
      }
      now = target;
    },
  };
}

test("resolveAutoHideEnabled defaults to true and respects bareMode and autohide query param", () => {
  assert.equal(resolveAutoHideEnabled(new URLSearchParams(""), false), true);
  assert.equal(resolveAutoHideEnabled(new URLSearchParams("autohide=1"), false), true);
  assert.equal(resolveAutoHideEnabled(new URLSearchParams("autohide=0"), false), false);
  assert.equal(resolveAutoHideEnabled(new URLSearchParams("autohide=false"), false), false);
  assert.equal(resolveAutoHideEnabled(new URLSearchParams("autohide=off"), false), false);
  assert.equal(resolveAutoHideEnabled(new URLSearchParams(""), true), false);
  assert.equal(resolveAutoHideEnabled(new URLSearchParams("autohide=1"), true), false);
});

test("scroll down collapses past threshold and scroll up reveals past upward hysteresis", () => {
  const clock = makeFakeClock();
  const states = [];
  const ctrl = createChromeAutoHideController({
    getChromeHeight: () => 44,
    onStateChange: (s) => states.push({ ...s }),
    nowFn: clock.now,
    setTimeoutFn: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeoutFn: (id) => clock.clearTimeout(id),
  });

  // Anchor at top of a tall scrollable page (maxScrollY = 2000).
  ctrl.onScrollPosition(0, 2000);
  assert.equal(ctrl.getState().collapsed, false);

  // Small scroll down below collapseMinScrollY stays expanded.
  ctrl.onScrollPosition(CHROME_COLLAPSE_MIN_SCROLL_Y - 1, 2000);
  assert.equal(ctrl.getState().collapsed, false);

  // Crossing both minScrollY and collapseDelta collapses once.
  ctrl.onScrollPosition(CHROME_COLLAPSE_MIN_SCROLL_Y + 4, 2000);
  assert.equal(ctrl.getState().collapsed, true);
  assert.equal(ctrl.getState().visible, false);
  assert.equal(states.length, 1);

  // Continuing downward stays collapsed with no redundant state transitions.
  clock.advance(500);
  ctrl.onScrollPosition(600, 2000);
  ctrl.onScrollPosition(900, 2000);
  assert.equal(ctrl.getState().collapsed, true);
  assert.equal(states.length, 1);

  // Small upward jitter below revealDeltaPx does not flicker bar open.
  ctrl.onUserScrollIntent(-10);
  ctrl.onScrollPosition(900 - (CHROME_REVEAL_DELTA_PX - 6), 2000);
  assert.equal(ctrl.getState().collapsed, true);

  // Resuming downward scroll resets the upward hysteresis accumulator.
  ctrl.onUserScrollIntent(8);
  ctrl.onScrollPosition(900, 2000);
  ctrl.onUserScrollIntent(-10);
  ctrl.onScrollPosition(900 - (CHROME_REVEAL_DELTA_PX - 1), 2000);
  assert.equal(ctrl.getState().collapsed, true);

  // Crossing revealDeltaPx reveals cleanly.
  ctrl.onScrollPosition(900 - CHROME_REVEAL_DELTA_PX - 2, 2000);
  assert.equal(ctrl.getState().collapsed, false);
  assert.equal(ctrl.getState().visible, true);
  assert.equal(states.length, 2);

  // Small downward nudge after reveal does not immediately re-collapse.
  ctrl.onScrollPosition(900 - CHROME_REVEAL_DELTA_PX - 2 + (CHROME_COLLAPSE_DELTA_PX - 5), 2000);
  assert.equal(ctrl.getState().collapsed, false);

  // Full downward delta collapses again.
  ctrl.onScrollPosition(900 - CHROME_REVEAL_DELTA_PX - 2 + CHROME_COLLAPSE_DELTA_PX + 2, 2000);
  assert.equal(ctrl.getState().collapsed, true);
  assert.equal(states.length, 3);
});

test("reaching top of page always reveals even when upward delta is smaller than reveal threshold", () => {
  const clock = makeFakeClock();
  const ctrl = createChromeAutoHideController({
    getChromeHeight: () => 44,
    onStateChange: () => {},
    nowFn: clock.now,
    setTimeoutFn: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeoutFn: (id) => clock.clearTimeout(id),
  });

  ctrl.onScrollPosition(0, 2000);
  ctrl.onScrollPosition(120, 2000);
  assert.equal(ctrl.getState().collapsed, true);

  // Even inside clamp-ignore window, reaching scrollY <= topRevealY reveals immediately.
  ctrl.onScrollPosition(CHROME_TOP_REVEAL_Y, 2000);
  assert.equal(ctrl.getState().collapsed, false);

  // Collapse again, scroll near top, then cross topRevealY by a tiny 5px step.
  ctrl.onScrollPosition(100, 2000);
  assert.equal(ctrl.getState().collapsed, true);
  clock.advance(500);
  ctrl.onScrollPosition(20, 2000); // delta = -80 -> already reveals, let's test direct tiny step:
  ctrl.onScrollPosition(100, 2000);
  assert.equal(ctrl.getState().collapsed, true);
  ctrl.resetScrollAnchor(10);
  ctrl.onScrollPosition(0, 2000); // delta = -10 < revealDeltaPx (32), yet top-of-page reveals!
  assert.equal(ctrl.getState().collapsed, false);
});

test("non-scrollable and short pages never collapse, and shrinking page reveals cleanly", () => {
  const clock = makeFakeClock();
  const ctrl = createChromeAutoHideController({
    getChromeHeight: () => 44,
    onStateChange: () => {},
    nowFn: clock.now,
    setTimeoutFn: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeoutFn: (id) => clock.clearTimeout(id),
  });

  // Non-scrollable page (maxScrollY = 0)
  ctrl.onScrollPosition(0, 0);
  ctrl.onUserScrollIntent(120);
  ctrl.onScrollPosition(0, 0);
  assert.equal(ctrl.getState().collapsed, false);

  // Short page where maxScrollY < chromeHeight + minScrollableExtraPx (44 + 64 = 108)
  const shortMax = 44 + CHROME_MIN_SCROLLABLE_EXTRA_PX - 10;
  ctrl.onScrollPosition(0, shortMax);
  ctrl.onScrollPosition(shortMax, shortMax);
  assert.equal(ctrl.getState().collapsed, false);

  // Tall page collapses, then dynamically shrinks to non-scrollable -> reveals cleanly
  ctrl.onScrollPosition(0, 1500);
  ctrl.onScrollPosition(200, 1500);
  assert.equal(ctrl.getState().collapsed, true);
  ctrl.onScrollPosition(200, 0);
  assert.equal(ctrl.getState().collapsed, false);
});

test("post-collapse viewport-growth clamp at page bottom does not oscillate, while upward user scroll reveals", () => {
  const clock = makeFakeClock();
  const ctrl = createChromeAutoHideController({
    getChromeHeight: () => 44,
    onStateChange: () => {},
    nowFn: clock.now,
    setTimeoutFn: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeoutFn: (id) => clock.clearTimeout(id),
  });

  // Scroll to bottom of page (maxScrollY = 400) -> collapses.
  ctrl.onScrollPosition(0, 400);
  ctrl.onUserScrollIntent(400);
  ctrl.onScrollPosition(400, 400);
  assert.equal(ctrl.getState().collapsed, true);

  // 80ms later, remote Chromium grows viewport by 44px and clamps scrollY from 400 -> 356.
  clock.advance(80);
  ctrl.onScrollPosition(356, 356);
  assert.equal(ctrl.getState().collapsed, true, "server resize clamp must not oscillate bar open");

  // Explicit upward user scroll immediately clears clamp suppression and reveals.
  ctrl.onUserScrollIntent(-60);
  ctrl.onScrollPosition(356 - 60, 356);
  assert.equal(ctrl.getState().collapsed, false);

  // After clamp ignore window expires, normal upward scroll (e.g. keyboard/programmatic) also reveals.
  ctrl.onScrollPosition(356, 356);
  assert.equal(ctrl.getState().collapsed, true);
  clock.advance(CHROME_RESIZE_CLAMP_IGNORE_MS + 10);
  ctrl.onScrollPosition(356 - CHROME_REVEAL_DELTA_PX - 4, 356);
  assert.equal(ctrl.getState().collapsed, false);
});

test("pin locks (focus, overlay, sidebar, disconnected, loading) immediately expand and prevent collapse until all clear", () => {
  const clock = makeFakeClock();
  const ctrl = createChromeAutoHideController({
    getChromeHeight: () => 44,
    onStateChange: () => {},
    nowFn: clock.now,
    setTimeoutFn: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeoutFn: (id) => clock.clearTimeout(id),
  });

  ctrl.onScrollPosition(0, 2000);
  ctrl.onScrollPosition(200, 2000);
  assert.equal(ctrl.getState().collapsed, true);

  // Focusing URL bar immediately expands and locks open.
  ctrl.setPin("focus", true);
  assert.equal(ctrl.getState().collapsed, false);
  assert.equal(ctrl.isPinned(), true);

  // Opening a menu adds a second concurrent pin.
  ctrl.setPin("overlay", true);
  assert.deepEqual(ctrl.getPinReasons().sort(), ["focus", "overlay"]);

  // Scrolling while pinned never collapses.
  ctrl.onScrollPosition(500, 2000);
  assert.equal(ctrl.getState().collapsed, false);

  // Releasing one pin while another remains keeps it locked.
  ctrl.setPin("focus", false);
  ctrl.onScrollPosition(800, 2000);
  assert.equal(ctrl.getState().collapsed, false);

  // Releasing the last pin keeps bar visible calmly until the user scrolls down again.
  ctrl.setPin("overlay", false);
  assert.equal(ctrl.isPinned(), false);
  assert.equal(ctrl.getState().collapsed, false);

  // Subsequent downward scroll collapses normally again.
  ctrl.onScrollPosition(800 + CHROME_COLLAPSE_DELTA_PX + 5, 2000);
  assert.equal(ctrl.getState().collapsed, true);

  // Sidebar / disconnected / loading pins also expand immediately.
  for (const reason of ["sidebar", "disconnected", "loading"]) {
    ctrl.setPin(reason, true);
    assert.equal(ctrl.getState().collapsed, false, `${reason} pin must expand chrome`);
    ctrl.setPin(reason, false);
    ctrl.onScrollPosition(1200 + CHROME_COLLAPSE_DELTA_PX, 2000);
    // Reset anchor high enough to collapse again cleanly
    ctrl.onScrollPosition(1200 + CHROME_COLLAPSE_DELTA_PX * 2 + 10, 2000);
    assert.equal(ctrl.getState().collapsed, true);
  }
});

test("hover-reveal peeks as overlay without changing collapsed layout state, and dismisses cleanly", () => {
  const clock = makeFakeClock();
  const transitions = [];
  const ctrl = createChromeAutoHideController({
    getChromeHeight: () => 44,
    onStateChange: (s, prev) => transitions.push({ collapsed: s.collapsed, hover: s.hoverRevealed, prevCollapsed: prev.collapsed }),
    nowFn: clock.now,
    setTimeoutFn: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeoutFn: (id) => clock.clearTimeout(id),
  });

  ctrl.onScrollPosition(0, 2000);
  ctrl.onScrollPosition(200, 2000);
  assert.equal(ctrl.getState().collapsed, true);
  assert.equal(ctrl.getState().hoverRevealed, false);

  // Touch and dragged pointer never trigger hover-reveal.
  ctrl.onTopEdgePointerEnter({ pointerType: "touch", buttons: 0 });
  clock.advance(1000);
  assert.equal(ctrl.getState().hoverRevealed, false);

  ctrl.onTopEdgePointerEnter({ pointerType: "mouse", buttons: 1 });
  clock.advance(1000);
  assert.equal(ctrl.getState().hoverRevealed, false);
  ctrl.onTopEdgePointerLeave({ pointerType: "mouse" });

  // Brief fly-by shorter than dwell does not reveal.
  ctrl.onTopEdgePointerEnter({ pointerType: "mouse", buttons: 0 });
  clock.advance(CHROME_HOVER_REVEAL_DELAY_MS - 1);
  assert.equal(ctrl.getState().hoverRevealed, false);
  ctrl.onTopEdgePointerLeave({ pointerType: "mouse" });
  clock.advance(1000);
  assert.equal(ctrl.getState().hoverRevealed, false);

  // Dwelling on top edge reveals overlay while keeping collapsed=true (zero viewport resize).
  ctrl.onTopEdgePointerEnter({ pointerType: "mouse", buttons: 0 });
  clock.advance(CHROME_HOVER_REVEAL_DELAY_MS);
  assert.equal(ctrl.getState().collapsed, true);
  assert.equal(ctrl.getState().hoverRevealed, true);
  assert.equal(ctrl.getState().visible, true);

  // Moving from top strip into #chrome keeps overlay visible.
  ctrl.onChromePointerEnter({ pointerType: "mouse", buttons: 0 });
  ctrl.onTopEdgePointerLeave({ pointerType: "mouse" });
  clock.advance(1000);
  assert.equal(ctrl.getState().hoverRevealed, true);

  // Leaving #chrome hides overlay after grace delay.
  ctrl.onChromePointerLeave({ pointerType: "mouse" });
  clock.advance(CHROME_HOVER_HIDE_DELAY_MS - 1);
  assert.equal(ctrl.getState().hoverRevealed, true);
  clock.advance(1);
  assert.equal(ctrl.getState().hoverRevealed, false);
  assert.equal(ctrl.getState().collapsed, true);

  // Scrolling down while hover-revealed immediately dismisses overlay.
  ctrl.onTopEdgePointerEnter({ pointerType: "mouse", buttons: 0 });
  clock.advance(CHROME_HOVER_REVEAL_DELAY_MS);
  assert.equal(ctrl.getState().hoverRevealed, true);
  ctrl.onUserScrollIntent(20);
  assert.equal(ctrl.getState().hoverRevealed, false);
  assert.equal(ctrl.getState().collapsed, true);

  // Explicit reveal (click/tap reveal strip or Cmd+L) docks chrome expanded.
  ctrl.reveal();
  assert.equal(ctrl.getState().collapsed, false);
  assert.equal(ctrl.getState().hoverRevealed, false);
  assert.equal(ctrl.getState().visible, true);
});

test("tab switch / navigation resets chrome to expanded and clears scroll accumulator", () => {
  const clock = makeFakeClock();
  const ctrl = createChromeAutoHideController({
    getChromeHeight: () => 44,
    onStateChange: () => {},
    nowFn: clock.now,
    setTimeoutFn: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeoutFn: (id) => clock.clearTimeout(id),
  });

  ctrl.onScrollPosition(0, 2000);
  ctrl.onScrollPosition(400, 2000);
  assert.equal(ctrl.getState().collapsed, true);

  // Tab switch resets to expanded at top of new page.
  ctrl.resetForNavigation(0);
  assert.equal(ctrl.getState().collapsed, false);
  assert.equal(ctrl.getState().hoverRevealed, false);

  // Small scroll on the new tab stays expanded until threshold is reached fresh.
  ctrl.onScrollPosition(20, 2000);
  assert.equal(ctrl.getState().collapsed, false);
  ctrl.onScrollPosition(90, 2000);
  assert.equal(ctrl.getState().collapsed, true);

  // resetScrollAnchor (e.g. solo <-> multiplayer switch) avoids spurious delta toggles.
  ctrl.resetScrollAnchor(500);
  assert.equal(ctrl.getState().collapsed, true);
  ctrl.onScrollPosition(510, 2000);
  assert.equal(ctrl.getState().collapsed, true);
});

test("index.html wires #chrome-slot, #chrome-reveal-strip, #mobile-bar-slot, and reduced-motion rules", () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const html = fs.readFileSync(path.resolve(dir, "../index.html"), "utf8");

  assert.ok(html.includes('<div id="chrome-slot">'), "#chrome-slot wrapper present");
  assert.ok(html.includes('<header id="chrome">'), "#chrome header present");
  assert.ok(html.includes('id="chrome-reveal-strip"'), "top reveal strip present");
  assert.ok(html.includes('<div id="mobile-bar-slot">'), "#mobile-bar-slot wrapper present");
  assert.ok(html.includes('id="mobile-reveal-strip"'), "mobile bottom reveal strip present");
  assert.match(html, /#chrome-slot\.collapsed\s*\{/);
  assert.match(html, /#chrome\.collapsed\s*\{/);
  assert.match(html, /#chrome\.collapsed\.hover-revealed\s*\{/);
  assert.match(html, /#mobile-bar-slot\.collapsed\s*\{/);
  assert.match(html, /#mobile-bar\.collapsed\s*\{/);
  assert.match(html, /prefers-reduced-motion:\s*reduce[\s\S]*#chrome-slot/);
});
