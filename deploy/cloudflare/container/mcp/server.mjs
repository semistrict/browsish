import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createConnection } = require("@playwright/mcp");

const PORT = Number(process.env.BROWSISH_MCP_PORT || 4748);
const HOST = process.env.BROWSISH_MCP_HOST || "0.0.0.0";
const CDP_ENDPOINT = process.env.BROWSISH_CDP_ENDPOINT || "http://127.0.0.1:9222";
const BROWSISH_HTTP = process.env.BROWSISH_HTTP_ENDPOINT || "http://127.0.0.1:4747";
const OUTPUT_DIR = process.env.BROWSISH_MCP_OUTPUT_DIR || "/tmp/playwright-mcp";
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_INLINE_SNAPSHOT_CHARS = 48_000;

let connectionPromise = null;
let cachedServer = null;
let callQueue = Promise.resolve();

function enqueue(fn) {
  const next = callQueue.then(fn, fn);
  callQueue = next.catch(() => {});
  return next;
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function waitForCdpReady(timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${CDP_ENDPOINT}/json/version`, {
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
    `Timed out waiting for Chromium CDP at ${CDP_ENDPOINT}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
  );
}

async function ensureBrowsishTabOpen() {
  try {
    const listRes = await fetch(`${BROWSISH_HTTP}/api/tabs`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!listRes.ok) return;
    const listData = await listRes.json();
    const tabs = Array.isArray(listData?.tabs) ? listData.tabs : [];
    if (tabs.length > 0) return;

    const createRes = await fetch(`${BROWSISH_HTTP}/api/tabs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(5000),
    });
    await createRes.body?.cancel();

    // Wait briefly for the new page target to appear in Chrome's CDP target list.
    for (let i = 0; i < 20; i++) {
      try {
        const targetsRes = await fetch(`${CDP_ENDPOINT}/json/list`, {
          signal: AbortSignal.timeout(1000),
        });
        if (targetsRes.ok) {
          const targets = await targetsRes.json();
          if (Array.isArray(targets) && targets.some((t) => t?.type === "page")) {
            return;
          }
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

async function resetConnection() {
  const old = cachedServer;
  cachedServer = null;
  connectionPromise = null;
  if (old && typeof old.close === "function") {
    await old.close().catch(() => {});
  }
}

async function getServer() {
  if (cachedServer) return cachedServer;
  if (connectionPromise) return connectionPromise;

  connectionPromise = (async () => {
    await fs.mkdir(OUTPUT_DIR, { recursive: true });
    process.chdir(OUTPUT_DIR);
    const server = await createConnection({
      browser: {
        cdpEndpoint: CDP_ENDPOINT,
        cdpTimeout: 30_000,
      },
      capabilities: ["core", "vision"],
      imageResponses: "allow",
      outputDir: OUTPUT_DIR,
      ignoreRoots: true,
      sharedBrowserContext: true,
    });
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

async function maybeAttachSavedScreenshot(result) {
  if (!result || result.isError || !Array.isArray(result.content)) {
    return result;
  }
  const hasImage = result.content.some((c) => c && c.type === "image" && typeof c.data === "string");
  if (hasImage) return result;

  // If Playwright saved a screenshot file without attaching an inline image block,
  // try to read the saved file from OUTPUT_DIR and attach it so remote MCP clients can see it.
  for (const item of result.content) {
    if (!item || item.type !== "text" || typeof item.text !== "string") continue;
    const match = item.text.match(/([^\s"'`()]+\.(?:png|jpe?g|webp))/i);
    if (!match) continue;
    const rawPath = match[1];
    const candidate = path.isAbsolute(rawPath) ? rawPath : path.resolve(OUTPUT_DIR, rawPath);
    const resolvedOut = path.resolve(OUTPUT_DIR);
    if (!candidate.startsWith(resolvedOut + path.sep) && candidate !== resolvedOut) {
      continue;
    }
    try {
      const data = await fs.readFile(candidate);
      if (data.byteLength > 0 && data.byteLength <= 15 * 1024 * 1024) {
        return {
          ...result,
          content: [
            ...result.content,
            {
              type: "image",
              data: data.toString("base64"),
              mimeType: mimeFromExt(candidate),
            },
          ],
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
  const resolvedOut = path.resolve(OUTPUT_DIR);
  const updatedContent = [];
  for (const item of result.content) {
    if (!item || item.type !== "text" || typeof item.text !== "string") {
      updatedContent.push(item);
      continue;
    }
    const linkRe = /^-\s+\[Snapshot\]\(([^)\r\n]+\.yml)\)\s*$/gm;
    let text = item.text;
    const matches = Array.from(text.matchAll(linkRe));
    for (const match of matches) {
      const rawPath = match[1].trim();
      const candidate = path.isAbsolute(rawPath)
        ? path.resolve(rawPath)
        : path.resolve(OUTPUT_DIR, rawPath);
      if (!candidate.startsWith(resolvedOut + path.sep) && candidate !== resolvedOut) {
        continue;
      }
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

  const args =
    rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? { ...rawArgs }
      : {};

  // Ensure default scale="css" for browser_take_screenshot if caller omitted it.
  if (name === "browser_take_screenshot" && args.scale === undefined) {
    args.scale = "css";
  }

  // Restrict any explicit filename to a basename inside OUTPUT_DIR (which is cwd).
  if (typeof args.filename === "string" && args.filename.trim()) {
    args.filename = path.basename(args.filename.trim());
  }

  let result = await handler(
    {
      method: "tools/call",
      params: { name, arguments: args },
    },
    {},
  );

  if (name === "browser_take_screenshot") {
    result = await maybeAttachSavedScreenshot(result);
  }
  result = await inlineLocalArtifactLinks(result);

  if (name === "browser_close") {
    await resetConnection();
  }

  return result;
}

async function callPlaywrightTool(name, args) {
  return enqueue(async () => {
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
  });
}

async function listPlaywrightTools() {
  const server = await getServer();
  const handler = server._requestHandlers?.get("tools/list");
  if (typeof handler !== "function") {
    throw new Error("Playwright MCP server is missing tools/list handler");
  }
  return handler({ method: "tools/list", params: {} }, {});
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

const httpServer = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/healthz") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && url.pathname === "/tools") {
      const result = await listPlaywrightTools();
      sendJson(res, 200, result);
      return;
    }

    if (req.method === "POST" && url.pathname === "/call") {
      const body = await readJsonBody(req);
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      if (!name) {
        sendJson(res, 400, {
          isError: true,
          content: [{ type: "text", text: "Missing tool name" }],
        });
        return;
      }
      const result = await callPlaywrightTool(name, body.arguments ?? {});
      sendJson(res, 200, result);
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    sendJson(res, 500, {
      isError: true,
      content: [{ type: "text", text: `Playwright MCP bridge error: ${message}` }],
    });
  }
});

httpServer.listen(PORT, HOST, () => {
  console.error(`browsish-mcp-bridge listening on http://${HOST}:${PORT} -> ${CDP_ENDPOINT}`);
});

async function shutdown() {
  httpServer.close();
  await resetConnection();
  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
