// End-to-end test of the keyboard, pressed by a person in the web client:
//   - Enter starts a new line in a text box and submits a form;
//   - an extension's keyboard shortcut runs its command, ahead of the client's own shortcuts;
//   - the client keeps the shortcuts no extension has.
//
// Usage (needs Playwright in deploy/cloudflare/container/mcp):
//   node tests/e2e/test_keyboard.mjs --bin target/release/browsish-chrome/browsish

import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { api, evaluateInTab, startBrowsish, startFixtureServer, startViewerBrowser, viewerState, waitFor, waitForValue } from "./harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: opts } = parseArgs({
  options: {
    bin: { type: "string" },
    "client-dir": { type: "string" },
    port: { type: "string", default: "4875" },
    "cdp-port": { type: "string", default: "9345" },
    "viewer-port": { type: "string", default: "4876" },
    "viewer-cdp-port": { type: "string", default: "9346" },
  },
});
assert.ok(opts.bin, "pass --bin");

const site = await startFixtureServer();
const siteUrl = `http://127.0.0.1:${site.address().port}/`;
const inner = await startBrowsish({
  bin: opts.bin, port: opts.port, cdpPort: opts["cdp-port"], clientDir: opts["client-dir"],
});
const viewers = await startViewerBrowser({
  bin: opts.bin,
  port: opts["viewer-port"],
  cdpPort: opts["viewer-cdp-port"],
});
let failed = false;
try {
  // Before the page opens, so its content script runs there.
  const { extension } = await api(inner.base, "/api/extensions/unpacked", {
    method: "POST",
    body: { path: path.join(here, "fixtures/extensions/vault-fixture") },
  });
  const viewer = await viewers.open(`${inner.base}/?worker=1&hud=0&url=${encodeURIComponent(siteUrl)}`);
  const tabId = await waitFor("the page shown", async () => {
    const { tabs } = await api(inner.base, "/api/tabs");
    const page = tabs.find((t) => t.url.startsWith(siteUrl));
    return page && (await viewerState(viewer)).activeTabId === page.tab_id && page.tab_id;
  });
  const inPage = (expression) => evaluateInTab(inner.base, tabId, expression);
  const focused = () => viewer.evaluate(() => document.activeElement?.id);

  await inPage(`document.body.innerHTML = '<form><input id="field"></form><textarea id="box"></textarea>';
    document.forms[0].onsubmit = (e) => { e.preventDefault(); document.body.dataset.submitted = field.value; };`);
  await viewer.focus("#viewport-wrap canvas");

  console.log("1. Enter starts a new line, and submits a form");
  await inPage("box.focus()");
  for (const key of ["a", "Enter", "b", "Shift+Enter", "c"]) await viewer.keyboard.press(key);
  await waitForValue("the lines", () => inPage("box.value"), "a\nb\nc");
  await inPage("field.focus()");
  for (const key of ["h", "i", "Enter"]) await viewer.keyboard.press(key);
  await waitForValue("the form", () => inPage("document.body.dataset.submitted"), "hi");

  console.log("2. An extension's shortcut runs its command");
  await viewer.waitForSelector(`.ext-toolbar-btn[data-extension-id="${extension.id}"]`);
  await viewer.keyboard.press("Control+Shift+L");
  await waitForValue("the command", () => inPage("document.body.dataset.vaultCommand"), "autofill_login");
  assert.notEqual(await focused(), "url-input", "the client leaves the shortcut to the extension");

  console.log("3. Ctrl+L still goes to the address bar");
  await viewer.keyboard.press("Control+L");
  await waitForValue("the address bar", () => focused(), "url-input");

  console.log("4. Address bars opt out of 1Password and Enter still navigates");
  for (const id of ["url-input", "m-url-input"]) {
    assert.ok(await viewer.locator(`#${id}`).evaluate((field) => field.hasAttribute("data-1p-ignore")), id);
  }
  const destination = siteUrl + "?address-bar";
  await viewer.fill("#url-input", destination);
  await viewer.keyboard.press("Enter");
  await waitForValue("the destination", () => inPage("location.href"), destination);

  console.log("PASS keyboard e2e");
} catch (err) {
  failed = true;
  console.error("FAIL", err);
} finally {
  await viewers.stop();
  await inner.stop();
  site.close();
}
process.exit(failed ? 1 : 0);
