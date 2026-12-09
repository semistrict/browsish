// Shared core of the Browsish MCP tools: the real @playwright/mcp browser tools, driven
// over Chrome's CDP endpoint, plus the Browsish extension tools. Used by the container
// HTTP bridge (server.mjs, behind the Cloudflare Worker's /mcp) and by the local stdio
// MCP server (stdio.mjs).

import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { chromium } from "playwright-core";

import { EXTENSION_TOOLS, callExtensionTool } from "./extension_tools.mjs";
import { COLLAB_TOOLS, callCollabTool } from "./collab_tools.mjs";

const require = createRequire(import.meta.url);
const { createConnection } = require("@playwright/mcp");

export const config = {
  cdpEndpoint: process.env.BROWSISH_CDP_ENDPOINT || "http://127.0.0.1:9222",
  browsishHttp: (process.env.BROWSISH_HTTP_ENDPOINT || "http://127.0.0.1:4747").replace(/\/+$/, ""),
  authToken: process.env.BROWSISH_AUTH_TOKEN || "",
  outputDir: process.env.BROWSISH_MCP_OUTPUT_DIR || "/tmp/playwright-mcp",
};

const MAX_INLINE_SNAPSHOT_CHARS = 48_000;

let connectionPromise = null;
let cachedServer = null;
let browser = null;
let callQueue = Promise.resolve();

function enqueue(fn) {
  const next = callQueue.then(fn, fn);
  callQueue = next.catch(() => {});
  return next;
}

export async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

/** Calls the Browsish HTTP API and returns parsed JSON (throws on HTTP errors). */
export async function browsishFetch(apiPath, { method = "GET", body, headers = {}, timeoutMs = 30_000 } = {}) {
  const init = {
    method,
    headers: { ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (config.authToken) {
    init.headers.Authorization = `Bearer ${config.authToken}`;
  }
  if (body !== undefined) {
    if (body instanceof Uint8Array) {
      init.body = body;
    } else {
      init.body = JSON.stringify(body);
      init.headers["Content-Type"] = "application/json";
    }
  }
  const res = await fetch(`${config.browsishHttp}${apiPath}`, init);
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(data?.error || `${method} ${apiPath} returned ${res.status}`);
    err.statusCode = res.status;
    throw err;
  }
  return data;
}

export async function waitForCdpReady(timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${config.cdpEndpoint}/json/version`, {
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) {
        const data = await res.json();
        if (data && typeof data.webSocketDebuggerUrl === "string") {
          return data;
        }
      }
      lastErr = new Error(`CDP /json/version returned ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await sleep(200);
  }
  throw new Error(
    `Timed out waiting for Chromium CDP at ${config.cdpEndpoint}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
  );
}

/** Makes sure Browsish has at least one tab so Playwright has a page to act on. */
export async function ensureBrowsishTabOpen() {
  try {
    const listData = await browsishFetch("/api/tabs", { timeoutMs: 2000 });
    const tabs = Array.isArray(listData?.tabs) ? listData.tabs : [];
    if (tabs.some((t) => t.kind === "tab" || t.kind === undefined)) return;
    await browsishFetch("/api/tabs", { method: "POST", body: {}, timeoutMs: 5000 });
    for (let i = 0; i < 20; i++) {
      try {
        const res = await fetch(`${config.cdpEndpoint}/json/list`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) {
          const targets = await res.json();
          if (Array.isArray(targets) && targets.some((t) => t?.type === "page")) return;
        }
      } catch {
        // retry
      }
      await sleep(100);
    }
  } catch {
    // Non-fatal: Playwright can still open its own tab if needed.
  }
}

/** The Playwright BrowserContext the MCP tools share (Chrome's default profile context). */
export async function getBrowserContext() {
  if (!browser || !browser.isConnected()) {
    browser = await chromium.connectOverCDP(config.cdpEndpoint, { timeout: 30_000 });
  }
  const [context] = browser.contexts();
  if (!context) {
    throw new Error("Chrome exposed no browser context over CDP");
  }
  return context;
}

export async function resetConnection() {
  const oldServer = cachedServer;
  const oldBrowser = browser;
  cachedServer = null;
  connectionPromise = null;
  browser = null;
  if (oldServer && typeof oldServer.close === "function") {
    await oldServer.close().catch(() => {});
  }
  if (oldBrowser) {
    // Disconnects the CDP client only; the Browsish browser keeps running.
    await oldBrowser.close().catch(() => {});
  }
}

async function getServer() {
  if (cachedServer) return cachedServer;
  if (connectionPromise) return connectionPromise;

  connectionPromise = (async () => {
    await fs.mkdir(config.outputDir, { recursive: true });
    process.chdir(config.outputDir);
    const server = await createConnection(
      {
        capabilities: ["core", "vision"],
        imageResponses: "allow",
        outputDir: config.outputDir,
        ignoreRoots: true,
        sharedBrowserContext: true,
      },
      getBrowserContext,
    );
    cachedServer = server;
    return server;
  })().finally(() => {
    connectionPromise = null;
  });

  return connectionPromise;
}

function isTransientDisconnect(err) {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("econnrefused") ||
    msg.includes("econnreset") ||
    msg.includes("target page, context or browser has been closed") ||
    msg.includes("browser has been closed") ||
    msg.includes("connection closed") ||
    msg.includes("websocket is closed") ||
    msg.includes("socket hang up") ||
    msg.includes("session closed")
  );
}

function mimeFromExt(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  return "image/png";
}

function insideOutputDir(candidate) {
  const resolvedOut = path.resolve(config.outputDir);
  return candidate === resolvedOut || candidate.startsWith(resolvedOut + path.sep);
}

async function maybeAttachSavedScreenshot(result) {
  if (!result || result.isError || !Array.isArray(result.content)) {
    return result;
  }
  if (result.content.some((c) => c && c.type === "image" && typeof c.data === "string")) {
    return result;
  }
  // If Playwright saved a screenshot file without attaching an inline image block,
  // attach it so remote MCP clients can see it.
  for (const item of result.content) {
    if (!item || item.type !== "text" || typeof item.text !== "string") continue;
    const match = item.text.match(/([^\s"'`()]+\.(?:png|jpe?g|webp))/i);
    if (!match) continue;
    const candidate = path.isAbsolute(match[1]) ? match[1] : path.resolve(config.outputDir, match[1]);
    if (!insideOutputDir(candidate)) continue;
    try {
      const data = await fs.readFile(candidate);
      if (data.byteLength > 0 && data.byteLength <= 15 * 1024 * 1024) {
        return {
          ...result,
          content: [...result.content, { type: "image", data: data.toString("base64"), mimeType: mimeFromExt(candidate) }],
        };
      }
    } catch {
      // ignore
    }
  }
  return result;
}

async function inlineLocalArtifactLinks(result) {
  if (!result || !Array.isArray(result.content)) {
    return result;
  }
  const updatedContent = [];
  for (const item of result.content) {
    if (!item || item.type !== "text" || typeof item.text !== "string") {
      updatedContent.push(item);
      continue;
    }
    const linkRe = /^-\s+\[Snapshot\]\(([^)\r\n]+\.yml)\)\s*$/gm;
    let text = item.text;
    for (const match of Array.from(text.matchAll(linkRe))) {
      const rawPath = match[1].trim();
      const candidate = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(config.outputDir, rawPath);
      if (!insideOutputDir(candidate)) continue;
      try {
        const yaml = await fs.readFile(candidate, "utf8");
        const body =
          yaml.length > MAX_INLINE_SNAPSHOT_CHARS
            ? `${yaml.slice(0, MAX_INLINE_SNAPSHOT_CHARS)}\n# ... truncated (${yaml.length} chars total; use browser_snapshot with depth/target or browser_find)`
            : yaml;
        text = text.replace(match[0], `\`\`\`yaml\n${body.trimEnd()}\n\`\`\``);
      } catch {
        // leave original line if unreadable
      }
    }
    updatedContent.push({ ...item, text });
  }
  return { ...result, content: updatedContent };
}

async function callPlaywrightToolOnce(name, rawArgs) {
  await waitForCdpReady();
  if (name !== "browser_close") {
    await ensureBrowsishTabOpen();
  }
  const server = await getServer();
  const handler = server._requestHandlers?.get("tools/call");
  if (typeof handler !== "function") {
    throw new Error("Playwright MCP server is missing tools/call handler");
  }
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? { ...rawArgs } : {};
  if (name === "browser_take_screenshot" && args.scale === undefined) {
    args.scale = "css";
  }
  // Restrict any explicit filename to a basename inside the output dir (which is cwd).
  if (typeof args.filename === "string" && args.filename.trim()) {
    args.filename = path.basename(args.filename.trim());
  }
  let result = await handler({ method: "tools/call", params: { name, arguments: args } }, {});
  if (name === "browser_take_screenshot") {
    result = await maybeAttachSavedScreenshot(result);
  }
  result = await inlineLocalArtifactLinks(result);
  if (name === "browser_close") {
    await resetConnection();
  }
  return result;
}

/** Runs a @playwright/mcp tool, reconnecting once on transient CDP disconnects. */
export async function callPlaywrightTool(name, args) {
  try {
    const result = await callPlaywrightToolOnce(name, args);
    if (result?.isError && Array.isArray(result.content)) {
      const text = result.content
        .filter((c) => c?.type === "text" && typeof c.text === "string")
        .map((c) => c.text)
        .join("\n");
      if (isTransientDisconnect(text)) {
        await resetConnection();
        return await callPlaywrightToolOnce(name, args);
      }
    }
    return result;
  } catch (err) {
    if (isTransientDisconnect(err)) {
      await resetConnection();
      return await callPlaywrightToolOnce(name, args);
    }
    throw err;
  }
}

async function listPlaywrightTools() {
  const server = await getServer();
  const handler = server._requestHandlers?.get("tools/list");
  if (typeof handler !== "function") {
    throw new Error("Playwright MCP server is missing tools/list handler");
  }
  return handler({ method: "tools/list", params: {} }, {});
}

const EXTENSION_TOOL_NAMES = new Set(EXTENSION_TOOLS.map((t) => t.name));
const COLLAB_TOOL_NAMES = new Set(COLLAB_TOOLS.map((t) => t.name));

/** All tools: @playwright/mcp browser tools followed by Browsish extension and collab tools. */
export async function listTools() {
  const { tools } = await listPlaywrightTools();
  return { tools: [...tools, ...EXTENSION_TOOLS, ...COLLAB_TOOLS] };
}

/** Calls any tool by name. Calls are serialized, as they share one browser. */
export async function callTool(name, args) {
  return enqueue(async () => {
    if (COLLAB_TOOL_NAMES.has(name)) {
      try {
        return await callCollabTool(name, args ?? {}, { browsishFetch });
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        };
      }
    }
    if (EXTENSION_TOOL_NAMES.has(name)) {
      try {
        return await callExtensionTool(name, args ?? {}, {
          browsishFetch,
          getBrowserContext,
          callPlaywrightTool,
          config,
        });
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        };
      }
    }
    return callPlaywrightTool(name, args);
  });
}
