// Browsish MCP tools for developing and testing Chrome extensions.
//
// Browser-level UI (toolbar action, popup, pinning, keyboard commands, context menus,
// site access, side panel, permission prompts, notifications) goes through Browsish's
// HTTP API, which has Chrome run the same code a real user gesture runs. Page-level
// interaction with extension surfaces (popup, options page, side panel, extension tabs)
// uses the regular browser_* tools after `browsish_extension_select_surface` (or a click
// that opens a popup) makes that surface the current Playwright tab.
//
// Password managers (`vault: true`) are for the person using the browser alone: Chrome lets
// no agent into their pages or service worker, and these tools say so.

import fs from "node:fs/promises";
import path from "node:path";
import { evaluateInTarget } from "./cdp-evaluate.mjs";
import { zipDirectory } from "./zip.mjs";

const EXT_ID = {
  type: "string",
  description: "Extension ID (32 chars a-p), as returned by browsish_extension_list or browsish_extension_load_unpacked.",
};
const TAB_ID = {
  type: "number",
  description: "Browsish tab id the interaction applies to. Defaults to the active browser tab.",
};

function tool(name, title, description, properties, required = [], annotations = {}) {
  return {
    name,
    description,
    inputSchema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties,
      ...(required.length ? { required } : {}),
      additionalProperties: false,
    },
    annotations: { title, readOnlyHint: false, destructiveHint: false, openWorldHint: true, ...annotations },
  };
}

const READ_ONLY = { readOnlyHint: true };

export const EXTENSION_TOOLS = [
  tool(
    "browsish_extension_list",
    "List extensions",
    "List installed extensions with their toolbar action state (title, badge text and colors, icon, pinned), keyboard commands, site access and service worker state, as seen from the active tab.",
    { tab_id: TAB_ID },
    [],
    READ_ONLY,
  ),
  tool(
    "browsish_extension_get",
    "Get extension",
    "Get one extension's full state: action title/badge/icon/popup/pinned for a tab, permissions, install warnings, commands, site access and whether its service worker is running.",
    { extension_id: EXT_ID, tab_id: TAB_ID },
    ["extension_id"],
    READ_ONLY,
  ),
  tool(
    "browsish_extension_load_unpacked",
    "Load unpacked extension",
    "Load an unpacked extension, like \"Load unpacked\" in chrome://extensions with developer mode on. Pass `path` (a directory containing manifest.json, readable by this MCP server; it is loaded in place when the browser runs on this machine, otherwise zipped and uploaded) or `zip_base64` (a zip of the extension directory). Re-loading the same directory or `name` keeps the extension id (the manifest `key` is honored).",
    {
      path: { type: "string", description: "Absolute path of the unpacked extension directory (e.g. a build's dist/)." },
      zip_base64: { type: "string", description: "Base64 zip of the extension directory (manifest.json at the top level or in one folder)." },
      name: { type: "string", description: "Stable slot name for uploads; defaults to the manifest name. Uploads with the same name replace each other (same extension id)." },
    },
  ),
  tool(
    "browsish_extension_reload",
    "Reload extension",
    "Reload an unpacked extension after a rebuild (the Reload button in chrome://extensions) without recreating the browser session or profile. For extensions uploaded as a zip, pass the new build as `path` or `zip_base64`.",
    {
      extension_id: EXT_ID,
      path: { type: "string", description: "New build directory to upload first (uploaded extensions only)." },
      zip_base64: { type: "string", description: "New build as a base64 zip (uploaded extensions only)." },
    },
    ["extension_id"],
  ),
  tool(
    "browsish_extension_click_action",
    "Click extension action",
    "Click the extension's toolbar button on a tab exactly like a user: Chrome grants activeTab for that tab, then opens the popup, toggles the side panel, or fires action.onClicked. When a popup opens it becomes the current tab for browser_snapshot / browser_click / browser_type etc. (unless select_popup is false).",
    {
      extension_id: EXT_ID,
      tab_id: TAB_ID,
      select_popup: { type: "boolean", description: "Make the opened popup the current tab for browser_* tools (default true)." },
    },
    ["extension_id"],
  ),
  tool(
    "browsish_extension_close_popup",
    "Close extension popup",
    "Close the open extension popup, as clicking outside it does (the popup's pagehide/unload handlers run).",
    {},
  ),
  tool(
    "browsish_extension_set_pinned",
    "Pin or unpin extension",
    "Pin the extension's action to the toolbar or unpin it into the extensions menu.",
    { extension_id: EXT_ID, pinned: { type: "boolean" } },
    ["extension_id", "pinned"],
  ),
  tool(
    "browsish_extension_run_command",
    "Press extension shortcut",
    "Trigger one of the extension's `commands` through the browser window's keyboard shortcut handling, as pressing its shortcut does. `_execute_action` opens the popup (and grants activeTab). List commands with browsish_extension_get.",
    { extension_id: EXT_ID, command: { type: "string", description: "Command name from the manifest, e.g. `_execute_action` or `toggle-feature`." }, tab_id: TAB_ID },
    ["extension_id", "command"],
  ),
  tool(
    "browsish_extension_context_menu",
    "Extension context menu",
    "Right-click a page element and list the extension's context menu items for it (as chrome.contextMenus shows them), or click one with `item_id` (fires contextMenus.onClicked and grants activeTab). Target the element with `target` (a ref from browser_snapshot, or a selector), or `x`/`y` CSS pixel coordinates. Use context \"action\" for items on the toolbar button's own menu.",
    {
      extension_id: EXT_ID,
      target: { type: "string", description: "Exact target element reference from the current tab's browser_snapshot, or a unique element selector." },
      element: { type: "string", description: "Human-readable element description (for the log)." },
      x: { type: "number", description: "X coordinate in CSS pixels (when not using target)." },
      y: { type: "number", description: "Y coordinate in CSS pixels (when not using target)." },
      context: { type: "string", enum: ["page", "action"], description: "page (default): right-click the page; action: the toolbar button's context menu." },
      item_id: { type: "string", description: "Menu item id (from a previous listing) to click." },
      tab_id: TAB_ID,
    },
    ["extension_id"],
  ),
  tool(
    "browsish_extension_site_access",
    "Set extension site access",
    "Choose the extension's site access for the tab's site, as in the extensions menu: on_click, on_site, or on_all_sites.",
    { extension_id: EXT_ID, access: { type: "string", enum: ["on_click", "on_site", "on_all_sites"] }, tab_id: TAB_ID },
    ["extension_id", "access"],
  ),
  tool(
    "browsish_extension_side_panel",
    "Toggle extension side panel",
    "Open or close the extension's side panel in the browser window. An opened side panel is listed by browsish_extension_surfaces and can be selected for browser_* tools.",
    { extension_id: EXT_ID, tab_id: TAB_ID, select: { type: "boolean", description: "Select the opened side panel for browser_* tools (default true)." } },
    ["extension_id"],
  ),
  tool(
    "browsish_extension_open_options",
    "Open extension options",
    "Open the extension's options page and make it the current tab. mode \"tab\" (default) opens the options URL in a tab; \"chrome\" uses Chrome's own behavior (may embed it in chrome://extensions).",
    { extension_id: EXT_ID, mode: { type: "string", enum: ["tab", "chrome"] } },
    ["extension_id"],
  ),
  tool(
    "browsish_extension_surfaces",
    "List extension surfaces",
    "List open extension surfaces — action popup, side panel, offscreen documents, extension pages in tabs — and service workers, with the tab_id to select or evaluate in.",
    { extension_id: { ...EXT_ID, description: "Only this extension (optional)." } },
    [],
    READ_ONLY,
  ),
  tool(
    "browsish_extension_select_surface",
    "Select extension surface",
    "Make an extension surface (popup, side panel, options or other extension tab) the current tab, so browser_snapshot, browser_click, browser_type, browser_press_key, browser_select_option, browser_hover, browser_take_screenshot and browser_evaluate act on it. Pass a tab_id from browsish_extension_surfaces, or extension_id + kind.",
    {
      tab_id: { type: "number", description: "Surface tab_id from browsish_extension_surfaces." },
      extension_id: EXT_ID,
      kind: { type: "string", enum: ["extension_popup", "extension_side_panel", "offscreen_document", "tab"] },
    },
  ),
  tool(
    "browsish_extension_evaluate",
    "Evaluate in extension surface",
    "Evaluate a JavaScript expression in any extension surface by tab_id, including offscreen documents that have no visible page. Returns the JSON value (promises are awaited). Password managers (vault: true) are closed to agents.",
    { tab_id: { type: "number", description: "Surface tab_id from browsish_extension_surfaces." }, expression: { type: "string" } },
    ["tab_id", "expression"],
  ),
  tool(
    "browsish_extension_service_worker",
    "Extension service worker",
    "Inspect or control the extension's MV3 service worker: status (running or stopped), stop (terminate it, as Chrome does when idle), start (wake it), or evaluate an expression in it.",
    {
      extension_id: EXT_ID,
      action: { type: "string", enum: ["status", "stop", "start", "evaluate"] },
      expression: { type: "string", description: "JavaScript expression for action=evaluate (promises are awaited)." },
    },
    ["extension_id", "action"],
  ),
  tool(
    "browsish_extension_logs",
    "Extension logs",
    "Read console output, uncaught errors and lifecycle events (service worker started/stopped) from the extension's service worker and pages. Poll incrementally with `since` (the returned last_seq).",
    {
      extension_id: EXT_ID,
      since: { type: "number", description: "Only entries with seq greater than this." },
      level: { type: "string", enum: ["debug", "info", "warning", "error"], description: "Minimum level." },
      source: { type: "string", enum: ["service_worker", "extension_page", "manifest", "lifecycle"] },
      limit: { type: "number", description: "Maximum entries (newest kept), default 200." },
      clear: { type: "boolean", description: "Clear the stored log after reading." },
    },
    ["extension_id"],
    READ_ONLY,
  ),
  tool(
    "browsish_prompts",
    "List browser prompts",
    "List browser prompts: extension install/permission dialogs (chrome.permissions.request), web permission requests (notifications, camera, geolocation...) from pages and extension pages, JavaScript dialogs and file choosers.",
    { state: { type: "string", enum: ["pending", "accepted", "denied", "dismissed"], description: "Filter by state (default pending)." } },
    [],
    READ_ONLY,
  ),
  tool(
    "browsish_prompt_resolve",
    "Answer browser prompt",
    "Answer a prompt from browsish_prompts as the user: accept / deny for permission and extension prompts (accept_once for one-time web permissions), accept / dismiss for dialogs.",
    {
      prompt_id: { type: "string" },
      action: { type: "string", enum: ["accept", "accept_once", "deny", "dismiss"] },
      prompt_text: { type: "string", description: "Text for window.prompt() dialogs." },
    },
    ["prompt_id", "action"],
  ),
  tool(
    "browsish_notifications",
    "List notifications",
    "List notifications shown by pages and extensions (chrome.notifications), newest first.",
    {},
    [],
    READ_ONLY,
  ),
  tool(
    "browsish_notification_action",
    "Click or close notification",
    "Click (optionally a button) or close a notification as the user, firing chrome.notifications.onClicked / onButtonClicked / onClosed or the service worker notificationclick.",
    {
      notification_id: { type: "string" },
      action: { type: "string", enum: ["click", "close"] },
      button_index: { type: "number", description: "Button to click (action=click)." },
    },
    ["notification_id", "action"],
  ),
  tool(
    "browsish_extension_install",
    "Install packed extension",
    "Install a packed extension from the Chrome Web Store (ID or URL) or a base64 .crx.",
    {
      store_id_or_url: { type: "string" },
      crx_base64: { type: "string" },
      filename: { type: "string" },
    },
  ),
  tool(
    "browsish_extension_set_enabled",
    "Enable or disable extension",
    "Enable or disable an installed extension.",
    { extension_id: EXT_ID, enabled: { type: "boolean" } },
    ["extension_id", "enabled"],
  ),
  tool(
    "browsish_extension_uninstall",
    "Uninstall extension",
    "Uninstall an extension.",
    { extension_id: EXT_ID },
    ["extension_id"],
    { destructiveHint: true },
  ),
];

function result(data, note) {
  const content = [{ type: "text", text: JSON.stringify(data, null, 2) }];
  if (note) content.push({ type: "text", text: note });
  return { content };
}

function required(args, key) {
  const v = args[key];
  if (v === undefined || v === null || v === "") {
    throw new Error(`missing required argument: ${key}`);
  }
  return v;
}

function enc(v) {
  return encodeURIComponent(String(v));
}

function isLoopback(urlString) {
  const host = new URL(urlString).hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

const VAULT_CLOSED =
  "This extension is a password manager: agents cannot see into it or drive it. " +
  "Ask the person using the browser to unlock it and fill in the login.";

// --- Playwright page <-> Browsish target mapping ------------------------------------------

async function devtoolsIdOf(context, page) {
  const session = await context.newCDPSession(page);
  try {
    const { targetInfo } = await session.send("Target.getTargetInfo");
    return targetInfo.targetId;
  } finally {
    await session.detach().catch(() => {});
  }
}

async function pageForDevtoolsId(context, devtoolsId, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const page of context.pages()) {
      try {
        if ((await devtoolsIdOf(context, page)) === devtoolsId) return page;
      } catch {
        // page closing
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no Playwright page for DevTools target ${devtoolsId}`);
}

async function waitForDevtoolsId(deps, tabId, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // A surface Chrome has just opened (listed by /api/extensions/surfaces) may not be
    // adopted into Browsish's tab list yet, nor have its DevTools target.
    const { tabs } = await deps.browsishFetch("/api/tabs");
    const tab = tabs.find((t) => t.tab_id === tabId);
    if (tab?.vault) throw new Error(VAULT_CLOSED);
    if (tab?.devtools_id) return tab.devtools_id;
    if (Date.now() > deadline) {
      throw new Error(tab ? `tab ${tabId} has no DevTools target yet` : `Browsish tab ${tabId} not found`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

function parseMcpTabs(listResult) {
  const text = (listResult?.content || [])
    .filter((c) => c?.type === "text")
    .map((c) => c.text)
    .join("\n");
  const tabs = [];
  for (const m of text.matchAll(/^- (\d+):( \(current\))? \[(.*)\]\((.*)\)/gm)) {
    tabs.push({ index: Number(m[1]), current: Boolean(m[2]), title: m[3], url: m[4] });
  }
  return tabs;
}

/** Makes `page` the current @playwright/mcp tab. */
async function selectPage(deps, page) {
  const context = page.context();
  const mcpTabs = parseMcpTabs(await deps.callPlaywrightTool("browser_tabs", { action: "list" }));
  const url = page.url();
  const byPosition = context.pages().indexOf(page);
  const index =
    mcpTabs[byPosition]?.url === url ? byPosition : mcpTabs.find((t) => t.url === url)?.index;
  if (index === undefined) {
    throw new Error(`surface ${url} is not in the Playwright tab list`);
  }
  return deps.callPlaywrightTool("browser_tabs", { action: "select", index });
}

/** The current @playwright/mcp tab's page. */
async function currentPage(deps) {
  const context = await deps.getBrowserContext();
  const mcpTabs = parseMcpTabs(await deps.callPlaywrightTool("browser_tabs", { action: "list" }));
  const current = mcpTabs.find((t) => t.current);
  if (!current) throw new Error("no current tab");
  const pages = context.pages();
  const page = pages[current.index]?.url() === current.url ? pages[current.index] : pages.find((p) => p.url() === current.url);
  if (!page) throw new Error(`current tab ${current.url} not found`);
  return page;
}

async function selectBrowsishTab(deps, tabId) {
  const devtoolsId = await waitForDevtoolsId(deps, tabId);
  const context = await deps.getBrowserContext();
  const page = await pageForDevtoolsId(context, devtoolsId);
  return selectPage(deps, page);
}

async function isVault(deps, extensionId) {
  return Boolean((await deps.browsishFetch(`/api/extensions/${enc(extensionId)}`)).extension?.vault);
}

/** Makes a surface a tool has just opened the current tab; a password manager's stays the user's. */
async function selectOpened(deps, extensionId, tabId) {
  if (await isVault(deps, extensionId)) return VAULT_CLOSED;
  return selectedNote(await selectBrowsishTab(deps, tabId));
}

async function browsishTabIdForPage(deps, page) {
  const devtoolsId = await devtoolsIdOf(page.context(), page);
  const { tabs } = await deps.browsishFetch("/api/tabs");
  const tab = tabs.find((t) => t.devtools_id === devtoolsId);
  if (!tab) throw new Error(`page ${page.url()} is not a Browsish tab`);
  return tab.tab_id;
}

function selectedNote(selection) {
  const text = (selection?.content || []).filter((c) => c?.type === "text").map((c) => c.text).join("\n");
  return `Selected for browser_* tools:\n${text}`;
}

// --- Evaluation in surfaces and service workers -------------------------------------------

async function evaluateViaBrowsishCdp(deps, tabId, expression) {
  const base = new URL(deps.config.browsishHttp);
  base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
  base.pathname = `${base.pathname.replace(/\/+$/, "")}/api/tabs/${tabId}/cdp`;
  if (deps.config.authToken) base.searchParams.set("token", deps.config.authToken);
  return evaluateInTarget(base.toString(), expression);
}

async function findServiceWorker(context, extensionId, timeoutMs = 5000) {
  const prefix = `chrome-extension://${extensionId}/`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const worker = context.serviceWorkers().find((w) => w.url().startsWith(prefix));
    if (worker) return worker;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function realpathOrSelf(p) {
  return fs.realpath(path.resolve(p)).catch(() => path.resolve(p));
}

async function uploadBody(args) {
  if (args.zip_base64) return { zip_base64: args.zip_base64, name: args.name };
  if (args.path) {
    const zip = await zipDirectory(path.resolve(args.path));
    // Without a name the server uses the manifest name, so two builds both
    // living in dist/ folders get separate slots.
    return { zip_base64: zip.toString("base64"), name: args.name };
  }
  return null;
}

// --- Dispatch -----------------------------------------------------------------------------

/**
 * Runs an extension tool. `deps` provides `browsishFetch`, `getBrowserContext`,
 * `callPlaywrightTool` and `config` from the bridge.
 */
export async function callExtensionTool(name, args, deps) {
  const api = deps.browsishFetch;
  switch (name) {
    case "browsish_extension_list": {
      const q = args.tab_id ? `?tab_id=${enc(args.tab_id)}` : "";
      return result(await api(`/api/extensions${q}`));
    }
    case "browsish_extension_get": {
      const q = args.tab_id ? `?tab_id=${enc(args.tab_id)}` : "";
      return result(await api(`/api/extensions/${enc(required(args, "extension_id"))}${q}`));
    }
    case "browsish_extension_load_unpacked": {
      let body;
      if (args.path && !args.zip_base64 && isLoopback(deps.config.browsishHttp)) {
        body = { path: path.resolve(args.path) };
      } else {
        body = await uploadBody(args);
      }
      if (!body) throw new Error("pass `path` or `zip_base64`");
      return result(await api("/api/extensions/unpacked", { method: "POST", body, timeoutMs: 60_000 }));
    }
    case "browsish_extension_reload": {
      const id = required(args, "extension_id");
      const current = await api(`/api/extensions/${enc(id)}`);
      // A build loaded in place from this machine is re-read directly; uploads need the new files.
      const loadedInPlace =
        args.path &&
        isLoopback(deps.config.browsishHttp) &&
        current.extension?.path &&
        (await realpathOrSelf(args.path)) === (await realpathOrSelf(current.extension.path));
      const upload = args.zip_base64 || (args.path && !loadedInPlace) ? await uploadBody(args) : null;
      return result(await api(`/api/extensions/${enc(id)}/reload`, { method: "POST", body: upload ?? {}, timeoutMs: 60_000 }));
    }
    case "browsish_extension_click_action": {
      const id = required(args, "extension_id");
      const reply = await api(`/api/extensions/${enc(id)}/action`, { method: "POST", body: args.tab_id ? { tab_id: args.tab_id } : {} });
      if (reply.popup_tab_id && args.select_popup !== false) {
        return result(reply, await selectOpened(deps, id, reply.popup_tab_id));
      }
      return result(reply);
    }
    case "browsish_extension_close_popup":
      return result(await api("/api/extensions/popup/close", { method: "POST", body: {} }));
    case "browsish_extension_set_pinned": {
      if (typeof args.pinned !== "boolean") throw new Error("`pinned` must be a boolean");
      return result(
        await api(`/api/extensions/${enc(required(args, "extension_id"))}/pin`, {
          method: "POST",
          body: { pinned: args.pinned },
        }),
      );
    }
    case "browsish_extension_run_command": {
      const id = required(args, "extension_id");
      const reply = await api(`/api/extensions/${enc(id)}/commands/${enc(required(args, "command"))}`, {
        method: "POST",
        body: args.tab_id ? { tab_id: args.tab_id } : {},
      });
      return result(reply);
    }
    case "browsish_extension_context_menu": {
      const id = required(args, "extension_id");
      const body = { context: args.context ?? "page" };
      if (args.item_id) body.item_id = args.item_id;
      if (args.tab_id) body.tab_id = args.tab_id;
      if (body.context === "page") {
        if (args.target) {
          const page = args.tab_id ? await pageForDevtoolsId(await deps.getBrowserContext(), await waitForDevtoolsId(deps, args.tab_id)) : await currentPage(deps);
          // Snapshot refs ("e12") resolve through Playwright's aria-ref engine; anything else is a selector.
          const selector = /^e\d+$/.test(args.target) ? `aria-ref=${args.target}` : args.target;
          const box = await page.locator(selector).boundingBox({ timeout: 5000 });
          if (!box) throw new Error(`element ${args.target} is not visible`);
          body.x = box.x + box.width / 2;
          body.y = box.y + box.height / 2;
          body.tab_id ??= await browsishTabIdForPage(deps, page);
        } else if (typeof args.x === "number" && typeof args.y === "number") {
          body.x = args.x;
          body.y = args.y;
          if (!body.tab_id) body.tab_id = await browsishTabIdForPage(deps, await currentPage(deps));
        } else {
          throw new Error("pass `target` (from browser_snapshot) or `x` and `y`");
        }
      }
      return result(await api(`/api/extensions/${enc(id)}/context-menu`, { method: "POST", body }));
    }
    case "browsish_extension_site_access":
      return result(
        await api(`/api/extensions/${enc(required(args, "extension_id"))}/site-access`, {
          method: "PUT",
          body: { access: required(args, "access"), ...(args.tab_id ? { tab_id: args.tab_id } : {}) },
        }),
      );
    case "browsish_extension_side_panel": {
      const id = required(args, "extension_id");
      const reply = await api(`/api/extensions/${enc(id)}/side-panel`, { method: "POST", body: args.tab_id ? { tab_id: args.tab_id } : {} });
      if (args.select === false) return result(reply);
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const { surfaces } = await api(`/api/extensions/surfaces?extension_id=${enc(id)}`);
        const panel = surfaces.find((s) => s.kind === "extension_side_panel" && s.tab_id);
        if (panel) return result({ ...reply, side_panel: panel }, await selectOpened(deps, id, panel.tab_id));
        await new Promise((r) => setTimeout(r, 150));
      }
      return result({ ...reply, side_panel: null }, "No side panel is open (it was closed, or the extension has none).");
    }
    case "browsish_extension_open_options": {
      const id = required(args, "extension_id");
      const reply = await api(`/api/extensions/${enc(id)}/options`, { method: "POST", body: args.mode ? { mode: args.mode } : {} });
      if (reply.tab_id) return result(reply, await selectOpened(deps, id, reply.tab_id));
      return result(reply);
    }
    case "browsish_extension_surfaces": {
      const q = args.extension_id ? `?extension_id=${enc(args.extension_id)}` : "";
      return result(await api(`/api/extensions/surfaces${q}`));
    }
    case "browsish_extension_select_surface": {
      let tabId = args.tab_id;
      if (!tabId) {
        const id = required(args, "extension_id");
        const kind = args.kind ?? "extension_popup";
        const { surfaces } = await api(`/api/extensions/surfaces?extension_id=${enc(id)}`);
        tabId = surfaces.find((s) => s.kind === kind && s.tab_id)?.tab_id;
        if (!tabId) throw new Error(`no open ${kind} for ${id}`);
      }
      return result({ ok: true, tab_id: tabId }, selectedNote(await selectBrowsishTab(deps, tabId)));
    }
    case "browsish_extension_evaluate": {
      const tabId = required(args, "tab_id");
      const expression = required(args, "expression");
      await waitForDevtoolsId(deps, tabId);
      return result({ value: await evaluateViaBrowsishCdp(deps, tabId, expression) });
    }
    case "browsish_extension_service_worker": {
      const id = required(args, "extension_id");
      const action = required(args, "action");
      if (action === "status") return result(await api(`/api/extensions/${enc(id)}/service-worker`));
      if (action === "stop" || action === "start") {
        return result(await api(`/api/extensions/${enc(id)}/service-worker/${action}`, { method: "POST", body: {} }));
      }
      if (action === "evaluate") {
        const expression = required(args, "expression");
        if (await isVault(deps, id)) throw new Error(VAULT_CLOSED);
        const status = await api(`/api/extensions/${enc(id)}/service-worker`);
        if (!status.running) throw new Error("the service worker is stopped; start it first (action=start)");
        const worker = await findServiceWorker(await deps.getBrowserContext(), id);
        if (!worker) throw new Error("service worker target not found");
        return result({ value: await worker.evaluate(expression) });
      }
      throw new Error(`unknown action ${action}`);
    }
    case "browsish_extension_logs": {
      const id = required(args, "extension_id");
      const params = new URLSearchParams();
      for (const key of ["since", "level", "source"]) if (args[key] !== undefined) params.set(key, String(args[key]));
      params.set("limit", String(args.limit ?? 200));
      const logs = await api(`/api/extensions/${enc(id)}/logs?${params}`);
      if (args.clear) await api(`/api/extensions/${enc(id)}/logs`, { method: "DELETE" });
      return result(logs);
    }
    case "browsish_prompts":
      return result(await api(`/api/prompts?state=${enc(args.state ?? "pending")}`));
    case "browsish_prompt_resolve":
      return result(
        await api(`/api/prompts/${enc(required(args, "prompt_id"))}/resolve`, {
          method: "POST",
          body: { action: required(args, "action"), decided_by: "mcp", ...(args.prompt_text ? { prompt_text: args.prompt_text } : {}) },
        }),
      );
    case "browsish_notifications":
      return result(await api("/api/notifications"));
    case "browsish_notification_action": {
      const id = enc(required(args, "notification_id"));
      if (required(args, "action") === "click") {
        return result(await api(`/api/notifications/${id}/click`, { method: "POST", body: args.button_index !== undefined ? { button_index: args.button_index } : {} }));
      }
      return result(await api(`/api/notifications/${id}/dismiss`, { method: "POST", body: {} }));
    }
    case "browsish_extension_install": {
      const body = {};
      for (const key of ["store_id_or_url", "crx_base64", "filename"]) if (args[key]) body[key] = args[key];
      return result(await api("/api/extensions/install", { method: "POST", body, timeoutMs: 90_000 }));
    }
    case "browsish_extension_set_enabled": {
      const id = enc(required(args, "extension_id"));
      return result(await api(`/api/extensions/${id}/${args.enabled ? "enable" : "disable"}`, { method: "POST", body: {} }));
    }
    case "browsish_extension_uninstall":
      return result(await api(`/api/extensions/${enc(required(args, "extension_id"))}`, { method: "DELETE" }));
    default:
      throw new Error(`unknown extension tool ${name}`);
  }
}
