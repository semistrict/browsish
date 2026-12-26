// Helpers shared by the Node end-to-end tests: polling, a local fixture site, and
// launching a Browsish binary.

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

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
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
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
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject, method });
      ws.send(JSON.stringify({ id, method, params }));
    });
  /** Evaluates `expression` (awaiting a promise) and returns its value. */
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      throw new Error(`evaluate failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    }
    return r.result.value;
  };
  return { send, evaluate, close: () => ws.close() };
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
