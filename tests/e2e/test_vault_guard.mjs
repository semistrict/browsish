#!/usr/bin/env node
// End-to-end test that agents cannot see into a password manager (docs/EXTENSIONS.md,
// "Password managers"). It loads tests/e2e/fixtures/extensions/vault-fixture, which has
// Bitwarden's id, and tries every way in: the server's CDP, DevTools and content endpoints,
// Chrome's --remote-debugging-port (popup, page, iframe, workers, tab target, auto-attach),
// reading the extension's storage from an ordinary page, staying attached to a tab that
// navigates to the vault, and the MCP tools. The person using the browser must still see
// the popup, other pages must still be open to agents, and Ctrl+Shift+L must be the
// extension's.
//
// Usage (needs `npm install` in deploy/cloudflare/container/mcp):
//   node tests/e2e/test_vault_guard.mjs --bin target/release/browsish-chrome/browsish

import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  api,
  cdpConnect,
  evaluateInTab,
  startBrowsish,
  startFixtureServer,
  startMcpClient,
  surfaceStreams,
  waitFor,
} from "./harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const VAULT_ID = "nngceckbapebfimnlniiiahkandclblb";
const VAULT_URL = `chrome-extension://${VAULT_ID}/vault.html`;
const SECRET = "vault-fixture-secret";
/** Moves the page itself to the vault, as following a link does. */
const GO_TO_VAULT = `void (location.href = ${JSON.stringify(VAULT_URL)})`;

const { values: opts } = parseArgs({
  options: {
    bin: { type: "string" },
    port: { type: "string", default: "4879" },
    "cdp-port": { type: "string", default: "9349" },
  },
});
assert.ok(opts.bin, "pass --bin");

const site = await startFixtureServer();
const siteUrl = `http://127.0.0.1:${site.address().port}/`;
const browser = await startBrowsish({ bin: opts.bin, port: opts.port, cdpPort: opts["cdp-port"] });
const wsBase = browser.base.replace(/^http/, "ws");
const cdpWsBase = browser.cdp.replace(/^http/, "ws");

const post = (route, body = {}) => api(browser.base, route, { method: "POST", body });
const tabById = async (id) => (await api(browser.base, "/api/tabs")).tabs.find((t) => t.tab_id === id);

async function openTab(url) {
  const { tab_id } = await post("/api/tabs", { url });
  await waitFor(`tab ${tab_id} on ${url}`, async () => {
    const tab = await tabById(tab_id);
    return tab?.url === url && tab.devtools_id && !tab.is_loading;
  });
  return tab_id;
}

/** Every endpoint of the server that hands out a tab's content refuses `tabId`. */
async function assertServerRefuses(tabId) {
  const gets = ["reference.png", "archive.mhtml", "elements?x=5&y=5", "reference-frame.jpg", "cdp", "devtools"];
  const upgrade = { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==" };
  for (const what of gets) {
    const status = await httpStatus(`/api/tabs/${tabId}/${what}`, /^(cdp|devtools)$/.test(what) ? upgrade : {});
    assert.equal(status, 403, `GET ${what}`);
  }
  for (const [what, body] of [["devtools/node-at", { x: 5, y: 5 }], ["devtools/fetch", { url: siteUrl }], ["reference-frames", {}]]) {
    const res = await fetch(`${browser.base}/api/tabs/${tabId}/${what}`, { method: "POST", body: JSON.stringify(body) });
    assert.equal(res.status, 403, `POST ${what}`);
  }
}

/** `fetch` cannot ask for a WebSocket upgrade. */
function httpStatus(route, headers) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${browser.base}${route}`, { headers }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode);
    });
    req.on("error", reject);
  });
}

/** A DevTools connection straight to a target over --remote-debugging-port answers nothing. */
async function assertPortRefuses(targetId) {
  const ws = new WebSocket(`${cdpWsBase}/devtools/page/${targetId}`);
  const messages = [];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`target ${targetId} stayed connected: ${JSON.stringify(messages)}`)),
      10_000,
    );
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "document.body.innerText" } }));
    ws.onmessage = (ev) => messages.push(JSON.parse(ev.data));
    ws.onclose = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  assert.equal(messages.find((m) => m.id === 1), undefined, `target ${targetId} answered: ${JSON.stringify(messages)}`);
}

let root;
let mcp;
let failed = false;
try {
  console.log("1. A password manager is marked as one, and has the shortcut it asks for");
  const page = await openTab(siteUrl);
  const { extension } = await post("/api/extensions/unpacked", {
    path: path.join(here, "fixtures/extensions/vault-fixture"),
  });
  assert.equal(extension.id, VAULT_ID, "manifest key determines the id");
  assert.equal(extension.vault, true, "marked as a vault");
  assert.equal(
    extension.commands.find((c) => c.name === "autofill_login")?.accelerator?.shortcut,
    "Ctrl+Shift+L",
    "Chrome does not keep the shortcut",
  );

  root = await cdpConnect((await (await fetch(`${browser.cdp}/json/version`)).json()).webSocketDebuggerUrl);
  const attached = [];
  // As Playwright does: every new target is held until it is told to run.
  root.on("Target.attachedToTarget", ({ targetInfo, sessionId }) => {
    attached.push(targetInfo);
    root.send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
  });
  await root.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });

  console.log("2. The popup opens and streams to the person using the browser, and to nobody else");
  const popup = await post(`/api/extensions/${VAULT_ID}/action`, { tab_id: page });
  assert.equal(popup.result, "popup");
  await surfaceStreams(browser.base, { tab: popup.popup_tab_id });
  const popupTab = await waitFor("popup target", async () => {
    const tab = await tabById(popup.popup_tab_id);
    return tab?.devtools_id && tab;
  });
  assert.equal(popupTab.vault, true);
  await assertServerRefuses(popup.popup_tab_id);
  await assertPortRefuses(popupTab.devtools_id);
  await assert.rejects(root.send("Target.attachToTarget", { targetId: popupTab.devtools_id, flatten: true }));
  await post("/api/extensions/popup/close");

  console.log("3. The service worker refuses DevTools clients");
  const worker = await waitFor("service worker target", async () => {
    const { targetInfos } = await root.send("Target.getTargets");
    // Chrome registers the worker some time after it loads the extension, and refuses to start it until then.
    return (
      targetInfos.find((t) => t.type === "service_worker" && t.url.includes(VAULT_ID)) ??
      post(`/api/extensions/${VAULT_ID}/service-worker/start`).then(() => null)
    );
  });
  await assertPortRefuses(worker.targetId);
  await assert.rejects(root.send("Target.attachToTarget", { targetId: worker.targetId, flatten: true }));

  console.log("4. A vault page in a tab is refused, and so is staying attached to a tab that goes to one");
  const vaultTab = await openTab(VAULT_URL);
  await assertServerRefuses(vaultTab);
  await assertPortRefuses((await tabById(vaultTab)).devtools_id);

  // The only dedicated worker there is. Chrome lists it without its URL, so an agent can still find it.
  const dedicated = await waitFor("dedicated worker target", async () =>
    (await root.send("Target.getTargets")).targetInfos.find((t) => t.type === "worker"),
  );
  await assertPortRefuses(dedicated.targetId);
  await assert.rejects(root.send("Target.attachToTarget", { targetId: dedicated.targetId, flatten: true }));

  // A "tab" target has no content of its own, but attaches its client to the pages in it.
  const tabTarget = async (url) =>
    (await root.send("Target.getTargets", { filter: [{ type: "tab" }] })).targetInfos.find((t) => t.url === url).targetId;
  await assert.rejects(root.send("Target.attachToTarget", { targetId: await tabTarget(VAULT_URL), flatten: true }));

  const watchedUrl = `${siteUrl}?watched`;
  const watched = await openTab(watchedUrl);
  const { sessionId } = await root.send("Target.attachToTarget", { targetId: await tabTarget(watchedUrl), flatten: true });
  const pages = [];
  root.on("Target.attachedToTarget", (event) => pages.push(event.sessionId));
  await root.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
  await waitFor("the tab's page session", () => pages.length > 0);
  const readTitle = (page) => root.send("Runtime.evaluate", { expression: "document.title" }, page);
  assert.equal((await readTitle(pages[0])).result.value, "Fixture Target Page");
  root.send("Runtime.evaluate", { expression: GO_TO_VAULT }, pages[0]).catch(() => {});
  await waitFor("the watched tab to show the vault", async () => (await tabById(watched)).url === VAULT_URL);
  for (const page of pages) await assert.rejects(readTitle(page));

  for (const endpoint of ["server", "port"]) {
    const moving = await openTab(siteUrl);
    const client = await cdpConnect(
      endpoint === "server"
        ? `${wsBase}/api/tabs/${moving}/cdp`
        : `${cdpWsBase}/devtools/page/${(await tabById(moving)).devtools_id}`,
    );
    assert.equal(await client.evaluate("document.title"), "Fixture Target Page");
    await assert.rejects(client.send("Page.navigate", { url: VAULT_URL }), /Not allowed/);
    // The reply may be lost with the session, which ends as the navigation starts.
    client.evaluate(GO_TO_VAULT).catch(() => {});
    await waitFor(`the ${endpoint} to end the session`, () => client.closed);
    await waitFor("the tab to show the vault", async () => (await tabById(moving)).url === VAULT_URL);
  }

  console.log("5. A page the vault runs in gives away neither its iframe nor its storage");
  const menu = await openTab(`${siteUrl}?menu`);
  const session = await cdpConnect(`${wsBase}/api/tabs/${menu}/cdp`);
  const children = [];
  session.on("Target.attachedToTarget", ({ targetInfo }) => children.push(targetInfo.url));
  await session.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  await waitFor("the vault's iframe", () => session.evaluate("!!document.querySelector('iframe')"));
  const frame = await waitFor("the iframe's target", async () =>
    (await root.send("Target.getTargets")).targetInfos.find((t) => t.type === "iframe" && t.url === VAULT_URL),
  );
  await assert.rejects(root.send("Target.attachToTarget", { targetId: frame.targetId, flatten: true }));
  assert.deepEqual(children.filter((url) => url.includes(VAULT_ID)), [], "not auto-attached either");
  for (const [method, params] of [
    ["Extensions.getStorageItems", {}],
    ["Extensions.setStorageItems", { values: { secret: "replaced" } }],
    ["Extensions.clearStorageItems", {}],
  ]) {
    await assert.rejects(session.send(method, { id: VAULT_ID, storageArea: "local", ...params }), undefined, method);
  }
  session.close();

  console.log("6. Nothing attached to the vault on its own");
  assert.deepEqual(attached.filter((t) => t.url.includes(VAULT_ID)), []);

  console.log("7. Ordinary pages are still open to agents, with a session each");
  const [a, b] = await Promise.all([1, 2].map(() => cdpConnect(`${wsBase}/api/tabs/${page}/cdp`)));
  const heard = { a: 0, b: 0 };
  a.on("Runtime.consoleAPICalled", () => heard.a++);
  b.on("Runtime.consoleAPICalled", () => heard.b++);
  await a.send("Runtime.enable");
  await b.evaluate("console.log('hello')");
  await waitFor("the event", () => heard.a === 1);
  assert.equal(heard.b, 0, "only the session that asked for events hears them");
  a.close();
  assert.equal(await b.evaluate("document.title"), "Fixture Target Page", "closing one leaves the other");
  b.close();
  assert.equal((await fetch(`${browser.base}/api/tabs/${page}/reference.png`)).status, 200);

  console.log("8. Ctrl+Shift+L reaches the extension");
  await post(`/api/extensions/${VAULT_ID}/commands/autofill_login`, { tab_id: menu });
  await waitFor("the command", async () =>
    (await evaluateInTab(browser.base, menu, "document.body.dataset.vaultCommand")) === "autofill_login",
  );

  console.log("9. The MCP tools open the popup for the user, and say why they stay out of it");
  mcp = await startMcpClient(browser);
  const opened = await mcp.call("browsish_extension_click_action", { extension_id: VAULT_ID, tab_id: page });
  assert.match(opened, /password manager/);
  assert.doesNotMatch(opened, new RegExp(SECRET));
  const surface = JSON.parse(opened.slice(0, opened.lastIndexOf("}") + 1)).popup_tab_id;
  for (const [name, args] of [
    ["browsish_extension_evaluate", { tab_id: surface, expression: "document.body.innerText" }],
    ["browsish_extension_select_surface", { tab_id: surface }],
    ["browsish_extension_service_worker", { extension_id: VAULT_ID, action: "evaluate", expression: "chrome.storage.local.get()" }],
  ]) {
    assert.match(await mcp.callError(name, args), /password manager/, name);
  }
  await mcp.call("browser_navigate", { url: `${siteUrl}?menu` });
  const snapshot = await mcp.call("browser_snapshot");
  assert.match(snapshot, /Target page/, "a page with the vault's iframe still snapshots");
  assert.doesNotMatch(snapshot, new RegExp(SECRET));

  console.log("PASS");
} catch (err) {
  failed = true;
  console.error("FAIL", err);
} finally {
  await mcp?.close().catch(() => {});
  root?.close();
  await browser.stop();
  site.close();
}
process.exit(failed ? 1 : 0);
