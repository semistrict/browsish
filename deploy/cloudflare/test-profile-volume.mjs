#!/usr/bin/env node
// End-to-end check of a deployed instance's profile persistence across a sleep and a wake onto a
// new container: a persistent cookie and a localStorage value must come back.
//
//   node test-profile-volume.mjs RW_URL [--expect MARKER] [--keep]
//
// RW_URL is the instance's read/write link (mint.mjs), freshly minted: a link opens on a new device
// only for 10 minutes, so for a later --expect run mint a new one (mint.mjs <instance-id> --write).
// The run makes itself a device of the link and keeps its cookies, so it outlasts the window.
// Without --expect it sets a new marker, sleeps the instance, wakes it and checks the marker;
// with --expect MARKER it only wakes the instance and checks MARKER (set by an earlier run, e.g.
// before a migration). It prints the marker it set. --keep leaves the instance running at the end
// instead of asleep.

const args = process.argv.slice(2);
const base = args.find((a) => a.startsWith("https://"));
const expectIdx = args.indexOf("--expect");
const expected = expectIdx >= 0 ? args[expectIdx + 1] : null;
const keep = args.includes("--keep");
if (!base || !base.endsWith("/")) {
  console.error("usage: node test-profile-volume.mjs RW_URL/ [--expect MARKER] [--keep]");
  process.exit(2);
}

const MARKER_HOST = "https://httpbin.org";

// The link's credentials (src/device_grants.ts): its access token and device grant cookies.
const cookies = new Map();

async function request(path, init) {
  const headers = new Headers(init?.headers);
  if (cookies.size) headers.set("cookie", [...cookies].map(([n, v]) => `${n}=${v}`).join("; "));
  const res = await fetch(base + path, { ...init, headers });
  for (const c of res.headers.getSetCookie()) {
    const [, name, value] = /^(browsish_(?:access|grant))=([^;]*)/.exec(c) ?? [];
    if (name) cookies.set(name, value);
  }
  return res;
}

/** Trades the device grant for a fresh access token (the first call makes this run a device). */
async function refreshAccess() {
  const res = await request("token", { method: "POST" });
  if (!res.ok) throw new Error(`refresh: HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

async function json(path, init) {
  let res = await request(path, init);
  if (res.status === 403 && cookies.has("browsish_grant")) {
    await res.body?.cancel();
    await refreshAccess();
    res = await request(path, init);
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${path}: HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function status() {
  return json("_browsish/status");
}

/** Any proxied request starts a sleeping instance; tabs answer once Chrome is up. */
async function wake() {
  const t0 = Date.now();
  await json("api/tabs");
  const s = await status();
  if (!s.running) throw new Error("instance not running after wake");
  return { ms: Date.now() - t0, storage: s.profileStorage };
}

async function sleepInstance() {
  const t0 = Date.now();
  const r = await json("_browsish/sleep", { method: "POST" });
  if (!r.ok) throw new Error(`sleep: ${JSON.stringify(r)}`);
  const s = await status();
  if (s.running) throw new Error("instance still running after sleep");
  return Date.now() - t0;
}

/** Opens url in a new tab, waits for it to load, and evaluates expression there over CDP. */
async function evalInNewTab(url, expression) {
  const { tab_id } = await json("api/tabs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url }),
  });
  for (let i = 0; i < 60; i++) {
    const { tabs } = await json("api/tabs");
    const tab = tabs.find((t) => t.tab_id === tab_id);
    if (tab && !tab.is_loading && tab.url.startsWith(MARKER_HOST)) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const targets = await json("api/cdp/json");
  const target = targets.find((t) => t.url.startsWith(MARKER_HOST) && t.url.includes(new URL(url).pathname));
  if (!target) throw new Error(`no CDP target for ${url}`);
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    ws.onopen = () =>
      ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id !== 1) return;
      ws.close();
      if (m.error || m.result?.exceptionDetails) reject(new Error(JSON.stringify(m.error ?? m.result.exceptionDetails)));
      else resolve(m.result.result.value);
    };
    ws.onerror = (e) => reject(new Error(`CDP: ${e.message ?? e}`));
  });
}

async function setMarker(marker) {
  const cookie = encodeURIComponent(`cladefs=${marker}; Max-Age=86400; Path=/`);
  return evalInNewTab(
    `${MARKER_HOST}/response-headers?Set-Cookie=${cookie}`,
    `localStorage.setItem("cladefs", ${JSON.stringify(marker)}); [document.cookie, localStorage.getItem("cladefs")].join(" | ")`,
  );
}

async function readMarker() {
  return evalInNewTab(`${MARKER_HOST}/cookies`, `[document.cookie, localStorage.getItem("cladefs")].join(" | ")`);
}

const want = (m) => `cladefs=${m} | ${m}`;

await refreshAccess();
let w = await wake();
console.log(`woke in ${w.ms} ms (${w.storage})`);
let marker = expected;
if (!marker) {
  marker = `m${Date.now()}`;
  const set = await setMarker(marker);
  if (set !== want(marker)) throw new Error(`set marker read back as ${set}`);
  console.log(`set marker ${marker}`);
  console.log(`slept in ${await sleepInstance()} ms`);
  w = await wake();
  console.log(`woke in ${w.ms} ms (${w.storage})`);
}
const got = await readMarker();
if (got !== want(marker)) {
  console.error(`FAIL: read ${JSON.stringify(got)}, want ${JSON.stringify(want(marker))}`);
  process.exit(1);
}
console.log(`PASS: cookie and localStorage ${marker} survived (${w.storage})`);
if (!keep) console.log(`slept in ${await sleepInstance()} ms`);
