#!/usr/bin/env node
// End-to-end test of extension development in Browsish, driven entirely through the
// Browsish MCP tools (the local stdio server, which wraps the HTTP API and Chrome's CDP
// endpoint exactly like the deployed /mcp endpoint).
//
// It loads tests/e2e/fixtures/extensions/activetab-fixture and checks that a real
// toolbar click grants activeTab, the popup can be driven with browser_* tools, badges,
// commands, context menus, notifications, permission prompts, offscreen documents, side
// panel, options page, service worker lifecycle and logs work, and reload picks up a
// rebuild with the same extension id.
//
// Usage (needs `npm install` in deploy/cloudflare/container/mcp):
//   node tests/e2e/test_extension_dev.mjs --bin target/release/browsish-chrome/browsish
//   node tests/e2e/test_extension_dev.mjs --base-url http://127.0.0.1:4747 --cdp-url http://127.0.0.1:9222

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const mcpDir = path.join(repo, "deploy/cloudflare/container/mcp");
const fixtureSrc = path.join(here, "fixtures/extensions/activetab-fixture");
// Derived from the manifest `key`; Chrome must honor it for unpacked loads.
const FIXTURE_ID = "hmaofbgpjonamenppkpekefbacnbpmll";

const requireMcp = createRequire(path.join(mcpDir, "package.json"));
const importMcp = (spec) => import(pathToFileURL(requireMcp.resolve(spec)).href);
const { Client } = await importMcp("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = await importMcp("@modelcontextprotocol/sdk/client/stdio.js");
const { zipDirectory } = await import(pathToFileURL(path.join(mcpDir, "zip.mjs")).href);

const { values: opts } = parseArgs({
  options: {
    bin: { type: "string" },
    "base-url": { type: "string" },
    "cdp-url": { type: "string" },
    port: { type: "string", default: "4859" },
    "cdp-port": { type: "string", default: "9333" },
  },
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(what, fn, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
      last = v;
    } catch (err) {
      last = err;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}: ${last instanceof Error ? last.message : JSON.stringify(last)}`);
    }
    await sleep(150);
  }
}

// --- Browser + fixture page ---------------------------------------------------------------

function startFixtureServer() {
  const server = http.createServer((req, res) => {
    const html =
      "<!doctype html><html><head><title>Fixture Target Page</title></head>" +
      "<body style='margin:0'><h1 style='height:200px;margin:0'>Target page</h1>" +
      "<a id='link' href='/other'>A link</a></body></html>";
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function startBrowser() {
  if (opts["base-url"]) {
    return { base: opts["base-url"], cdp: opts["cdp-url"] ?? "http://127.0.0.1:9222", stop: async () => {} };
  }
  assert.ok(opts.bin, "pass --bin or --base-url");
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "browsish-ext-e2e-profile-"));
  const proc = spawn(
    opts.bin,
    [
      "--listen", `127.0.0.1:${opts.port}`,
      "--user-data-dir", profile,
      "--start-url", "about:blank",
      `--remote-debugging-port=${opts["cdp-port"]}`,
      "--remote-debugging-address=127.0.0.1",
      "--no-sandbox",
    ],
    { stdio: ["ignore", "inherit", "inherit"] },
  );
  const base = `http://127.0.0.1:${opts.port}`;
  await waitFor("browsish /healthz", async () => (await fetch(`${base}/healthz`)).ok, 40_000);
  return {
    base,
    cdp: `http://127.0.0.1:${opts["cdp-port"]}`,
    stop: async () => {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
      // Chrome's helper processes may still be flushing the profile briefly.
      await fs.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}

// --- MCP client helpers -------------------------------------------------------------------

let client;

function textOf(result) {
  return (result.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
}

async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) {
    throw new Error(`${name} failed: ${textOf(result)}`);
  }
  return result;
}

/** Calls a Browsish extension tool and returns its JSON payload. */
async function callJson(name, args = {}) {
  const result = await call(name, args);
  return JSON.parse(result.content[0].text);
}

async function callError(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, true, `${name} should fail`);
  return textOf(result);
}

async function snapshot() {
  return textOf(await call("browser_snapshot"));
}

/** Ref of the element whose snapshot line matches `pattern`, e.g. /button "Save note"/. */
function refFor(snap, pattern) {
  const line = snap.split("\n").find((l) => pattern.test(l));
  assert.ok(line, `no element matching ${pattern} in snapshot:\n${snap}`);
  const m = line.match(/\[ref=([^\]]+)\]/);
  assert.ok(m, `no ref on line ${line}`);
  return m[1];
}

async function clickButton(label) {
  const snap = await snapshot();
  await call("browser_click", { element: `${label} button`, target: refFor(snap, new RegExp(`button "${label}"`)) });
}

async function swEval(expression) {
  return (await callJson("browsish_extension_service_worker", { extension_id: FIXTURE_ID, action: "evaluate", expression })).value;
}

async function storage(key) {
  return swEval(`chrome.storage.local.get(${JSON.stringify(key)}).then((r) => r[${JSON.stringify(key)}] ?? null)`);
}

async function surfaces(kind) {
  const { surfaces } = await callJson("browsish_extension_surfaces", { extension_id: FIXTURE_ID });
  return surfaces.filter((s) => !kind || s.kind === kind);
}

async function logs(params = {}) {
  return (await callJson("browsish_extension_logs", { extension_id: FIXTURE_ID, limit: 2000, ...params })).entries;
}

async function waitForLog(what, predicate, params = {}) {
  return waitFor(`log: ${what}`, async () => (await logs(params)).find(predicate));
}

async function selectTargetPage(fixtureUrl) {
  const { tabs } = await (await fetch(`${browser.base}/api/tabs`)).json();
  const tab = tabs.find((t) => t.kind === "tab" && t.url.startsWith(fixtureUrl));
  assert.ok(tab, `fixture tab not found in ${JSON.stringify(tabs)}`);
  await callJson("browsish_extension_select_surface", { tab_id: tab.tab_id });
  return tab.tab_id;
}

async function pageMarker() {
  return textOf(await call("browser_evaluate", { function: "() => document.body.dataset.fixtureMarker ?? 'none'" }));
}

// --- Test ---------------------------------------------------------------------------------

const browser = await startBrowser();
const fixtureServer = await startFixtureServer();
const fixtureUrl = `http://127.0.0.1:${fixtureServer.address().port}/`;
const work = await fs.mkdtemp(path.join(os.tmpdir(), "browsish-ext-e2e-"));
const extDir = path.join(work, "dist");
await fs.cp(fixtureSrc, extDir, { recursive: true });

client = new Client({ name: "browsish-ext-e2e", version: "1.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [path.join(mcpDir, "stdio.mjs")],
    env: {
      ...process.env,
      BROWSISH_HTTP_ENDPOINT: browser.base,
      BROWSISH_CDP_ENDPOINT: browser.cdp,
      BROWSISH_MCP_OUTPUT_DIR: path.join(work, "mcp-out"),
    },
    stderr: "inherit",
  }),
);

let failed = false;
try {
  console.log("1. MCP server lists browser and extension tools");
  const { tools } = await client.listTools();
  const names = new Set(tools.map((t) => t.name));
  for (const name of ["browser_snapshot", "browser_click", "browsish_extension_click_action", "browsish_extension_logs"]) {
    assert.ok(names.has(name), `missing tool ${name}`);
  }

  console.log("2. Open the target page and load the fixture unpacked");
  await call("browser_navigate", { url: fixtureUrl });
  const loaded = await callJson("browsish_extension_load_unpacked", { path: extDir });
  assert.equal(loaded.extension.id, FIXTURE_ID, "manifest key determines the id");
  assert.equal(loaded.extension.location, "unpacked");
  assert.equal(loaded.extension.version, "1.0.0");
  assert.equal(loaded.extension.action.title, "ActiveTab Fixture");
  assert.deepEqual(
    loaded.extension.commands.map((c) => c.name).sort(),
    ["_execute_action", "say-hello"],
  );
  await waitForLog("service worker start", (e) => e.source === "service_worker" && e.message === "fixture service worker started v1.0.0");

  console.log("3. activeTab is not granted before the toolbar click");
  await selectTargetPage(fixtureUrl);
  const injectBefore = await swEval(
    "chrome.tabs.query({active: true, lastFocusedWindow: true}).then(([t]) => chrome.scripting.executeScript({target: {tabId: t.id}, func: () => 1})).then(() => 'granted', (e) => 'denied: ' + e.message)",
  );
  assert.match(injectBefore, /^denied: /);
  const before = (await callJson("browsish_extension_get", { extension_id: FIXTURE_ID })).extension;
  assert.equal(before.site_access.interaction, "active_tab", "activeTab pending a user gesture");

  console.log("4. A real toolbar click opens the popup, which drives scripting on the tab");
  const click = await callJson("browsish_extension_click_action", { extension_id: FIXTURE_ID });
  assert.equal(click.result, "popup");
  assert.ok(click.popup_tab_id, "popup is a Browsish target");
  assert.match(click.popup_url, /popup\.html$/);
  let snap = await snapshot();
  assert.match(snap, /Fixture v1\.0\.0/);
  await clickButton("Inject into page");
  await waitFor("inject result", async () => /inject: ok \(Fixture Target Page\)/.test(await snapshot()));
  const ext = (await callJson("browsish_extension_get", { extension_id: FIXTURE_ID })).extension;
  assert.equal(ext.action.badge_text, "OK");
  assert.equal(ext.action.badge_background_color, "#00aa00ff");
  assert.equal(ext.site_access.interaction, "granted", "the click granted activeTab");

  console.log("5. Type into the popup and persist to storage");
  snap = await snapshot();
  await call("browser_type", { element: "Note", target: refFor(snap, /textbox "Note"/), text: "hello from mcp" });
  await clickButton("Save note");
  await waitFor("note saved", async () => (await storage("note")) === "hello from mcp");
  await waitForLog("popup console", (e) => e.source === "extension_page" && e.message === "fixture popup opened");

  console.log("6. The page was modified through activeTab");
  await selectTargetPage(fixtureUrl);
  assert.match(await pageMarker(), /popup/);

  console.log("7. Closing the popup like a click outside");
  await callJson("browsish_extension_close_popup");
  await waitFor("popup gone", async () => (await surfaces("extension_popup")).length === 0);
  assert.match(
    await callError("browsish_extension_click_action", { extension_id: FIXTURE_ID, tab_id: click.popup_tab_id }),
    /is not an open browser tab/,
    "a stale tab id is rejected, not run on some other tab",
  );

  console.log("8. Context menu items from a real right-click, and clicking one");
  const menu = await callJson("browsish_extension_context_menu", { extension_id: FIXTURE_ID, x: 40, y: 40 });
  assert.equal(menu.params.page_url, fixtureUrl);
  assert.ok(menu.items.some((i) => i.id === "fixture-page" && i.label === "Fixture: mark page"), JSON.stringify(menu.items));
  const linkSnap = await snapshot();
  const linkMenu = await callJson("browsish_extension_context_menu", {
    extension_id: FIXTURE_ID,
    target: refFor(linkSnap, /link "A link"/),
    element: "A link",
    item_id: "fixture-page",
  });
  assert.equal(linkMenu.clicked, "fixture-page");
  assert.equal(linkMenu.params.link_url, `${fixtureUrl}other`);
  await waitFor("context menu handled", async () => (await storage("lastMenu"))?.linkUrl === `${fixtureUrl}other`);
  assert.match(await waitFor("marker", async () => ((await pageMarker()).includes("context-menu") ? "context-menu" : null)), /context-menu/);
  const actionMenu = await callJson("browsish_extension_context_menu", { extension_id: FIXTURE_ID, context: "action" });
  assert.ok(actionMenu.items.some((i) => i.id === "fixture-action"), JSON.stringify(actionMenu.items));

  console.log("9. Keyboard commands");
  await callJson("browsish_extension_run_command", { extension_id: FIXTURE_ID, command: "say-hello" });
  await waitFor("command handled", async () => (await storage("lastCommand")) === "say-hello");
  await callJson("browsish_extension_run_command", { extension_id: FIXTURE_ID, command: "_execute_action" });
  const popupFromShortcut = await waitFor("popup from shortcut", async () => (await surfaces("extension_popup"))[0]);
  assert.match(popupFromShortcut.url, /popup\.html$/);

  console.log("10. Notifications from the extension, clicked as the user");
  await callJson("browsish_extension_select_surface", { tab_id: popupFromShortcut.tab_id });
  await clickButton("Show notification");
  const note = await waitFor("notification", async () =>
    (await callJson("browsish_notifications")).notifications.find((n) => n.title === "Fixture notification"),
  );
  await callJson("browsish_notification_action", { notification_id: note.id, action: "click" });
  await waitFor("notification click handled", async () => (await storage("notificationClicked")) === "fixture-note");

  console.log("11. chrome.permissions.request shows a prompt that can be accepted");
  await clickButton("Request history permission");
  const prompt = await waitFor("permission prompt", async () =>
    (await callJson("browsish_prompts")).prompts.find((p) => p.kind === "extension_install"),
  );
  assert.equal(prompt.details.prompt_type, "permissions");
  assert.equal(prompt.details.extension_id, FIXTURE_ID);
  await callJson("browsish_prompt_resolve", { prompt_id: prompt.id, action: "accept" });
  await waitFor("permission granted", async () => /history permission: granted/.test(await snapshot()));
  assert.equal(await swEval("chrome.permissions.contains({permissions: ['history']})"), true);

  console.log("12. Offscreen documents are surfaces too");
  await clickButton("Create offscreen document");
  const offscreen = await waitFor("offscreen surface", async () => (await surfaces("offscreen_document")).find((s) => s.tab_id));
  const offscreenValue = await callJson("browsish_extension_evaluate", { tab_id: offscreen.tab_id, expression: "globalThis.fixtureOffscreen" });
  assert.equal(offscreenValue.value, "ready");
  await callJson("browsish_extension_close_popup");

  console.log("13. Pinning");
  assert.equal((await callJson("browsish_extension_set_pinned", { extension_id: FIXTURE_ID, pinned: true })).pinned, true);
  assert.equal((await callJson("browsish_extension_get", { extension_id: FIXTURE_ID })).extension.action.pinned, true);
  assert.equal((await callJson("browsish_extension_set_pinned", { extension_id: FIXTURE_ID, pinned: false })).pinned, false);

  console.log("14. Site access is only offered for host permissions");
  await selectTargetPage(fixtureUrl);
  assert.match(
    await callError("browsish_extension_site_access", { extension_id: FIXTURE_ID, access: "on_all_sites" }),
    /cannot be selected/,
  );

  console.log("15. Options page");
  await callJson("browsish_extension_open_options", { extension_id: FIXTURE_ID });
  snap = await snapshot();
  assert.match(snap, /Fixture options/);
  await call("browser_click", { element: "Feature enabled", target: refFor(snap, /checkbox "Feature enabled"/) });
  await waitFor("option saved", async () => (await storage("featureEnabled")) === true);

  console.log("16. Side panel");
  await selectTargetPage(fixtureUrl);
  const panel = await callJson("browsish_extension_side_panel", { extension_id: FIXTURE_ID });
  assert.ok(panel.side_panel?.tab_id, `side panel opened: ${JSON.stringify(panel)}`);
  assert.match(await snapshot(), /note: hello from mcp/);
  await callJson("browsish_extension_side_panel", { extension_id: FIXTURE_ID, select: false });

  console.log("17. Service worker errors and lifecycle");
  await swEval("setTimeout(() => { throw new Error('fixture boom'); }, 0), 'scheduled'");
  await waitForLog("uncaught error", (e) => e.source === "service_worker" && e.level === "error" && /fixture boom/.test(e.message));
  await callJson("browsish_extension_service_worker", { extension_id: FIXTURE_ID, action: "stop" });
  await waitFor("worker stopped", async () =>
    (await callJson("browsish_extension_service_worker", { extension_id: FIXTURE_ID, action: "status" })).running === false,
  );
  await waitForLog("stopped event", (e) => e.source === "lifecycle" && e.message === "service worker stopped");
  await callJson("browsish_extension_service_worker", { extension_id: FIXTURE_ID, action: "start" });
  await waitFor("worker running", async () =>
    (await callJson("browsish_extension_service_worker", { extension_id: FIXTURE_ID, action: "status" })).running === true,
  );

  console.log("18. Reload picks up a rebuild with the same id");
  const manifestPath = path.join(extDir, "manifest.json");
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  manifest.version = "1.0.1";
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  const { last_seq: seqBeforeReload } = await callJson("browsish_extension_logs", { extension_id: FIXTURE_ID, limit: 1 });
  const reloaded = await callJson("browsish_extension_reload", { extension_id: FIXTURE_ID, path: extDir });
  assert.equal(reloaded.extension.id, FIXTURE_ID);
  assert.equal(reloaded.extension.version, "1.0.1");
  await waitForLog(
    "restarted worker",
    (e) => e.message === "fixture service worker started v1.0.1",
    { since: seqBeforeReload, source: "service_worker" },
  );
  await selectTargetPage(fixtureUrl);
  await callJson("browsish_extension_click_action", { extension_id: FIXTURE_ID });
  assert.match(await snapshot(), /Fixture v1\.0\.1/);
  await callJson("browsish_extension_close_popup");

  console.log("19. Zip uploads keep a stable id per slot");
  const keyless = path.join(work, "keyless");
  await fs.cp(fixtureSrc, keyless, { recursive: true });
  const keylessManifest = JSON.parse(await fs.readFile(path.join(keyless, "manifest.json"), "utf8"));
  delete keylessManifest.key;
  keylessManifest.name = "Browsish Keyless Fixture";
  delete keylessManifest.commands;
  await fs.writeFile(path.join(keyless, "manifest.json"), JSON.stringify(keylessManifest));
  const zip = (await zipDirectory(keyless)).toString("base64");
  const first = await callJson("browsish_extension_load_unpacked", { zip_base64: zip, name: "keyless-fixture" });
  assert.equal(first.staged, true);
  const second = await callJson("browsish_extension_reload", { extension_id: first.extension.id, zip_base64: zip });
  assert.equal(second.extension.id, first.extension.id);
  const third = await callJson("browsish_extension_load_unpacked", { zip_base64: zip, name: "keyless-fixture" });
  assert.equal(third.extension.id, first.extension.id);
  await callJson("browsish_extension_uninstall", { extension_id: first.extension.id });
  assert.match(
    await callError("browsish_extension_uninstall", { extension_id: first.extension.id }),
    /extension not found/,
  );

  console.log("\nALL EXTENSION DEVELOPMENT E2E CHECKS PASSED");
} catch (err) {
  failed = true;
  console.error(err);
} finally {
  await client.close().catch(() => {});
  fixtureServer.close();
  await browser.stop();
  await fs.rm(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
