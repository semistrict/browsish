import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createSidebarHoverController,
  createTabIconElement,
  formatTabTooltip,
  resolveInitialSidebarCollapsed,
  SIDEBAR_HOVER_COLLAPSE_DELAY_MS,
  SIDEBAR_HOVER_EXPAND_DELAY_MS,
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
