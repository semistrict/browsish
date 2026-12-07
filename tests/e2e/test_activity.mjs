#!/usr/bin/env node
// End-to-end test of what `GET /api/activity` reports, which the Cloudflare host's idle policy
// (deploy/cloudflare/src/idle_policy.ts) puts browsers to sleep by:
//   - a connected viewer counts as a client, and its own frames (hello, size) are activity but
//     not input, so a viewer left open in a background tab does not keep the browser in use;
//   - the environment a viewer reports as it connects is not input either;
//   - a request that changes the browser (opening a tab) and a CDP command are input.
// Usage: node tests/e2e/test_activity.mjs --bin target/release/browsish-chrome/browsish

import assert from "node:assert/strict";
import { parseArgs } from "node:util";

import { api, evaluateInTab, sleep, startBrowsish, waitFor } from "./harness.mjs";

const { values: opts } = parseArgs({
  options: {
    bin: { type: "string" },
    port: { type: "string", default: "4875" },
    "cdp-port": { type: "string", default: "9345" },
  },
});
assert.ok(opts.bin, "pass --bin");

// BVS client message types (docs/PROTOCOL.md).
const CLIENT_HELLO = 0x80;
const VIEWPORT_RESIZE = 0x81;

/** A BVS envelope: magic, version, type, flags, reserved, payload length, payload. */
function envelope(type, payload) {
  const out = new Uint8Array(10 + payload.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, 0x4256, true);
  out[2] = 1;
  out[3] = type;
  dv.setUint32(6, payload.byteLength, true);
  out.set(payload, 10);
  return out;
}

function viewport(w, h, dpr, extra = new Uint8Array(0)) {
  const payload = new Uint8Array(12 + extra.byteLength);
  const dv = new DataView(payload.buffer);
  dv.setFloat32(0, w, true);
  dv.setFloat32(4, h, true);
  dv.setFloat32(8, dpr, true);
  payload.set(extra, 12);
  return payload;
}

function clientHello(w, h, dpr, name) {
  const nameBytes = new TextEncoder().encode(name);
  const tail = new Uint8Array(2 + nameBytes.byteLength);
  new DataView(tail.buffer).setUint16(0, nameBytes.byteLength, true);
  tail.set(nameBytes, 2);
  return envelope(CLIENT_HELLO, viewport(w, h, dpr, tail));
}

const { base, stop } = await startBrowsish({
  bin: opts.bin,
  port: Number(opts.port),
  cdpPort: Number(opts["cdp-port"]),
});
try {
  const activity = () => api(base, "/api/activity");
  const start = await activity();
  assert.equal(start.active_clients, 0);
  assert.equal(typeof start.last_input_ms, "number", "reports the input clock");

  // A viewer connects and sends what an idle viewer sends on its own.
  await sleep(1100);
  const viewer = new WebSocket(`${base.replace(/^http/, "ws")}/ws`);
  viewer.binaryType = "arraybuffer";
  await new Promise((resolve, reject) => {
    viewer.onopen = resolve;
    viewer.onerror = () => reject(new Error("cannot open the viewer connection"));
  });
  viewer.send(clientHello(1280, 800, 2, "e2e-activity"));
  viewer.send(envelope(VIEWPORT_RESIZE, viewport(1200, 780, 2)));
  await waitFor("the viewer counted as a client", async () => (await activity()).active_clients === 1);
  await api(base, "/api/environment", {
    method: "POST",
    body: { color_scheme: "dark", timezone: "UTC", initial: true },
  });
  await sleep(500);
  const idleViewer = await activity();
  assert.ok(idleViewer.last_activity_ms > start.last_activity_ms, "connecting is activity");
  assert.equal(idleViewer.last_input_ms, start.last_input_ms, "an idle viewer is not input");

  // Someone opens a tab: input.
  await sleep(1100);
  const tab = await api(base, "/api/tabs", { method: "POST", body: { url: "about:blank" } });
  const afterTab = await activity();
  assert.ok(afterTab.last_input_ms > idleViewer.last_input_ms, "opening a tab is input");

  // An agent drives it over CDP: input.
  await sleep(1100);
  const tabId = tab.tab_id;
  assert.equal(await evaluateInTab(base, tabId, "1 + 1"), 2);
  const afterCdp = await activity();
  assert.ok(afterCdp.last_input_ms > afterTab.last_input_ms, "a CDP command is input");

  viewer.close();
  await waitFor("the viewer gone", async () => (await activity()).active_clients === 0);
  console.log("test_activity: all assertions passed");
} finally {
  await stop();
}
