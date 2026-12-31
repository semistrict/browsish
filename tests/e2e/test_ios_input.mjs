// Run after building client/dist. Use the iOS document-start script and hold
// back remote events so even a one-frame window for stale input is observable.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { test } from "node:test";

const { chromium } = createRequire(new URL("../../apps/extension/package.json", import.meta.url))("playwright-core");
const root = new URL("../../", import.meta.url);
const bridge = (await readFile(new URL("ios/Browsish/IosNativeBridgeJS.swift", root), "utf8")).split('#"""')[1].split('"""#')[0];

async function openPhone(t) {
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
  page.setDefaultTimeout(5000);
  page.on("pageerror", console.error);
  await page.route("**/*", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path !== "/" && !path.startsWith("/assets/")) return route.fulfill({ status: 404 });
    await route.fulfill({ path: new URL("client/dist" + (path === "/" ? "/index.html" : path), root).pathname });
  });
  await page.addInitScript({ content: `
    window.messages = [];
    window.webkit = { messageHandlers: { browsish: { postMessage: m => messages.push(JSON.parse(m)) } } };
    ${bridge}
    window.emit = ev => window.__BROWSISH_NATIVE__._dispatchViewEvent(1, ev);
    window.meta = (url, isLoading) => emit({ type: "pageMeta", url, isLoading, title: "", cursor: 0, canGoBack: true, canGoForward: false });
  ` });
  await page.goto("https://client.test/");
  await page.waitForFunction(() => messages.some(m => m.type === "view.create"));
  await page.evaluate(() => {
    emit({ type: "status", connected: true, transport: "WebSocket" });
    meta("https://old.test/", false);
  });
  await page.waitForFunction(() => messages.findLast(m => m.type === "nativeTouch.allow")?.enabled);
  return page;
}

test("Go immediately shields the old page and shows the submitted address", async t => {
  const page = await openPhone(t);
  await page.tap("#m-btn-url");
  await page.fill("#m-url-input", "next.test");
  await page.press("#m-url-input", "Enter");
  assert.equal(await page.evaluate(() => messages.find(m => m.name === "navigate")?.args[0]), "https://next.test");
  await page.touchscreen.tap(180, 250);
  assert.equal(await page.evaluate(() => messages.some(m => m.name === "pointer")), false, "tap reached previous page");
  assert.equal(await page.textContent("#mobile-url-label"), "next.test");
  assert.equal(await page.evaluate(() => messages.findLast(m => m.type === "nativeTouch.allow").enabled), false);
  await page.evaluate(() => {
    meta("https://old.test/", false);
    emit({ type: "sceneViewport", viewportW: 390, viewportH: 792 });
  });
  assert.equal(await page.textContent("#mobile-url-label"), "next.test");
  assert.ok(await page.isVisible("#navigation-cover"));
  await page.evaluate(() => meta("https://redirect.test/", true));
  assert.ok(await page.isVisible("#navigation-cover"));
  assert.equal(await page.textContent("#mobile-url-label"), "redirect.test");
  await page.evaluate(() => emit({ type: "sceneViewport", viewportW: 390, viewportH: 792 }));
  await page.waitForFunction(() => messages.findLast(m => m.type === "nativeTouch.allow").enabled);
  await page.touchscreen.tap(180, 250);
  assert.ok(await page.evaluate(() => messages.some(m => m.name === "pointer")));
});

test("a second Go supersedes the first, and switching tabs releases the page", async t => {
  const page = await openPhone(t);
  for (const address of ["first.test", "second.test"]) {
    await page.tap("#m-btn-url");
    await page.fill("#m-url-input", address);
    await page.press("#m-url-input", "Enter");
  }
  await page.evaluate(() => {
    meta("https://first.test/", true);
    emit({ type: "sceneViewport", viewportW: 390, viewportH: 792 });
  });
  assert.ok(await page.isVisible("#navigation-cover"));
  assert.equal(await page.textContent("#mobile-url-label"), "second.test");
  await page.evaluate(() => window.__browsish.tabSelect(2));
  assert.equal(await page.isVisible("#navigation-cover"), false);
  assert.equal(await page.evaluate(() => document.querySelector("#surface").inert), false);
});

test("a rejected address cannot leave the page covered indefinitely", async t => {
  const page = await openPhone(t);
  await page.clock.install();
  await page.tap("#m-btn-url");
  await page.fill("#m-url-input", "invalid.test");
  await page.press("#m-url-input", "Enter");
  assert.ok(await page.isVisible("#navigation-cover"));
  await page.clock.fastForward(16_000);
  assert.equal(await page.isVisible("#navigation-cover"), false);
  assert.equal(await page.textContent("#mobile-url-label"), "old.test");
});

test("a UIKit pan must not also send the initial finger displacement through WebKit", async t => {
  const page = await openPhone(t);
  const drag = () => page.evaluate(() => {
    const canvas = document.querySelector("#surface");
    for (const [type, y] of [["pointerdown", 300], ["pointermove", 290], ["pointercancel", 290]]) {
      canvas.dispatchEvent(new PointerEvent(type, { pointerType: "touch", pointerId: 7, clientX: 150, clientY: y }));
    }
  });
  const deltas = () => page.evaluate(() => messages.filter(m => m.name === "wheel").map(m => m.args[3]));
  await drag();
  assert.deepEqual(await deltas(), []);
  // WebKit must still handle a drag when there is no native recognizer.
  await page.evaluate(() => { window.__BROWSISH_NATIVE__.handlesTouchScroll = () => false; });
  await drag();
  assert.deepEqual(await deltas(), [10]);
});
