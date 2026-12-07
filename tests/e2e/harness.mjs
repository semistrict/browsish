// Helpers shared by the Node end-to-end tests: polling, a local fixture site, and
// launching a Browsish binary.

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Polls `fn` until it returns something truthy, and returns that. */
export async function waitFor(what, fn, timeoutMs = 10_000) {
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
 * Starts `bin` in Browsish mode with Chrome's DevTools port, on `profile` (kept on stop)
 * or a fresh profile (removed on stop).
 */
export async function startBrowsish({ bin, port, cdpPort, startUrl = "about:blank", profile }) {
  const ownProfile = !profile;
  profile ??= await fs.mkdtemp(path.join(os.tmpdir(), "browsish-e2e-profile-"));
  const proc = spawn(
    bin,
    [
      "--listen", `127.0.0.1:${port}`,
      "--user-data-dir", profile,
      "--start-url", startUrl,
      `--remote-debugging-port=${cdpPort}`,
      "--remote-debugging-address=127.0.0.1",
      "--no-sandbox",
    ],
    { stdio: ["ignore", "inherit", "inherit"], detached: process.platform !== "win32" },
  );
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
  // Idempotent: a second call waits for the same exit.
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
      if (ownProfile) {
        // Chrome's helper processes may still be flushing the profile briefly.
        await fs.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
    })());
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitFor("browsish /healthz", async () => (await fetch(`${base}/healthz`)).ok, 40_000);
  } catch (err) {
    await stop();
    throw err;
  }
  return { base, cdp: `http://127.0.0.1:${cdpPort}`, stop };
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
  const url = `${base.replace(/^http/, "ws")}/api/tabs/${tabId}/cdp`;
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error(`cannot open ${url}`));
  });
  try {
    const reply = await new Promise((resolve, reject) => {
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id === 1) resolve(msg);
      };
      ws.onclose = () => reject(new Error(`${url} closed`));
      ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
    });
    if (reply.error || reply.result?.exceptionDetails) {
      throw new Error(`evaluate failed: ${JSON.stringify(reply.error ?? reply.result.exceptionDetails)}`);
    }
    return reply.result.result.value;
  } finally {
    ws.close();
  }
}
