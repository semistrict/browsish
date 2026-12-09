#!/usr/bin/env node
// End-to-end test of Chrome-native per-tab site locks (BrowsishSiteLock NavigationThrottle,
// CanCreateWindow, OpenURLFromTab, server history checks, and owner navigation override).
//
// Usage: node tests/e2e/test_site_lock.mjs --bin target/release/browsish-chrome/chrome

import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { parseArgs } from "node:util";

import { api, evaluateInTab, sleep, startBrowsish, waitFor } from "./harness.mjs";

const { values: opts } = parseArgs({
  options: {
    bin: { type: "string" },
    port: { type: "string", default: "4878" },
    "cdp-port": { type: "string", default: "9348" },
  },
});
assert.ok(opts.bin, "pass --bin");

const MSG_PAGE_WITHHELD = 0x17;
const CLIENT_HELLO = 0x80;
const CLIENT_NAVIGATE = 0x82;
const CLIENT_NAV_ACTION = 0x86;

function bvsEnvelope(type, payload) {
  const out = new Uint8Array(10 + payload.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, 0x4256, true);
  out[2] = 1;
  out[3] = type;
  dv.setUint32(6, payload.byteLength, true);
  out.set(payload, 10);
  return out;
}

function encodeClientHello(w, h, dpr, name) {
  const nameBytes = new TextEncoder().encode(name);
  const payload = new Uint8Array(14 + nameBytes.byteLength);
  const dv = new DataView(payload.buffer);
  dv.setFloat32(0, w, true);
  dv.setFloat32(4, h, true);
  dv.setFloat32(8, dpr, true);
  dv.setUint16(12, nameBytes.byteLength, true);
  payload.set(nameBytes, 14);
  return bvsEnvelope(CLIENT_HELLO, payload);
}

function encodeNavigate(url) {
  const urlBytes = new TextEncoder().encode(url);
  const payload = new Uint8Array(2 + urlBytes.byteLength);
  new DataView(payload.buffer).setUint16(0, urlBytes.byteLength, true);
  payload.set(urlBytes, 2);
  return bvsEnvelope(CLIENT_NAVIGATE, payload);
}

function encodeNavAction(action) {
  return bvsEnvelope(CLIENT_NAV_ACTION, new Uint8Array([action]));
}

/** Minimal RFC 6455 binary WebSocket client supporting custom request headers (zero npm deps). */
async function openWs(baseUrl, path, headers = {}) {
  const u = new URL(path, baseUrl);
  const key = crypto.randomBytes(16).toString("base64");
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": key,
        ...headers,
      },
    });
    req.on("error", reject);
    req.on("upgrade", (res, socket, head) => {
      const frames = [];
      let buf = Buffer.from(head);
      const drain = () => {
        while (buf.length >= 2) {
          const b0 = buf[0];
          const b1 = buf[1];
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let len = b1 & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            off = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (buf.length < off + maskLen + len) return;
          const payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
          if (masked) {
            const mask = buf.subarray(off, off + 4);
            for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
          }
          buf = buf.subarray(off + maskLen + len);
          if (opcode === 2) {
            frames.push(payload);
          } else if (opcode === 9) {
            // Ping -> Pong
            sendFrame(0x0a, payload);
          }
        }
      };
      const sendFrame = (opcode, data) => {
        const payload = Buffer.from(data);
        const mask = crypto.randomBytes(4);
        let header;
        if (payload.length < 126) {
          header = Buffer.alloc(6);
          header[0] = 0x80 | opcode;
          header[1] = 0x80 | payload.length;
          mask.copy(header, 2);
        } else {
          header = Buffer.alloc(8);
          header[0] = 0x80 | opcode;
          header[1] = 0x80 | 126;
          header.writeUInt16BE(payload.length, 2);
          mask.copy(header, 4);
        }
        const masked = Buffer.allocUnsafe(payload.length);
        for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
        socket.write(Buffer.concat([header, masked]));
      };
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        drain();
      });
      drain();
      resolve({
        frames,
        sendBinary: (bytes) => sendFrame(0x02, bytes),
        close: () => {
          try {
            sendFrame(0x08, Buffer.alloc(0));
            socket.end();
          } catch {}
        },
        withheldStates: () =>
          frames
            .filter((f) => f.length >= 11 && f[0] === 0x56 && f[1] === 0x42 && f[3] === MSG_PAGE_WITHHELD)
            .map((f) => f[10] !== 0),
      });
    });
    req.on("response", (res) => {
      reject(new Error(`WS upgrade rejected with HTTP ${res.statusCode}`));
    });
    req.end();
  });
}

// Local test server reachable at BOTH http://127.0.0.1:<p> (locked host) and http://localhost:<p> (off-site host).
let otherHits = 0;
const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://${req.headers.host}`);
  const host = (req.headers.host || "").split(":")[0];
  if (host === "localhost" && u.pathname.startsWith("/evil")) {
    otherHits++;
  }
  const port = server.address().port;
  const evilUrl = `http://localhost:${port}/evil`;
  if (u.pathname === "/bounce") {
    res.writeHead(302, { Location: evilUrl });
    res.end();
    return;
  }
  if (u.pathname === "/home") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Home</title></head><body>
      <h1>Home</h1>
      <a id="same-site" href="http://127.0.0.1:${port}/page2">Same Site</a>
      <a id="off-site" href="${evilUrl}">Off Site</a>
      <a id="bounce" href="http://127.0.0.1:${port}/bounce">Bounce</a>
      <a id="blank-noopener" href="${evilUrl}" target="_blank" rel="noopener">Blank Noopener</a>
      <form id="off-form" method="GET" action="${evilUrl}"><button id="off-submit" type="submit">Go</button></form>
    </body></html>`);
    return;
  }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><html><head><title>${u.pathname}</title></head><body><h1>${host}${u.pathname}</h1></body></html>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const testPort = server.address().port;
const LOCKED_BASE = `http://127.0.0.1:${testPort}`;
const OTHER_BASE = `http://localhost:${testPort}`;

const { base, stop } = await startBrowsish({
  bin: opts.bin,
  port: Number(opts.port),
  cdpPort: Number(opts["cdp-port"]),
  startUrl: `${OTHER_BASE}/prior`,
});

try {
  const created = await api(base, "/api/tabs", {
    method: "POST",
    body: { url: `${OTHER_BASE}/prior` },
  });
  const initialTabs = await api(base, "/api/tabs");
  const bootId = initialTabs.boot_id;
  const tabId = created.tab_id;
  assert.ok(bootId && tabId > 0, "expected active tab and boot_id");

  // Wait for /prior (localhost) to commit, then navigate to /home (127.0.0.1) so Back history holds an off-site entry.
  await waitFor("prior page loaded", async () => {
    const t = await api(base, "/api/tabs");
    return t.tabs.find((x) => x.tab_id === tabId)?.url === `${OTHER_BASE}/prior`;
  });
  await evaluateInTab(base, tabId, `window.location.href = ${JSON.stringify(`${LOCKED_BASE}/home`)}`);
  await waitFor("home page loaded", async () => {
    const t = await api(base, "/api/tabs");
    const entry = t.tabs.find((x) => x.tab_id === tabId);
    return entry?.url === `${LOCKED_BASE}/home` && entry?.site === "127.0.0.1";
  });

  // Connect a site-locked rw tab-link viewer (this synchronously arms Chrome's BrowsishSiteLock).
  const guest = await openWs(base, "/ws", {
    "x-browsish-tab": `${bootId}.${tabId}`,
    "x-browsish-site": "127.0.0.1",
  });
  guest.sendBinary(encodeClientHello(1280, 800, 1, "e2e-locked-guest"));
  await waitFor("guest attached", async () => (await api(base, "/api/activity")).active_clients === 1);
  await sleep(300);

  const curUrl = async () => {
    const t = await api(base, "/api/tabs");
    return t.tabs.find((x) => x.tab_id === tabId)?.url;
  };
  const tabCount = async () => (await api(base, "/api/tabs")).tabs.filter((t) => t.kind === "tab").length;

  // 1. Outbound <a href> click -> blocked by NavigationThrottle before request leaves Chrome.
  await evaluateInTab(base, tabId, `document.getElementById("off-site").click()`);
  await sleep(500);
  assert.equal(await curUrl(), `${LOCKED_BASE}/home`, "outbound link click must be blocked");
  assert.equal(otherHits, 0, "off-site server must receive zero requests from blocked click");

  // 2. Same-site HTTP 302 redirect to off-site -> blocked in WillRedirectRequest.
  await evaluateInTab(base, tabId, `document.getElementById("bounce").click()`);
  await sleep(500);
  assert.equal(await curUrl(), `${LOCKED_BASE}/home`, "302 redirect off-site must be blocked");
  assert.equal(otherHits, 0, "off-site redirect target must receive zero requests");

  // 3. Off-site form submission -> blocked by NavigationThrottle.
  await evaluateInTab(base, tabId, `document.getElementById("off-submit").click()`);
  await sleep(500);
  assert.equal(await curUrl(), `${LOCKED_BASE}/home`, "off-site form submit must be blocked");
  assert.equal(otherHits, 0, "off-site form target must receive zero requests");

  // 4. JS window.location off-site & about:blank -> blocked (including WillCommitWithoutUrlLoader).
  await evaluateInTab(base, tabId, `window.location.href = ${JSON.stringify(`${OTHER_BASE}/evil-js`)}`);
  await sleep(400);
  assert.equal(await curUrl(), `${LOCKED_BASE}/home`, "JS off-site navigation must be blocked");
  await evaluateInTab(base, tabId, `window.location.href = "about:blank"`);
  await sleep(400);
  assert.equal(await curUrl(), `${LOCKED_BASE}/home`, "about:blank commit must be blocked");

  // 5. Popups & target=_blank rel=noopener -> blocked by CanCreateWindow / OpenURLFromTab.
  const opened = await evaluateInTab(
    base,
    tabId,
    `Boolean(window.open(${JSON.stringify(`${OTHER_BASE}/evil-popup`)}, "_blank"))`,
  );
  assert.equal(opened, false, "window.open must return null on a site-locked tab");
  await evaluateInTab(base, tabId, `document.getElementById("blank-noopener").click()`);
  await sleep(500);
  assert.equal(await tabCount(), 1, "target=_blank rel=noopener must not create a new tab");
  assert.equal(otherHits, 0, "blocked popups must receive zero requests");

  // 6. Guest Navigate message to off-site -> blocked.
  guest.sendBinary(encodeNavigate(`${OTHER_BASE}/evil-nav`));
  await sleep(400);
  assert.equal(await curUrl(), `${LOCKED_BASE}/home`, "guest Navigate off-site must be blocked");

  // 7. Same-site navigation still works, and Back returns to /home but CANNOT step back to /prior (localhost).
  await evaluateInTab(base, tabId, `document.getElementById("same-site").click()`);
  await waitFor("same-site /page2 loaded", async () => (await curUrl()) === `${LOCKED_BASE}/page2`);
  await sleep(300); // let Page.getNavigationHistory refresh
  guest.sendBinary(encodeNavAction(0)); // Back -> /home (allowed)
  await waitFor("Back to /home succeeded", async () => (await curUrl()) === `${LOCKED_BASE}/home`);
  await sleep(300);
  guest.sendBinary(encodeNavAction(0)); // Back -> /prior (localhost, blocked!)
  await sleep(500);
  assert.equal(await curUrl(), `${LOCKED_BASE}/home`, "Back into off-site history entry must be blocked");
  await evaluateInTab(base, tabId, `history.back()`);
  await sleep(500);
  assert.equal(await curUrl(), `${LOCKED_BASE}/home`, "JS history.back() into off-site entry must be blocked");

  // 8. Owner whole-browser Navigate CAN move the tab off-site, and locked guest gets PageWithheld(true).
  const owner = await openWs(base, "/ws");
  owner.sendBinary(encodeClientHello(1280, 800, 1, "e2e-owner"));
  await waitFor("owner attached", async () => (await api(base, "/api/activity")).active_clients === 2);
  owner.sendBinary(encodeNavigate(`${OTHER_BASE}/owner-page`));
  await waitFor("owner navigated off-site", async () => (await curUrl()) === `${OTHER_BASE}/owner-page`);
  await waitFor("guest received PageWithheld(true)", async () => guest.withheldStates().includes(true));

  // Guest clicking Back while withheld CAN return to /home because previous entry is on 127.0.0.1.
  await sleep(300);
  guest.sendBinary(encodeNavAction(0));
  await waitFor("guest stepped back to /home", async () => (await curUrl()) === `${LOCKED_BASE}/home`);
  await waitFor("guest received PageWithheld(false)", async () => guest.withheldStates().at(-1) === false);

  // 9. After locked guest disconnects, Chrome clears the lock so page links work again.
  guest.close();
  await waitFor("guest disconnected", async () => (await api(base, "/api/activity")).active_clients === 1);
  await sleep(300);
  await evaluateInTab(base, tabId, `document.getElementById("off-site").click()`);
  await waitFor("unlocked tab navigated off-site", async () => (await curUrl()) === `${OTHER_BASE}/evil`);

  owner.close();
  console.log("test_site_lock: all assertions passed");
} finally {
  await stop();
  server.close();
}
