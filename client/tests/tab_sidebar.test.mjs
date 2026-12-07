import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createTabIconElement,
  formatTabTooltip,
  resolveInitialSidebarCollapsed,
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

test("resolveInitialSidebarCollapsed honors query parameter before localStorage", () => {
  assert.equal(resolveInitialSidebarCollapsed(new URLSearchParams(""), null), false);
  assert.equal(resolveInitialSidebarCollapsed(new URLSearchParams(""), "1"), true);
  assert.equal(resolveInitialSidebarCollapsed(new URLSearchParams(""), "0"), false);
  assert.equal(resolveInitialSidebarCollapsed(new URLSearchParams("sidebar=collapsed"), "0"), true);
  assert.equal(resolveInitialSidebarCollapsed(new URLSearchParams("sidebar=0"), "0"), true);
  assert.equal(resolveInitialSidebarCollapsed(new URLSearchParams("sidebar=expanded"), "1"), false);
  assert.equal(resolveInitialSidebarCollapsed(new URLSearchParams("sidebar=1"), "1"), false);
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

test("index.html places collapsible vertical #tab-bar on the left inside #content-row", () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const html = fs.readFileSync(path.resolve(dir, "../index.html"), "utf8");

  const contentRowIdx = html.indexOf('<div id="content-row">');
  const tabBarIdx = html.indexOf('<nav id="tab-bar" class="vertical-sidebar"');
  const viewportIdx = html.indexOf('<main id="viewport-wrap">');
  const toggleIdx = html.indexOf('id="btn-sidebar-toggle"');

  assert.ok(toggleIdx > 0, "sidebar toggle button present");
  assert.ok(contentRowIdx > 0 && tabBarIdx > contentRowIdx, "#tab-bar sits inside #content-row");
  assert.ok(viewportIdx > tabBarIdx, "#tab-bar sits to the left of #viewport-wrap");
  assert.match(html, /#tab-bar\.collapsed\s*\{/);
  assert.match(html, /transition:\s*width\s+var\(--sidebar-transition\)/);
  assert.match(html, /prefers-reduced-motion:\s*reduce/);
});
