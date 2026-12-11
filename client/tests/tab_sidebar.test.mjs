import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createSidebarHoverController,
  createTabIconElement,
  createTabListAnimator,
  formatTabTooltip,
  orderSidebarEntries,
  pickNextActiveTabAfterClose,
  resolveInitialSidebarCollapsed,
  SIDEBAR_HOVER_COLLAPSE_DELAY_MS,
  SIDEBAR_HOVER_EXPAND_DELAY_MS,
  TAB_SLIDE_DURATION_MS,
  TAB_SLIDE_EASING,
} from "../src/tab_sidebar.ts";

function makeFakeDom() {
  const makeNode = (tag, ns = null) => {
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      namespaceURI: ns,
      className: "",
      src: "",
      alt: "",
      decoding: "",
      children: [],
      parent: null,
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === "class") this.className = String(v);
      },
      getAttribute(k) {
        return attrs.get(k) ?? null;
      },
      append(...kids) {
        for (const kid of kids) {
          kid.parent = this;
          this.children.push(kid);
        }
      },
      addEventListener(type, fn) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      dispatch(type) {
        for (const fn of listeners.get(type) ?? []) fn();
      },
      replaceWith(next) {
        this.replacedBy = next;
      },
    };
    return node;
  };
  return {
    createElement: (tag) => makeNode(tag),
    createElementNS: (ns, tag) => makeNode(tag, ns),
  };
}

test("resolveInitialSidebarCollapsed defaults to collapsed and honors query parameter before localStorage", () => {
  assert.equal(resolveInitialSidebarCollapsed(new URLSearchParams(""), null), true);
  assert.equal(resolveInitialSidebarCollapsed(new URLSearchParams(""), "1"), true);
  assert.equal(resolveInitialSidebarCollapsed(new URLSearchParams(""), "0"), false);
  assert.equal(resolveInitialSidebarCollapsed(new URLSearchParams("sidebar=collapsed"), "0"), true);
  assert.equal(resolveInitialSidebarCollapsed(new URLSearchParams("sidebar=0"), "0"), true);
  assert.equal(resolveInitialSidebarCollapsed(new URLSearchParams("sidebar=expanded"), "1"), false);
  assert.equal(resolveInitialSidebarCollapsed(new URLSearchParams("sidebar=1"), "1"), false);
  assert.equal(resolveInitialSidebarCollapsed(new URLSearchParams("sidebar=expanded"), null), false);
});

function makeFakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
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

test("createSidebarHoverController expands after hover dwell and collapses smoothly after leave", () => {
  const clock = makeFakeClock();
  let collapsed = true;
  const changes = [];
  const ctrl = createSidebarHoverController({
    isCollapsed: () => collapsed,
    onHoverExpandedChange: (expanded) => changes.push(expanded),
    setTimeoutFn: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeoutFn: (id) => clock.clearTimeout(id),
  });

  // Brief fly-by shorter than expand delay never expands.
  ctrl.onPointerEnter({ pointerType: "mouse", buttons: 0 });
  clock.advance(SIDEBAR_HOVER_EXPAND_DELAY_MS - 1);
  assert.equal(ctrl.isHoverExpanded(), false);
  ctrl.onPointerLeave({ pointerType: "mouse" });
  clock.advance(1000);
  assert.deepEqual(changes, []);

  // Dwelling inside boundary for the full delay expands.
  ctrl.onPointerEnter({ pointerType: "mouse", buttons: 0 });
  clock.advance(SIDEBAR_HOVER_EXPAND_DELAY_MS - 1);
  assert.equal(ctrl.isHoverExpanded(), false);
  clock.advance(1);
  assert.equal(ctrl.isHoverExpanded(), true);
  assert.deepEqual(changes, [true]);

  // Brief leave + quick re-entry within collapse grace keeps it expanded.
  ctrl.onPointerLeave({ pointerType: "mouse" });
  clock.advance(SIDEBAR_HOVER_COLLAPSE_DELAY_MS - 1);
  assert.equal(ctrl.isHoverExpanded(), true);
  ctrl.onPointerEnter({ pointerType: "mouse", buttons: 0 });
  clock.advance(1000);
  assert.equal(ctrl.isHoverExpanded(), true);
  assert.deepEqual(changes, [true]);

  // Leaving for full grace delay collapses back.
  ctrl.onPointerLeave({ pointerType: "mouse" });
  clock.advance(SIDEBAR_HOVER_COLLAPSE_DELAY_MS);
  assert.equal(ctrl.isHoverExpanded(), false);
  assert.deepEqual(changes, [true, false]);

  // Immediate collapseNow cancels leave timer and collapses right away.
  ctrl.onPointerEnter({ pointerType: "mouse", buttons: 0 });
  clock.advance(SIDEBAR_HOVER_EXPAND_DELAY_MS);
  assert.equal(ctrl.isHoverExpanded(), true);
  ctrl.collapseNow();
  assert.equal(ctrl.isHoverExpanded(), false);
  assert.deepEqual(changes, [true, false, true, false]);
});

test("createSidebarHoverController ignores touch/drag and handles explicit toggle while inside", () => {
  const clock = makeFakeClock();
  let collapsed = true;
  const changes = [];
  const ctrl = createSidebarHoverController({
    isCollapsed: () => collapsed,
    onHoverExpandedChange: (expanded) => changes.push(expanded),
    setTimeoutFn: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeoutFn: (id) => clock.clearTimeout(id),
  });

  // Touch events never trigger hover-expand.
  ctrl.onPointerEnter({ pointerType: "touch", buttons: 0 });
  clock.advance(1000);
  assert.equal(ctrl.isHoverExpanded(), false);

  // Dragging across the sidebar boundary (mouse button held) never triggers hover-expand.
  ctrl.onPointerEnter({ pointerType: "mouse", buttons: 1 });
  clock.advance(1000);
  assert.equal(ctrl.isHoverExpanded(), false);
  ctrl.onPointerLeave({ pointerType: "mouse" });

  // Pointer already inside on load triggers dwell on first pointermove.
  ctrl.onPointerMove({ pointerType: "mouse", buttons: 0 });
  clock.advance(SIDEBAR_HOVER_EXPAND_DELAY_MS);
  assert.equal(ctrl.isHoverExpanded(), true);

  // Pinning sidebar open clears hover-expanded overlay state.
  collapsed = false;
  ctrl.onCollapsedStateChanged(false);
  assert.equal(ctrl.isHoverExpanded(), false);

  // Hovering while pinned open does not set hover-expanded.
  ctrl.onPointerEnter({ pointerType: "mouse", buttons: 0 });
  clock.advance(1000);
  assert.equal(ctrl.isHoverExpanded(), false);

  // Explicitly collapsing while pointer is inside suppresses immediate re-expand until leave.
  collapsed = true;
  ctrl.onCollapsedStateChanged(true);
  ctrl.onPointerMove({ pointerType: "mouse", buttons: 0 });
  clock.advance(1000);
  assert.equal(ctrl.isHoverExpanded(), false);

  // Leaving and re-entering re-enables hover-expand.
  ctrl.onPointerLeave({ pointerType: "mouse" });
  ctrl.onPointerEnter({ pointerType: "mouse", buttons: 0 });
  clock.advance(SIDEBAR_HOVER_EXPAND_DELAY_MS);
  assert.equal(ctrl.isHoverExpanded(), true);
  assert.deepEqual(changes, [true, false, true]);
});

test("formatTabTooltip combines distinct title and url and handles missing fields", () => {
  assert.equal(
    formatTabTooltip("Example", "https://example.com/"),
    "Example\nhttps://example.com/",
  );
  assert.equal(
    formatTabTooltip("https://example.com/", "https://example.com/"),
    "https://example.com/",
  );
  assert.equal(formatTabTooltip("", "https://example.com/"), "https://example.com/");
  assert.equal(formatTabTooltip("", ""), "New Tab");
});

test("createTabIconElement renders spinner while loading, favicon img when ready, and globe fallback on error", () => {
  const doc = makeFakeDom();

  const spinner = createTabIconElement(true, "data:image/png;base64,AA==", undefined, doc);
  assert.equal(spinner.className, "tab-spinner");

  let fallbackSeen = null;
  const img = createTabIconElement(
    false,
    "data:image/png;base64,AA==",
    (fb) => {
      fallbackSeen = fb;
    },
    doc,
  );
  assert.equal(img.tagName, "IMG");
  assert.equal(img.className, "tab-favicon");
  assert.equal(img.src, "data:image/png;base64,AA==");

  img.dispatch("error");
  assert.ok(fallbackSeen);
  assert.equal(fallbackSeen.tagName, "SVG");
  assert.equal(fallbackSeen.className, "tab-fallback-icon");
  assert.equal(img.replacedBy, fallbackSeen);

  const emptyFallback = createTabIconElement(false, "", undefined, doc);
  assert.equal(emptyFallback.tagName, "SVG");
  assert.equal(emptyFallback.className, "tab-fallback-icon");
});

test("index.html places collapsed-by-default hover-expandable vertical #tab-bar on the left inside #content-row", () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const html = fs.readFileSync(path.resolve(dir, "../index.html"), "utf8");

  const contentRowIdx = html.indexOf('<div id="content-row">');
  const slotIdx = html.indexOf('<div id="tab-bar-slot" class="collapsed">');
  const tabBarIdx = html.indexOf('<nav id="tab-bar" class="vertical-sidebar collapsed"');
  const viewportIdx = html.indexOf('<main id="viewport-wrap">');
  const toggleIdx = html.indexOf('id="btn-sidebar-toggle"');

  assert.ok(toggleIdx > 0, "sidebar toggle button present");
  assert.ok(contentRowIdx > 0 && slotIdx > contentRowIdx, "#tab-bar-slot sits inside #content-row");
  assert.ok(tabBarIdx > slotIdx, "#tab-bar sits inside #tab-bar-slot");
  assert.ok(viewportIdx > tabBarIdx, "#tab-bar sits to the left of #viewport-wrap");
  assert.match(html, /#tab-bar-slot\.collapsed\s*\{/);
  assert.match(html, /#tab-bar\.collapsed\s*\{/);
  assert.match(html, /#tab-bar\.collapsed\.hover-expanded\s*\{/);
  assert.match(html, /transition:\s*width\s+var\(--sidebar-transition\)/);
  assert.match(html, /prefers-reduced-motion:\s*reduce/);
});

test("orderSidebarEntries puts newest tabs right under the top New Tab button and newest group tabs under group headers", () => {
  const tabs = [{ tabId: 1 }, { tabId: 2 }, { tabId: 3 }, { tabId: 4 }];

  // Plain list: newest first (4, 3, 2, 1).
  const plain = orderSidebarEntries(tabs, [], false);
  assert.deepEqual(
    plain.orderedTabs.map((t) => t.tabId),
    [4, 3, 2, 1],
  );
  assert.deepEqual(
    plain.entries.map((e) => (e.kind === "tab" ? `t:${e.tab.tabId}` : `g:${e.group.id}`)),
    ["t:4", "t:3", "t:2", "t:1"],
  );

  // With shared groups: ungrouped tabs stay right under #btn-new-tab (newest first),
  // followed by each shared group with its newest member right under the group header "+".
  const groups = [
    { id: 10, tab_ids: [1, 3] },
    { id: 11, tab_ids: [99] }, // no live tabs -> skipped
  ];
  const grouped = orderSidebarEntries(tabs, groups, true);
  assert.deepEqual(
    grouped.entries.map((e) => (e.kind === "tab" ? `t:${e.tab.tabId}` : `g:${e.group.id}`)),
    ["t:4", "t:2", "g:10", "t:3", "t:1"],
  );
  assert.deepEqual(
    grouped.orderedTabs.map((t) => t.tabId),
    [4, 2, 3, 1],
  );
});

test("pickNextActiveTabAfterClose selects the visual neighbor sliding up into place", () => {
  const ordered = [{ tabId: 4 }, { tabId: 3 }, { tabId: 2 }, { tabId: 1 }];
  // Closing top active tab activates the tab directly below it.
  assert.equal(pickNextActiveTabAfterClose(ordered, 4, 4), 3);
  // Closing middle active tab activates the tab directly below it.
  assert.equal(pickNextActiveTabAfterClose(ordered, 3, 3), 2);
  // Closing bottom active tab activates the tab directly above it.
  assert.equal(pickNextActiveTabAfterClose(ordered, 1, 1), 2);
  // Closing a background tab does not change selection.
  assert.equal(pickNextActiveTabAfterClose(ordered, 2, 4), null);
  // Closing the only remaining tab returns null.
  assert.equal(pickNextActiveTabAfterClose([{ tabId: 1 }], 1, 1), null);
});

function makeFakeTabListDom({ rowHeight = 34, rowGap = 3, containerTop = 48, containerHeight = 400 } = {}) {
  const children = [];
  const container = {
    scrollTop: 0,
    get children() {
      return children;
    },
    get firstChild() {
      return children[0] ?? null;
    },
    getBoundingClientRect() {
      return { top: containerTop, height: containerHeight };
    },
    insertBefore(node, ref) {
      const existingIdx = children.indexOf(node);
      if (existingIdx !== -1) children.splice(existingIdx, 1);
      const refIdx = ref ? children.indexOf(ref) : -1;
      if (refIdx === -1) {
        children.push(node);
      } else {
        children.splice(refIdx, 0, node);
      }
      node._parent = container;
      syncSiblings();
      return node;
    },
  };

  const syncSiblings = () => {
    for (let i = 0; i < children.length; i++) {
      children[i].nextSibling = children[i + 1] ?? null;
    }
  };

  const makeItem = (id, height = rowHeight) => {
    const animations = [];
    const node = {
      id,
      _parent: null,
      _visualOffsetY: 0,
      nextSibling: null,
      scrolledIntoViewCount: 0,
      animations,
      getBoundingClientRect() {
        const idx = children.indexOf(node);
        const layoutTop =
          idx === -1
            ? 0
            : containerTop - container.scrollTop + idx * (height + rowGap);
        return { top: layoutTop + node._visualOffsetY, height };
      },
      animate(keyframes, options) {
        const anim = {
          keyframes,
          options,
          cancelled: false,
          onfinish: null,
          oncancel: null,
          cancel() {
            this.cancelled = true;
            node._visualOffsetY = 0;
            this.oncancel?.();
          },
        };
        animations.push(anim);
        return anim;
      },
      scrollIntoView() {
        node.scrolledIntoViewCount++;
      },
      remove() {
        const idx = children.indexOf(node);
        if (idx !== -1) children.splice(idx, 1);
        node._parent = null;
        node.nextSibling = null;
        syncSiblings();
      },
    };
    return node;
  };

  return { container, makeItem, rowGap };
}

test("createTabListAnimator skips initial render, then slides new top tabs in while pushing existing tabs down in lockstep", () => {
  const { container, makeItem, rowGap } = makeFakeTabListDom();
  const animator = createTabListAnimator({
    prefersReducedMotion: () => false,
    getRowGap: () => rowGap,
  });

  const tab1 = makeItem(1);
  const tab2 = makeItem(2);

  // Initial render places DOM nodes without animating.
  animator.reconcile(container, [tab2, tab1]);
  assert.deepEqual(
    container.children.map((n) => n.id),
    [2, 1],
  );
  assert.equal(tab1.animations.length, 0);
  assert.equal(tab2.animations.length, 0);

  // User presses New Tab: tab3 appears at the top (index 0) and slides tab2 & tab1 down by 37px.
  const tab3 = makeItem(3);
  container.scrollTop = 0;
  animator.reconcile(container, [tab3, tab2, tab1], { scrollToTop: true, activeNode: tab3 });

  assert.deepEqual(
    container.children.map((n) => n.id),
    [3, 2, 1],
  );
  assert.equal(tab3.animations.length, 1);
  assert.deepEqual(tab3.animations[0].keyframes, [
    {
      transform: "translateY(-37px)",
      clipPath: "inset(100% 0% 0% 0% round 8px)",
      opacity: 0,
    },
    {
      transform: "translateY(0)",
      clipPath: "inset(0% 0% 0% 0% round 8px)",
      opacity: 1,
    },
  ]);
  assert.deepEqual(tab3.animations[0].options, {
    duration: TAB_SLIDE_DURATION_MS,
    easing: TAB_SLIDE_EASING,
  });

  // Existing tabs slide down by the exact same -37px -> 0 delta.
  for (const existing of [tab2, tab1]) {
    assert.equal(existing.animations.length, 1);
    assert.deepEqual(existing.animations[0].keyframes, [
      { transform: "translateY(-37px)" },
      { transform: "translateY(0)" },
    ]);
  }

  // Non-structural render (e.g. title/favicon update 40ms later) must NOT cancel running slide animations.
  animator.reconcile(container, [tab3, tab2, tab1]);
  assert.equal(tab3.animations[0].cancelled, false);
  assert.equal(tab2.animations[0].cancelled, false);
  assert.equal(tab3.animations.length, 1);
});

test("createTabListAnimator handles rapid consecutive new tabs, tab close slide-up, and reduced motion", () => {
  const { container, makeItem, rowGap } = makeFakeTabListDom();
  let reduced = false;
  const animator = createTabListAnimator({
    prefersReducedMotion: () => reduced,
    getRowGap: () => rowGap,
  });

  const tab1 = makeItem(1);
  animator.reconcile(container, [tab1]);

  // First new tab arrives.
  const tab2 = makeItem(2);
  animator.reconcile(container, [tab2, tab1], { scrollToTop: true });
  assert.equal(tab2.animations.length, 1);
  assert.equal(tab1.animations.length, 1);

  // Simulate mid-flight state (11px still remaining from -37px slide) when user rapidly clicks New Tab again.
  tab2._visualOffsetY = -11;
  tab1._visualOffsetY = -11;
  const tab3 = makeItem(3);
  animator.reconcile(container, [tab3, tab2, tab1], { scrollToTop: true });

  // Previous animations were cancelled after capturing live visual Y.
  assert.equal(tab2.animations[0].cancelled, true);
  assert.equal(tab1.animations[0].cancelled, true);
  // tab2 was visually at top-11 (offset 0 - 11 = -11), moved to slot 1 (+37), so deltaY = -48px.
  // tab3 starts at -48px too so the 3px gap between tab3 and tab2 stays exact mid-flight.
  assert.equal(tab2.animations[1].keyframes[0].transform, "translateY(-48px)");
  assert.equal(tab1.animations[1].keyframes[0].transform, "translateY(-48px)");
  assert.equal(tab3.animations[0].keyframes[0].transform, "translateY(-48px)");

  // Closing the top tab (tab3) slides tab2 and tab1 smoothly UP by +37px -> 0.
  tab3._visualOffsetY = 0;
  tab2._visualOffsetY = 0;
  tab1._visualOffsetY = 0;
  animator.reconcile(container, [tab2, tab1]);
  assert.deepEqual(
    container.children.map((n) => n.id),
    [2, 1],
  );
  assert.deepEqual(tab2.animations[2].keyframes, [
    { transform: "translateY(37px)" },
    { transform: "translateY(0)" },
  ]);
  assert.deepEqual(tab1.animations[2].keyframes, [
    { transform: "translateY(37px)" },
    { transform: "translateY(0)" },
  ]);

  // Reduced motion disables animations while still updating DOM order.
  reduced = true;
  const tab4 = makeItem(4);
  animator.reconcile(container, [tab4, tab2, tab1], { scrollToTop: true });
  assert.deepEqual(
    container.children.map((n) => n.id),
    [4, 2, 1],
  );
  assert.equal(tab4.animations.length, 0);
  assert.equal(tab2.animations.length, 3);
});
