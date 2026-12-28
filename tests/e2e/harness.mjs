// Helpers shared by the Node end-to-end tests: polling, a local fixture site, and
// launching a Browsish binary.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inflateSync } from "node:zlib";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const describe = (answer) => (answer instanceof Error ? answer.message : JSON.stringify(answer));

/** A poll that was still out at the deadline: what matters is for how long, and the answer before it. */
class Unanswered extends Error {
  constructor(waitedMs, before) {
    super(`the last poll was unanswered after ${waitedMs} ms; before it: ${describe(before)}`);
  }
}

/**
 * Polls `fn` until it returns something truthy, and returns that. A call that never settles
 * (a frozen page's evaluate) counts against the deadline too.
 */
export async function waitFor(what, fn, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last = "no answer";
  for (;;) {
    let timer;
    const asked = Date.now();
    try {
      const v = await Promise.race([
        fn(),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Unanswered(Date.now() - asked, last)),
            Math.max(0, deadline - Date.now()),
          );
        }),
      ]);
      if (v) return v;
      last = v;
    } catch (err) {
      last = err;
    } finally {
      clearTimeout(timer);
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${what}: ${describe(last)}`);
    }
    await sleep(150);
  }
}

/** Polls `fn` until it returns `expected`; a timeout says what it returned instead. */
export async function waitForValue(what, fn, expected, timeoutMs) {
  let actual;
  await waitFor(what, async () => (actual = await fn()) === expected, timeoutMs).catch((err) => {
    throw new Error(`${err.message}; expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  });
}

/** A page for extensions to act on: a title, a heading and a link. */
export function startFixtureServer() {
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

/**
 * Spawns `bin` in a process group of its own; `stop()` ends the whole group (Chrome's helper
 * processes too) and is idempotent: a second call waits for the same exit. `env` adds to this
 * process's environment.
 */
export function spawnGroup(bin, args, { onStopped, env } = {}) {
  const proc = spawn(bin, args, {
    env: { ...process.env, ...env },
    stdio: ["ignore", "inherit", "inherit"],
    detached: process.platform !== "win32",
  });
  const exited = new Promise((r) => proc.once("exit", r));
  const killGroup = (sig) => {
    if (process.platform !== "win32" && proc.pid) {
      try {
        process.kill(-proc.pid, sig);
        return;
      } catch {
        // Group may already be gone; fall through to direct kill.
      }
    }
    try {
      proc.kill(sig);
    } catch {}
  };
  let stopping;
  const stop = () =>
    (stopping ??= (async () => {
      if (proc.exitCode === null && proc.signalCode === null) {
        killGroup("SIGTERM");
        const timer = setTimeout(() => killGroup("SIGKILL"), 5_000);
        try {
          await exited;
        } finally {
          clearTimeout(timer);
        }
      }
      killGroup("SIGKILL");
      await onStopped?.();
    })());
  return { proc, stop };
}

/**
 * Starts `bin` in Browsish mode with Chrome's DevTools port, on `profile` (kept on stop)
 * or a fresh profile (removed on stop). `clientDir` serves that web client build instead of the
 * one built into `bin`; `args` are more flags. With `server`, a standalone browsish-server binary
 * drives `bin` as a separate Chromium process, so a server change runs without relinking Chrome.
 */
export async function startBrowsish({
  bin,
  server,
  port,
  cdpPort,
  startUrl = "about:blank",
  profile,
  clientDir,
  args = [],
}) {
  const ownProfile = !profile;
  profile ??= await fs.mkdtemp(path.join(os.tmpdir(), "browsish-e2e-profile-"));
  const { stop } = spawnGroup(
    server ?? bin,
    [
      "--listen", `127.0.0.1:${port}`,
      "--user-data-dir", profile,
      "--start-url", startUrl,
      ...(server
        ? ["--chromium-bin", bin]
        : [
            `--remote-debugging-port=${cdpPort}`,
            "--remote-debugging-address=127.0.0.1",
            "--no-sandbox",
          ]),
      ...(clientDir ? ["--client-dir", clientDir] : []),
      ...args,
    ],
    {
      env: server ? { BROWSISH_NO_SANDBOX: "1" } : {},
      // Chrome's helper processes may still be flushing the profile briefly.
      onStopped: () =>
        ownProfile && fs.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
    },
  );
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitFor("browsish /healthz", async () => (await fetch(`${base}/healthz`)).ok, 40_000);
  } catch (err) {
    await stop();
    throw err;
  }
  return { base, cdp: `http://127.0.0.1:${cdpPort}`, stop };
}

/**
 * Starts a headless Chrome (`bin`) with its DevTools port: WebGL runs on SwiftShader, so it
 * renders the client without a GPU. `launcher` is a command to start it with (such as
 * `ip netns exec NAME`), `args` are more flags. Returns the DevTools HTTP endpoint.
 */
export async function startHeadlessChrome({ bin, cdpPort, launcher = [], args = [] }) {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "browsish-e2e-chrome-"));
  const [command, ...prefix] = [...launcher, bin];
  const { stop } = spawnGroup(
    command,
    [
      ...prefix,
      "--headless=new",
      `--remote-debugging-port=${cdpPort}`,
      "--remote-debugging-address=127.0.0.1",
      `--user-data-dir=${profile}`,
      "--no-sandbox",
      "--no-first-run",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--window-size=1280,800",
      ...args,
      "about:blank",
    ],
    { onStopped: () => fs.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) },
  );
  const cdp = `http://127.0.0.1:${cdpPort}`;
  try {
    await waitFor("chrome DevTools", async () => (await fetch(`${cdp}/json/version`)).ok, 30_000);
  } catch (err) {
    await stop();
    throw err;
  }
  return { cdp, stop };
}

/** A DevTools protocol connection to `wsUrl`. */
export async function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error(`cannot open ${wsUrl}`));
  });
  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    for (const listener of listeners.get(msg.method) ?? []) listener(msg.params, msg.sessionId);
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    if (msg.error) waiter.reject(new Error(`${waiter.method}: ${msg.error.message}`));
    else waiter.resolve(msg.result);
  };
  ws.onclose = () => {
    for (const waiter of pending.values()) waiter.reject(new Error(`${wsUrl} closed`));
    pending.clear();
  };
  const send = (method, params = {}, sessionId = undefined) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject, method });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  /** Evaluates `expression` (awaiting a promise) and returns its value. */
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      throw new Error(`evaluate failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    }
    return r.result.value;
  };
  return {
    send,
    evaluate,
    /** Calls `listener` with the parameters of each `event`. */
    on: (event, listener) => listeners.set(event, [...(listeners.get(event) ?? []), listener]),
    close: () => ws.close(),
    get closed() {
      return ws.readyState === WebSocket.CLOSED;
    },
  };
}

/** Opens `url` in a new tab of the Chrome at `cdp` and connects to it. */
export async function openTab(cdp, url) {
  const res = await fetch(`${cdp}/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
  if (!res.ok) throw new Error(`opening ${url}: ${res.status}`);
  const target = await res.json();
  return cdpConnect(target.webSocketDebuggerUrl);
}

/** Calls the Browsish HTTP API and returns its JSON reply, failing on HTTP errors. */
export async function api(base, route, { method = "GET", body } = {}) {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status}: ${JSON.stringify(data)}`);
  return data;
}

/** Evaluates `expression` in target `tabId` over Browsish's per-tab CDP endpoint. */
export async function evaluateInTab(base, tabId, expression) {
  const tab = await cdpConnect(`${base.replace(/^http/, "ws")}/api/tabs/${tabId}/cdp`);
  try {
    return await tab.evaluate(expression);
  } finally {
    tab.close();
  }
}

// The BVS envelope's length, and its message types (docs/PROTOCOL.md).
const ENVELOPE_BYTES = 10;
const HELLO_ACK = 0x01;
const TAB_LIST = 0x09;
const DEFINE_DISPLAY_LIST = 0x04;
const SCENE_FRAME = 0x06;

/**
 * Waits until a surface (a popup, a side panel) has streamed a rendered frame to a viewer: `tab`,
 * or the next one to open with an id above `after`. Returns its tab id.
 */
export async function surfaceStreams(base, choice) {
  const wanted = [HELLO_ACK, TAB_LIST, DEFINE_DISPLAY_LIST, SCENE_FRAME];
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/ws/surface?${new URLSearchParams(choice)}`);
  const surface = JSON.stringify(choice);
  ws.binaryType = "arraybuffer";
  const seen = new Set();
  let shown = 0;
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`surface ${surface} sent types ${[...seen]}, wanted ${wanted}`)),
        15_000,
      );
      ws.onmessage = (ev) => {
        const bytes = new Uint8Array(ev.data);
        assert.equal(bytes[0] | (bytes[1] << 8), 0x4256, "BVS envelope magic");
        seen.add(bytes[3]);
        if (bytes[3] === TAB_LIST) shown = new DataView(ev.data).getUint32(ENVELOPE_BYTES, true);
        if (wanted.every((t) => seen.has(t))) {
          clearTimeout(timer);
          resolve();
        }
      };
      ws.onclose = (ev) => {
        clearTimeout(timer);
        reject(new Error(`surface ${surface} closed (${ev.code} ${ev.reason})`));
      };
    });
    return shown;
  } finally {
    ws.onclose = null;
    ws.close();
  }
}

export function mcpText(result) {
  return (result.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
}

const mcpDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../deploy/cloudflare/container/mcp");

/** Imports one of the MCP server's dependencies (`npm install` there first). */
function importFromMcp(spec) {
  const { resolve } = createRequire(path.join(mcpDir, "package.json"));
  return import(pathToFileURL(resolve(spec)).href);
}

/**
 * Connects an MCP client to the local stdio server (deploy/cloudflare/container/mcp) driving
 * `browser`, as an agent would be. `call` returns a tool's text and `callError` its error.
 */
export async function startMcpClient(browser, outputDir) {
  const { Client } = await importFromMcp("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await importFromMcp("@modelcontextprotocol/sdk/client/stdio.js");

  const client = new Client({ name: "browsish-e2e", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(mcpDir, "stdio.mjs")],
      env: {
        ...process.env,
        BROWSISH_HTTP_ENDPOINT: browser.base,
        BROWSISH_CDP_ENDPOINT: browser.cdp,
        ...(outputDir && { BROWSISH_MCP_OUTPUT_DIR: outputDir }),
      },
      stderr: "inherit",
    }),
  );
  const run = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    return { text: mcpText(result), isError: Boolean(result.isError) };
  };
  return {
    client,
    async call(name, args = {}) {
      const { text, isError } = await run(name, args);
      if (isError) throw new Error(`${name} failed: ${text}`);
      return text;
    },
    async callError(name, args = {}) {
      const { text, isError } = await run(name, args);
      if (!isError) throw new Error(`${name} should fail, got: ${text}`);
      return text;
    },
    close: () => client.close(),
  };
}

/**
 * Launches a second Browsish as the user's own browser, to see and type in the web client as a
 * person would. `open` opens a client URL and returns its Playwright page once connected.
 */
export async function startViewerBrowser(launch) {
  const { default: playwright } = await importFromMcp("playwright-core");
  const outer = await startBrowsish(launch);
  let browser;
  const opened = new Set();
  return {
    async open(url) {
      const { origin } = new URL(url);
      await api(outer.base, "/api/tabs", { method: "POST", body: { url } });
      browser ??= await playwright.chromium.connectOverCDP(outer.cdp);
      const viewer = await waitFor("viewer page", () =>
        browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith(origin) && !opened.has(p)),
      );
      opened.add(viewer);
      await waitFor("connected viewer", async () => (await viewerState(viewer)).connected, 30_000);
      return viewer;
    },
    async stop() {
      await browser?.close().catch(() => {});
      await outer.stop();
    },
  };
}

/** Decodes an 8-bit RGB(A), non-interlaced PNG into `{ width, height, channels, pixels }`. */
export function decodePng(buf) {
  let pos = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.equal(data[8], 8, "8-bit PNG");
      channels = { 2: 3, 6: 4 }[data[9]];
      assert.ok(channels, `PNG color type ${data[9]}`);
    } else if (type === "IDAT") {
      idat.push(data);
    }
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? pixels[y * stride + x - channels] : 0;
      const b = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const c = x >= channels && y > 0 ? pixels[(y - 1) * stride + x - channels] : 0;
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      const predictor = [0, a, b, (a + b) >> 1, paeth][filter];
      pixels[y * stride + x] = (line[x] + predictor) & 0xff;
    }
  }
  return { width, height, channels, pixels };
}

/** The web client's own account of itself, in a page from `startViewerBrowser`. */
export async function viewerState(viewer) {
  return viewer.evaluate(() => window.__browsish.getState());
}
