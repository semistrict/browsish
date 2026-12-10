#!/usr/bin/env node
// End-to-end test of Chrome-native per-tab site locks (BrowsishSiteLock NavigationThrottle,
// CanCreateWindow, OpenURLFromTab, server history checks, and owner navigation override).
//
// Usage: node tests/e2e/test_site_lock.mjs --bin target/release/browsish-chrome/chrome

import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { parseArgs } from "node:util";
import zlib from "node:zlib";

import { api, evaluateInTab, sleep, startBrowsish, waitFor } from "./harness.mjs";

const { values: opts } = parseArgs({
  options: {
    bin: { type: "string" },
    port: { type: "string", default: "4878" },
    "cdp-port": { type: "string", default: "9348" },
  },
});
assert.ok(opts.bin, "pass --bin");

const MSG_TAB_LIST = 0x09;
const MSG_PAGE_WITHHELD = 0x17;
const CLIENT_HELLO = 0x80;
const CLIENT_NAVIGATE = 0x82;
const CLIENT_POINTER_EVENT = 0x83;
const CLIENT_NAV_ACTION = 0x86;
const CLIENT_TAB_CREATE = 0x88;
const CLIENT_TAB_SELECT = 0x89;
const CLIENT_TAB_CLOSE = 0x8a;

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

function encodePointerEvent(seq, kind, button, x, y, modifiers = 0) {
  const payload = new Uint8Array(19);
  const dv = new DataView(payload.buffer);
  dv.setBigUint64(0, BigInt(seq), true);
  payload[8] = kind;
  payload[9] = button;
  dv.setFloat32(10, x, true);
  dv.setFloat32(14, y, true);
  payload[18] = modifiers;
  return bvsEnvelope(CLIENT_POINTER_EVENT, payload);
}

function encodeNavAction(action) {
  return bvsEnvelope(CLIENT_NAV_ACTION, new Uint8Array([action]));
}

function encodeTabCreate(url) {
  const urlBytes = new TextEncoder().encode(url);
  const payload = new Uint8Array(2 + urlBytes.byteLength);
  new DataView(payload.buffer).setUint16(0, urlBytes.byteLength, true);
  payload.set(urlBytes, 2);
  return bvsEnvelope(CLIENT_TAB_CREATE, payload);
}

function encodeTabSelect(tabId) {
  const payload = new Uint8Array(4);
  new DataView(payload.buffer).setUint32(0, tabId, true);
  return bvsEnvelope(CLIENT_TAB_SELECT, payload);
}

function encodeTabClose(tabId) {
  const payload = new Uint8Array(4);
  new DataView(payload.buffer).setUint32(0, tabId, true);
  return bvsEnvelope(CLIENT_TAB_CLOSE, payload);
}

function decodeTabListFrame(frame) {
  if (frame.length < 10 || frame[0] !== 0x56 || frame[1] !== 0x42 || frame[3] !== MSG_TAB_LIST) {
    return null;
  }
  const compressed = (frame[4] & 1) !== 0;
  const payload = compressed ? zlib.zstdDecompressSync(frame.subarray(10)) : frame.subarray(10);
  if (payload.length < 6) return null;
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  let off = 0;
  const activeTabId = dv.getUint32(off, true);
  off += 4;
  const count = dv.getUint16(off, true);
  off += 2;
  const readStr = () => {
    const len = dv.getUint16(off, true);
    off += 2;
    const s = new TextDecoder().decode(payload.subarray(off, off + len));
    off += len;
    return s;
  };
  const tabs = [];
  for (let i = 0; i < count; i++) {
    const tabId = dv.getUint32(off, true);
    off += 4;
    const kind = payload[off++];
    const title = readStr();
    const url = readStr();
    const isLoading = payload[off++] !== 0;
    const faviconUrl = readStr();
    const extensionId = readStr();
    tabs.push({ tabId, kind, title, url, isLoading, faviconUrl, extensionId });
  }
  return { activeTabId, tabs };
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
        latestTabList: () => {
          for (let i = frames.length - 1; i >= 0; i--) {
            const parsed = decodeTabListFrame(frames[i]);
            if (parsed) return parsed;
          }
          return null;
        },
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
let ownerPage2Hits = 0;
const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://${req.headers.host}`);
  const host = (req.headers.host || "").split(":")[0];
  if (host === "localhost" && u.pathname.startsWith("/evil")) {
    otherHits++;
  }
  if (host === "localhost" && u.pathname === "/owner-page2") {
    ownerPage2Hits++;
  }
  const port = server.address().port;
  const evilUrl = `http://localhost:${port}/evil`;
  if (u.pathname === "/bounce") {
    res.writeHead(302, { Location: evilUrl });
    res.end();
    return;
  }
  if (u.pathname === "/owner-page") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Owner Page</title></head><body>
      <h1>Owner Page</h1>
      <a id="owner-next" href="http://localhost:${port}/owner-page2" style="display:inline-block;padding:20px;">Owner Next</a>
    </body></html>`);
    return;
  }
  if (u.pathname === "/owner-page2") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Owner Page 2</title></head><body>
      <h1>Owner Page 2</h1>
      <a id="owner-blank" href="http://localhost:${port}/owner-popup" target="_blank" rel="noopener" style="display:inline-block;padding:20px;">Owner Blank</a>
    </body></html>`);
    return;
  }
  if (u.pathname === "/home") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Home</title></head><body>
      <h1>Home</h1>
      <a id="same-site" href="http://127.0.0.1:${port}/page2">Same Site</a>
      <a id="same-site-blank" href="http://127.0.0.1:${port}/page2" target="_blank" rel="noopener" style="display:inline-block;padding:20px;">Same Site Blank</a>
      <a id="off-site" href="${evilUrl}" style="display:inline-block;padding:20px;">Off Site</a>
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

  // 0. Pre-ClientHello input bypass regression: a raw WS client omitting ClientHello
  // must have all input ignored and must NOT navigate off-site before the lock is armed.
  const preHelloGuest = await openWs(base, "/ws", {
    "x-browsish-tab": `${bootId}.${tabId}`,
    "x-browsish-site": "127.0.0.1",
  });
  const offSiteCenter = await evaluateInTab(
    base,
    tabId,
    `(() => { const r = document.getElementById("off-site").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
  );
  preHelloGuest.sendBinary(encodePointerEvent(1, 1, 0, offSiteCenter.x, offSiteCenter.y));
  preHelloGuest.sendBinary(encodePointerEvent(2, 2, 0, offSiteCenter.x, offSiteCenter.y));
  preHelloGuest.sendBinary(encodeNavigate(`${LOCKED_BASE}/page2`));
  await sleep(500);
  const preUrl = (await api(base, "/api/tabs")).tabs.find((x) => x.tab_id === tabId)?.url;
  assert.equal(preUrl, `${LOCKED_BASE}/home`, "pre-hello input must be ignored completely");
  assert.equal(otherHits, 0, "pre-hello click must not trigger off-site request");
  preHelloGuest.close();
  await sleep(200);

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

  // 7. Same-site navigation still works, history.go(-2) into /prior is blocked, and Back returns to /home
  // but CANNOT step back to /prior (localhost).
  await evaluateInTab(base, tabId, `document.getElementById("same-site").click()`);
  await waitFor("same-site /page2 loaded", async () => (await curUrl()) === `${LOCKED_BASE}/page2`);
  await sleep(300); // let Page.getNavigationHistory refresh
  await evaluateInTab(base, tabId, `history.go(-2)`);
  await sleep(500);
  assert.equal(await curUrl(), `${LOCKED_BASE}/page2`, "history.go(-2) into off-site entry must be blocked");
  guest.sendBinary(encodeNavAction(0)); // Back -> /home (allowed)
  await waitFor("Back to /home succeeded", async () => (await curUrl()) === `${LOCKED_BASE}/home`);
  await sleep(300);
  guest.sendBinary(encodeNavAction(0)); // Back -> /prior (localhost, blocked!)
  await sleep(500);
  assert.equal(await curUrl(), `${LOCKED_BASE}/home`, "Back into off-site history entry must be blocked");
  await evaluateInTab(base, tabId, `history.back()`);
  await sleep(500);
  assert.equal(await curUrl(), `${LOCKED_BASE}/home`, "JS history.back() into off-site entry must be blocked");

  // 8. Shared tab group: same-site new tab inherits site lock synchronously, read-only guest can
  // switch tabs without interacting, read/write guest can open/close tabs only within allowed sites.
  const sameBlankCenter = await evaluateInTab(
    base,
    tabId,
    `(() => { const r = document.getElementById("same-site-blank").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
  );
  guest.sendBinary(encodePointerEvent(20, 1, 0, sameBlankCenter.x, sameBlankCenter.y));
  guest.sendBinary(encodePointerEvent(21, 2, 0, sameBlankCenter.x, sameBlankCenter.y));
  await waitFor("same-site target=_blank opened new tab in shared group", async () => (await tabCount()) === 2);
  const groupAfterBlank = (await api(base, "/api/tab-groups")).groups[0];
  assert.ok(groupAfterBlank, "expected shared tab group");
  assert.equal(groupAfterBlank.tab_ids.length, 2, "new same-site tab must join shared group");
  const childTabId = groupAfterBlank.tab_ids.find((id) => id !== tabId);
  assert.ok(childTabId, "expected child tab id");
  await waitFor("child tab loaded /page2", async () => {
    const t = await api(base, "/api/tabs");
    return t.tabs.find((x) => x.tab_id === childTabId)?.url === `${LOCKED_BASE}/page2`;
  });
  // Inherited site lock MUST block off-site navigation on the child tab too!
  await evaluateInTab(base, childTabId, `window.location.href = ${JSON.stringify(`${OTHER_BASE}/evil-child`)}`);
  await sleep(400);
  assert.equal(
    (await api(base, "/api/tabs")).tabs.find((x) => x.tab_id === childTabId)?.url,
    `${LOCKED_BASE}/page2`,
    "child tab in shared group must inherit site lock",
  );
  assert.equal(otherHits, 0, "blocked child-tab escape must send zero requests");

  // Guest TabCreate with off-site URL must be rejected; empty/same-site TabCreate opens in group.
  guest.sendBinary(encodeTabCreate(`${OTHER_BASE}/evil-create`));
  await sleep(400);
  assert.equal(await tabCount(), 2, "off-site guest TabCreate must be rejected");
  guest.sendBinary(encodeTabCreate(""));
  await waitFor("guest TabCreate opened 3rd tab in group", async () => (await tabCount()) === 3);
  const groupWith3 = (await api(base, "/api/tab-groups")).groups[0];
  assert.equal(groupWith3.tab_ids.length, 3, "guest TabCreate tab must join shared group");
  const thirdTabId = groupWith3.tab_ids.find((id) => id !== tabId && id !== childTabId);
  assert.ok(thirdTabId, "expected third tab id");

  // Read-only guest sees all group tabs, can switch tabs independently, cannot open/close tabs.
  const roGuest = await openWs(base, "/ws", {
    "x-browsish-tab": `${bootId}.${tabId}`,
    "x-browsish-site": "127.0.0.1",
    "x-browsish-readonly": "1",
  });
  roGuest.sendBinary(encodeClientHello(1280, 800, 1, "e2e-ro-guest"));
  await waitFor("roGuest received 3-tab group TabList", async () => roGuest.latestTabList()?.tabs.length === 3);
  roGuest.sendBinary(encodeTabSelect(childTabId));
  await waitFor("roGuest switched to childTabId", async () => roGuest.latestTabList()?.activeTabId === childTabId);
  roGuest.sendBinary(encodeTabCreate(`${LOCKED_BASE}/ro-should-fail`));
  roGuest.sendBinary(encodeTabClose(thirdTabId));
  await sleep(400);
  assert.equal(await tabCount(), 3, "read-only guest must not create or close tabs");

  // Read/write guest can close extra tabs in group (back down to 1), but CANNOT close the last tab.
  guest.sendBinary(encodeTabClose(thirdTabId));
  guest.sendBinary(encodeTabClose(childTabId));
  await waitFor("guest closed extra tabs back to 1", async () => (await tabCount()) === 1);
  guest.sendBinary(encodeTabClose(tabId));
  await sleep(400);
  assert.equal(await tabCount(), 1, "guest must not close the last tab of the shared group");
  roGuest.close();
  await sleep(200);

  // 9. Owner off-site navigation triggers destination prompt (Yes/No); owner can browse off-site while
  // withheld, No suppresses re-prompting, Yes adds host to group allowlist and un-withholds guest live!
  const owner = await openWs(base, "/ws");
  owner.sendBinary(encodeClientHello(1280, 800, 1, "e2e-owner"));
  await waitFor("owner attached", async () => (await api(base, "/api/activity")).active_clients === 2);
  owner.sendBinary(encodeNavigate(`${OTHER_BASE}/owner-page`));
  await waitFor("owner navigated off-site", async () => (await curUrl()) === `${OTHER_BASE}/owner-page`);
  await waitFor("guest received PageWithheld(true)", async () => guest.withheldStates().includes(true));

  // Verify server detected off-site navigation and created a pending owner prompt for "localhost".
  await waitFor("pending share destination prompt for localhost", async () => {
    const g = (await api(base, "/api/tab-groups")).groups[0];
    return g?.pending_prompt?.site === "localhost" && g?.pending_prompt?.tab_id === tabId;
  });
  const groupId = (await api(base, "/api/tab-groups")).groups[0].id;

  // Owner selects "No" -> prompt clears, tab stays withheld, navigating on localhost does not re-prompt.
  await api(base, `/api/tab-groups/${groupId}/destination`, {
    method: "POST",
    body: { site: "localhost", allow: false },
  });
  const afterNo = (await api(base, "/api/tab-groups")).groups[0];
  assert.equal(afterNo.pending_prompt, null, "No must clear pending prompt");
  assert.ok(afterNo.declined_sites.includes("localhost"), "No must record declined site");

  // While off-site (guest withheld), owner can click links, reload, and open new tabs normally.
  const ownerNextCenter = await evaluateInTab(
    base,
    tabId,
    `(() => { const r = document.getElementById("owner-next").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
  );
  owner.sendBinary(encodePointerEvent(8, 1, 0, ownerNextCenter.x, ownerNextCenter.y));
  owner.sendBinary(encodePointerEvent(9, 2, 0, ownerNextCenter.x, ownerNextCenter.y));
  await waitFor("owner clicked link off-site", async () => (await curUrl()) === `${OTHER_BASE}/owner-page2`);
  const hitsBeforeReload = ownerPage2Hits;
  owner.sendBinary(encodeNavAction(2)); // Reload
  await waitFor("owner Reload succeeded off-site", async () => ownerPage2Hits > hitsBeforeReload);
  await sleep(200);
  const blankCenter = await evaluateInTab(
    base,
    tabId,
    `(() => { const r = document.getElementById("owner-blank").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
  );
  owner.sendBinary(encodePointerEvent(10, 1, 0, blankCenter.x, blankCenter.y));
  owner.sendBinary(encodePointerEvent(11, 2, 0, blankCenter.x, blankCenter.y));
  await waitFor("owner target=_blank tab opened while off-site", async () => (await tabCount()) === 2);
  const tabsWithPopup = (await api(base, "/api/tabs")).tabs.filter((t) => t.kind === "tab");
  const popupTab = tabsWithPopup.find((t) => t.tab_id !== tabId);
  assert.ok(popupTab, "expected popup tab");
  await api(base, `/api/tabs/${popupTab.tab_id}`, { method: "DELETE" });
  await waitFor("popup tab closed", async () => (await tabCount()) === 1);
  await sleep(300);
  // Still no re-prompt for localhost after owner said No.
  assert.equal((await api(base, "/api/tab-groups")).groups[0].pending_prompt, null, "localhost must stay declined");

  // Returning back to /home via owner Back -> /owner-page -> guest Back to /home re-engages the lock.
  owner.sendBinary(encodeNavAction(0)); // Back -> /owner-page
  await waitFor("owner stepped back to /owner-page", async () => (await curUrl()) === `${OTHER_BASE}/owner-page`);
  await sleep(300);
  guest.sendBinary(encodeNavAction(0)); // Back -> /home (allowed because adjacent entry is on 127.0.0.1)
  await waitFor("guest stepped back to /home", async () => (await curUrl()) === `${LOCKED_BASE}/home`);
  await waitFor("guest received PageWithheld(false)", async () => guest.withheldStates().at(-1) === false);

  // Lock immediately re-engages on /home.
  await evaluateInTab(base, tabId, `document.getElementById("off-site").click()`);
  await sleep(500);
  assert.equal(await curUrl(), `${LOCKED_BASE}/home`, "site lock must re-engage after returning to locked host");
  assert.equal(otherHits, 0, "re-engaged lock must still block off-site requests");

  // 10. Owner selects "Yes" to share localhost with the group -> guest immediately un-withholds and can visit localhost!
  owner.sendBinary(encodeNavigate(`${OTHER_BASE}/owner-page`));
  await waitFor("owner navigated to localhost again", async () => (await curUrl()) === `${OTHER_BASE}/owner-page`);
  await waitFor("guest withheld again", async () => guest.withheldStates().at(-1) === true);
  await api(base, `/api/tab-groups/${groupId}/destination`, {
    method: "POST",
    body: { site: "localhost", allow: true },
  });
  await waitFor("guest un-withheld immediately after owner Yes", async () => guest.withheldStates().at(-1) === false);
  const afterYes = (await api(base, "/api/tab-groups")).groups[0];
  assert.deepEqual(afterYes.allowed_sites, ["127.0.0.1", "localhost"], "Yes must add localhost to group allowlist");
  // Non-HTTP(S) about:blank is still blocked even after approving localhost!
  await evaluateInTab(base, tabId, `window.location.href = "about:blank"`);
  await sleep(400);
  assert.equal(await curUrl(), `${OTHER_BASE}/owner-page`, "about:blank must still be blocked on multi-site locked group");

  // Owner opens a new tab inside the shared group via API -> guest sees it; private owner tab stays hidden!
  const ownerGroupTab = await api(base, `/api/tab-groups/${groupId}/tabs`, {
    method: "POST",
    body: { url: `${LOCKED_BASE}/home` },
  });
  const privateTab = await api(base, "/api/tabs", {
    method: "POST",
    body: { url: `${OTHER_BASE}/private-owner-only` },
  });
  await waitFor("guest sees owner's new group tab but NOT private owner tab", async () => {
    const ids = guest.latestTabList()?.tabs.map((t) => t.tabId) ?? [];
    return ids.includes(ownerGroupTab.tab_id) && !ids.includes(privateTab.tab_id) && ids.length === 2;
  });
  await api(base, `/api/tabs/${privateTab.tab_id}`, { method: "DELETE" });
  await api(base, `/api/tabs/${ownerGroupTab.tab_id}`, { method: "DELETE" });
  await waitFor("back to 1 tab", async () => (await tabCount()) === 1);

  // 11. Rapid disconnect + reconnect must not leave Chrome unlocked (generation ordering).
  owner.sendBinary(encodeNavigate(`${LOCKED_BASE}/home`));
  await waitFor("back on /home", async () => (await curUrl()) === `${LOCKED_BASE}/home`);
  guest.close();
  const guest2 = await openWs(base, "/ws", {
    "x-browsish-tab": `${bootId}.${tabId}`,
    "x-browsish-site": "127.0.0.1",
  });
  guest2.sendBinary(encodeClientHello(1280, 800, 1, "e2e-locked-guest-2"));
  await waitFor("guest2 attached", async () => (await api(base, "/api/activity")).active_clients === 2);
  await sleep(400);
  await evaluateInTab(base, tabId, `window.location.href = "about:blank"`);
  await sleep(400);
  assert.equal(await curUrl(), `${LOCKED_BASE}/home`, "site lock must remain armed across rapid disconnect+reconnect");

  // 12. After last locked guest disconnects, Chrome clears the lock so about:blank/off-site work again.
  guest2.close();
  await waitFor("guest2 disconnected", async () => (await api(base, "/api/activity")).active_clients === 1);
  await sleep(300);
  await evaluateInTab(base, tabId, `document.getElementById("off-site").click()`);
  await waitFor("unlocked tab navigated off-site", async () => (await curUrl()) === `${OTHER_BASE}/evil`);

  owner.close();
  console.log("test_site_lock: all assertions passed");
} finally {
  await stop();
  server.close();
}
