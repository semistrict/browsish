// End-to-end test of stopping Browsish: once the browser process has exited on SIGTERM, what a page
// stored is on disk, whatever the page does to hold the exit up.
//
// Cookies are written by the network service, a process of its own, up to half a minute after they
// are set. Nobody waits for that process once the browser process is gone, so the browser must
// have. To tell the two apart, the network service is held still (SIGSTOP) for a moment as the
// browser is told to stop, and whatever is left is killed as soon as the browser has exited.
// Linux only (it finds the network service with pgrep).
//
// Usage: node tests/e2e/test_profile_saved.mjs --bin target/release/browsish-chrome/browsish

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { openTab, sleep, waitFor } from "./harness.mjs";

const { values: opts } = parseArgs({
  options: {
    bin: { type: "string" },
    port: { type: "string", default: "4951" },
    "cdp-port": { type: "string", default: "9421" },
    /** Only the pages whose name has this in it. */
    only: { type: "string", default: "" },
  },
});
assert.ok(opts.bin, "pass --bin");
/** How long `browsish-ctl quiesce` (deploy/cloudflare/container) waits before it kills the browser. */
const GRACE_MS = 8000;
/** How long the network service is held still. */
const HELD_MS = 500;

/** What the page does besides storing something: a script, run as if the user had clicked. */
const PAGES = {
  "a plain page": "",
  "a page that asks before it is left": "onbeforeunload = (e) => { e.preventDefault(); e.returnValue = 'x'; }",
  "a page that is busy when it is left": "onbeforeunload = () => { for (;;); }",
  "a page that is busy": "setTimeout(() => { for (;;); }, 100)",
  "a page showing an alert": "setTimeout(() => alert('hello'), 100)",
};

const site = http.createServer((_, res) =>
  res.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html><title>A site</title><h1>A site</h1>"),
);
await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
const siteUrl = `http://127.0.0.1:${site.address().port}/`;

/** The network service of the browser that leads process group `group`. */
function networkServiceOf(group) {
  const pids = execFileSync("pgrep", ["-g", String(group), "-f", "utility-sub-type=network.mojom"], { encoding: "utf8" });
  return Number(pids.trim().split("\n")[0]);
}

/** Runs `visit` with a page of the site in a Browsish on `profile`, then stops it. */
async function session(profile, visit) {
  const proc = spawn(
    opts.bin,
    [
      "--listen", `127.0.0.1:${opts.port}`,
      "--user-data-dir", profile,
      `--remote-debugging-port=${opts["cdp-port"]}`,
      "--remote-debugging-address=127.0.0.1",
      "--no-sandbox",
    ],
    { stdio: "ignore", detached: true },
  );
  const exited = new Promise((resolve) => proc.once("exit", (code, signal) => resolve({ code, signal })));
  try {
    await waitFor("browsish", async () => (await fetch(`http://127.0.0.1:${opts.port}/healthz`)).ok, 40_000);
    const page = await openTab(`http://127.0.0.1:${opts["cdp-port"]}`, siteUrl);
    await waitFor("the site", () => page.evaluate("document.title === 'A site'"));
    const seen = await visit(page);
    page.close();
    const at = Date.now();
    const network = networkServiceOf(proc.pid);
    process.kill(network, "SIGSTOP");
    proc.kill("SIGTERM");
    setTimeout(() => {
      try {
        process.kill(network, "SIGCONT");
      } catch {} // Killed with the rest: the browser did not wait for it.
    }, HELD_MS);
    const end = await Promise.race([exited, sleep(GRACE_MS)]);
    return { seen, exited: Boolean(end), ms: Date.now() - at };
  } finally {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {}
    await exited;
  }
}

async function check(name, script) {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "browsish-saved-"));
  try {
    const first = await session(profile, async (page) => {
      await page.evaluate("document.cookie = 'signed_in=yes; max-age=86400'; localStorage.kept = 'yes'");
      await page.send("Runtime.evaluate", { expression: script, userGesture: true });
      await sleep(1000);
    });
    const { seen } = await session(profile, (page) =>
      page.evaluate("[document.cookie.includes('signed_in=yes'), localStorage.kept === 'yes']"),
    );
    const [cookie, storage] = seen;
    const ok = first.exited && cookie && storage;
    const how = first.exited ? `exited after ${first.ms} ms` : `still there after ${GRACE_MS} ms, killed`;
    console.log(`[${ok ? "PASS" : "FAIL"}] ${name}: ${how}; cookie ${cookie ? "kept" : "LOST"}, storage ${storage ? "kept" : "LOST"}`);
    return ok;
  } finally {
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

const cases = Object.entries(PAGES).filter(([name]) => name.includes(opts.only));
assert.ok(cases.length, `no page named ${opts.only}`);
let failed = 0;
for (const [name, script] of cases) if (!(await check(name, script))) failed += 1;
site.close();
assert.equal(failed, 0, `${failed} of ${cases.length} pages kept Browsish from stopping cleanly`);
console.log("PASS profile saved e2e");
process.exit(0);
