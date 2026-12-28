#!/usr/bin/env node
/**
 * End-to-end macOS GUI regression test for the thin WKWebView + native Metal Browsish.app
 * using `agent-desktop`.
 *
 * Serves the real built `client/dist/` web UI for 2 Browsish browser instances
 * (`browser-alpha` and `browser-beta`) plus mock BVS WebSockets, Extensions API,
 * and Exit Node WebSockets, launches the real native macOS `Browsish` app, and asserts:
 *
 *  1. `WKWebView` loads `client/dist/` and activates native Metal rendering (`window.__BROWSISH_NATIVE__`)
 *     draws the page: its stream goes to the app, not to the web renderer (which stands by for
 *     extension popups only).
 *  2. Clicking the web UI's Extensions menu -> "Manage Extensions" creates `chrome://extensions`
 *     and updates the tab bar cleanly.
 *  3. Switching from Alpha -> Beta -> Alpha keeps Alpha's native WebSocket parked & alive
 *     (ZERO disconnects / ZERO reconnects on switch back!).
 *  4. Toggling "Use This Mac as Exit Node" in the web UI connects `/_browsish/exit-node/ws`
 *     through native Rust `ExitNodeHandle` and updates the button to "Exit: This Mac".
 *  5. The signed-in owner's own browser at `/b/`, which only the sign-in cookie opens, connects,
 *     and so does its exit node.
 *  6. A browser that refuses the sign-in says so and offers to reload, instead of staying blank.
 */

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const APP_BIN =
  process.env.BROWSISH_BIN || path.join(ROOT, "target/debug/Browsish");
const CLIENT_DIST = path.join(ROOT, "client/dist");

if (!fs.existsSync(APP_BIN)) {
  console.error(`Missing Browsish binary at ${APP_BIN} (run cargo build -p browsish-desktop --bin Browsish)`);
  process.exit(1);
}
if (!fs.existsSync(path.join(CLIENT_DIST, "index.html"))) {
  console.error(`Missing built client/dist/index.html (run cd client && pnpm build)`);
  process.exit(1);
}

// --- Minimal BVS v1 binary encoder ---
function wrapBvs(msgType, payload) {
  const out = Buffer.alloc(10 + payload.length);
  out.writeUInt16LE(0x4256, 0);
  out[2] = 1;
  out[3] = msgType;
  out[4] = 0;
  out[5] = 0;
  out.writeUInt32LE(payload.length, 6);
  payload.copy(out, 10);
  return out;
}

function encodeStr(s) {
  const b = Buffer.from(s, "utf8");
  const out = Buffer.alloc(2 + b.length);
  out.writeUInt16LE(b.length, 0);
  b.copy(out, 2);
  return out;
}

function encodeHelloAck(sessionId) {
  const s = encodeStr(sessionId);
  const tail = Buffer.alloc(12);
  tail.writeBigUInt64LE(BigInt(Date.now()) * 1000n, 0);
  tail.writeUInt32LE(0, 8);
  return wrapBvs(0x01, Buffer.concat([s, tail]));
}

function encodePageMeta(url, title) {
  const tail = Buffer.from([0, 0, 0, 0]);
  return wrapBvs(0x07, Buffer.concat([encodeStr(url), encodeStr(title), tail]));
}

function encodeTabList(activeTabId, tabs) {
  const parts = [];
  const hdr = Buffer.alloc(6);
  hdr.writeUInt32LE(activeTabId, 0);
  hdr.writeUInt16LE(tabs.length, 4);
  parts.push(hdr);
  for (const t of tabs) {
    const idb = Buffer.alloc(5);
    idb.writeUInt32LE(t.tab_id, 0);
    idb[4] = 0;
    parts.push(idb);
    parts.push(encodeStr(t.title));
    parts.push(encodeStr(t.url));
    parts.push(Buffer.from([0]));
    parts.push(encodeStr(""));
    parts.push(encodeStr(""));
  }
  return wrapBvs(0x09, Buffer.concat(parts));
}

function encodeSceneFrame(frameSeq, clearColorArgb) {
  const buf = Buffer.alloc(8 + 8 + 4 + 4 + 4 + 4 + 2 + 2);
  let o = 0;
  buf.writeBigUInt64LE(BigInt(frameSeq), o); o += 8;
  buf.writeBigUInt64LE(0n, o); o += 8;
  buf.writeFloatLE(1280, o); o += 4;
  buf.writeFloatLE(800, o); o += 4;
  buf.writeFloatLE(2.0, o); o += 4;
  buf.writeUInt32LE(clearColorArgb >>> 0, o); o += 4;
  buf.writeUInt16LE(0, o); o += 2;
  buf.writeUInt16LE(0, o); o += 2;
  return wrapBvs(0x06, buf);
}

// --- Tiny RFC 6455 WebSocket server ---
function wsFrameBinary(payload) {
  const len = payload.length;
  let hdr;
  if (len < 126) {
    hdr = Buffer.from([0x82, len]);
  } else if (len < 65536) {
    hdr = Buffer.alloc(4);
    hdr[0] = 0x82; hdr[1] = 126; hdr.writeUInt16BE(len, 2);
  } else {
    hdr = Buffer.alloc(10);
    hdr[0] = 0x82; hdr[1] = 127; hdr.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([hdr, payload]);
}

function attachWs(socket, onMessage, onClose) {
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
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
      const mask = masked ? buf.subarray(off, off + 4) : null;
      const payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
      buf = buf.subarray(off + maskLen + len);
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      if (opcode === 0x08) {
        socket.end();
        return;
      }
      if (opcode === 0x09) {
        socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
        continue;
      }
      if (opcode === 0x02) {
        onMessage(payload);
      }
    }
  });
  socket.on("close", onClose);
  socket.on("error", () => {});
}

// --- Mock Cloud State ---
/** User agents of the page streams that did not come from the app itself. */
const webPageStreams = [];
const instances = {
  alpha: {
    slug: "browser-alpha",
    label: "Browser Alpha",
    color: 0xff1e293b,
    tabs: [{ tab_id: 1, title: "Alpha Home", url: "https://alpha.example.test/" }],
    activeTabId: 1,
    connectCount: 0,
    activeSockets: new Set(),
    exitNodeConnectCount: 0,
    exitNodeActiveSockets: new Set(),
    createdUrls: [],
    frameSeq: 1,
  },
  beta: {
    slug: "browser-beta",
    label: "Browser Beta",
    color: 0xff172554,
    tabs: [{ tab_id: 10, title: "Beta Docs", url: "https://beta.example.test/" }],
    activeTabId: 10,
    connectCount: 0,
    activeSockets: new Set(),
    exitNodeConnectCount: 0,
    exitNodeActiveSockets: new Set(),
    createdUrls: [],
    frameSeq: 1,
  },
  owner: {
    slug: "browser-owner",
    label: "Own Browser",
    color: 0xff14532d,
    tabs: [{ tab_id: 20, title: "Own Home", url: "https://own.example.test/" }],
    activeTabId: 20,
    connectCount: 0,
    activeSockets: new Set(),
    exitNodeConnectCount: 0,
    exitNodeActiveSockets: new Set(),
    createdUrls: [],
    frameSeq: 1,
  },
};

const SESSION = "bouncer_session=signed-in";
/** The owner's browser admits a request by its cookie alone; set to false to refuse everyone. */
let ownerSignInAccepted = true;

/** The mock browser a path belongs to, and the rest of the path; null outside every browser. */
function route(pathname) {
  const link = pathname.match(/^\/i\/rw\.browser-(alpha|beta)\.tok\/(.*)$/);
  if (link) {
    const [, name, sub] = link;
    return { inst: instances[name], base: `/i/rw.browser-${name}.tok/`, sub, owner: false };
  }
  const owner = pathname.match(/^\/b\/(.*)$/);
  return owner && { inst: instances.owner, base: "/b/", sub: owner[1], owner: true };
}

function admitted(at, req) {
  if (!at.owner) return true;
  const cookies = (req.headers.cookie ?? "").split("; ");
  return ownerSignInAccepted && cookies.includes(SESSION);
}

function injectedTestSnippet(basePath, otherHref, otherLabel) {
  return `<script>
(() => {
  const BASE = ${JSON.stringify(basePath)};
  const origFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    if (typeof input === "string" && input.startsWith("/api/")) {
      return origFetch(BASE + input.slice(1), init);
    }
    return origFetch(input, init);
  };
  function mountControls() {
    const chrome = document.getElementById("chrome");
    if (!chrome) return;
    const sw = document.createElement("button");
    sw.type = "button";
    sw.textContent = "Switch to " + ${JSON.stringify(otherLabel)};
    sw.addEventListener("click", () => { location.href = ${JSON.stringify(otherHref)}; });
    chrome.appendChild(sw);
    const own = document.createElement("button");
    own.type = "button";
    own.textContent = "Open Own Browser";
    own.addEventListener("click", () => { location.href = "/b/"; });
    chrome.appendChild(own);

    const native = window.__BROWSISH_NATIVE__;
    if (native && native.setExitNode) {
      native.setActiveInstance(location.origin + BASE);
      const exitBtn = document.createElement("button");
      exitBtn.type = "button";
      exitBtn.textContent = "Exit: Direct";
      let enabled = false;
      native.onExitNodeState((st) => {
        enabled = !!st.enabled;
        exitBtn.textContent = st.state === "active" ? "Exit: This Mac" : enabled ? "Exit: Connecting" : "Exit: Direct";
      });
      exitBtn.addEventListener("click", () => native.setExitNode(!enabled, false));
      chrome.appendChild(exitBtn);
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mountControls, { once: true });
  else mountControls();
})();
</script>`;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

function startMockCloud() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      const at = route(url.pathname);
      if (at) {
        const { inst, sub, base: basePath } = at;
        if (sub.startsWith("api/") && !admitted(at, req)) {
          res.writeHead(401);
          res.end("Authentication required");
          return;
        }

        if (sub === "media-stream" && url.searchParams.get("lane") === "audio") {
          inst.audioStream = true;
          res.writeHead(200, { "Content-Type": "application/octet-stream", "X-Browsish-Lane": "audio" });
          res.write(Buffer.alloc(4));
          return;
        }

        if (sub === "link-probe") {
          // A paced 2 Mbps response through WKWebView, reported back over the native socket.
          res.writeHead(200, { "Content-Type": "application/octet-stream" });
          for (let n = 0; n < 12; n++) {
            setTimeout(() => res.write(Buffer.alloc(16 * 1024)), n * 65);
          }
          setTimeout(() => res.end(), 12 * 65);
          return;
        }
        if (sub === "api/extensions") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              extensions: [
                {
                  id: "mockext0001",
                  name: "Mock Extension",
                  version: "1.0.0",
                  enabled: true,
                  is_component: false,
                  action: { title: "Mock Ext" },
                },
              ],
            }),
          );
          return;
        }

        if (sub === "" || sub === "index.html") {
          let html = fs.readFileSync(path.join(CLIENT_DIST, "index.html"), "utf8");
          const [otherHref, otherLabel] =
            inst === instances.alpha
              ? ["/i/rw.browser-beta.tok/", "Browser Beta"]
              : ["/i/rw.browser-alpha.tok/", "Browser Alpha"];
          html = html.replace(
            "</head>",
            `${injectedTestSnippet(basePath, otherHref, otherLabel)}</head>`,
          );
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            // Signing in and connecting race in the app, as after a real sign-in.
            ...(at.owner ? { "Set-Cookie": `${SESSION}; Path=/; HttpOnly` } : {}),
          });
          res.end(html);
          return;
        }

        const assetPath = path.join(CLIENT_DIST, sub);
        if (fs.existsSync(assetPath) && fs.statSync(assetPath).isFile()) {
          const ext = path.extname(assetPath);
          res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
          fs.createReadStream(assetPath).pipe(res);
          return;
        }
      }

      // Root asset fallback (e.g. /assets/...)
      const rootAsset = path.join(CLIENT_DIST, url.pathname.replace(/^\/+/, ""));
      if (fs.existsSync(rootAsset) && fs.statSync(rootAsset).isFile()) {
        const ext = path.extname(rootAsset);
        res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
        fs.createReadStream(rootAsset).pipe(res);
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    server.on("upgrade", (req, socket) => {
      const at = route(new URL(req.url, "http://127.0.0.1").pathname);
      if (at && !admitted(at, req)) {
        socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      const inst = at?.inst;
      if (at?.sub === "_browsish/exit-node/ws") {
        const key = req.headers["sec-websocket-key"];
        const accept = crypto
          .createHash("sha1")
          .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
          .digest("base64");
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        inst.exitNodeConnectCount += 1;
        inst.exitNodeActiveSockets.add(socket);
        attachWs(
          socket,
          (payload) => {
            if (payload.length < 6 || payload[0] !== 1) return;
            const msgType = payload[1];
            if (msgType === 0x01) {
              const ver = Buffer.from("test", "utf8");
              const ack = Buffer.alloc(6 + 1 + 2 + ver.length);
              ack[0] = 1;
              ack[1] = 0x02;
              ack.writeUInt32LE(0, 2);
              ack[6] = 1;
              ack.writeUInt16LE(ver.length, 7);
              ver.copy(ack, 9);
              socket.write(wsFrameBinary(ack));
            } else if (msgType === 0x03 && payload.length >= 14) {
              const pong = Buffer.from(payload);
              pong[1] = 0x04;
              socket.write(wsFrameBinary(pong));
            }
          },
          () => {
            inst.exitNodeActiveSockets.delete(socket);
          },
        );
        return;
      }

      if (at?.sub !== "ws") {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }
      const key = req.headers["sec-websocket-key"];
      const accept = crypto
        .createHash("sha1")
        .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
        .digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );

      const agent = req.headers["user-agent"] ?? "";
      if (!agent.startsWith("browsish-desktop/")) webPageStreams.push(agent);
      inst.audioSplit = new URL(req.url, "http://127.0.0.1").searchParams.get("audio_split") === "1";
      inst.connectCount += 1;
      inst.activeSockets.add(socket);

      attachWs(
        socket,
        (payload) => {
          if (payload.length < 10) return;
          const msgType = payload[3];
          const body = payload.subarray(10);
          if (msgType === 0x80) {
            const curTab = inst.tabs.find((t) => t.tab_id === inst.activeTabId) || inst.tabs[0];
            socket.write(wsFrameBinary(encodeHelloAck(inst.slug)));
            socket.write(wsFrameBinary(encodeTabList(inst.activeTabId, inst.tabs)));
            socket.write(wsFrameBinary(encodePageMeta(curTab.url, curTab.title)));
            socket.write(wsFrameBinary(encodeSceneFrame(inst.frameSeq++, inst.color)));
          } else if (msgType === 0x8f) {
            inst.downlinkKbps = body.readUInt32LE(0);
          } else if (msgType === 0x88) {
            const urlLen = body.readUInt16LE(0);
            const newUrl = body.subarray(2, 2 + urlLen).toString("utf8");
            inst.createdUrls.push(newUrl);
            const newId = Math.max(...inst.tabs.map((t) => t.tab_id)) + 1;
            const title = newUrl === "chrome://extensions" ? "Extensions" : newUrl || "New Tab";
            inst.tabs.push({ tab_id: newId, title, url: newUrl || "about:blank" });
            inst.activeTabId = newId;
            socket.write(wsFrameBinary(encodeTabList(inst.activeTabId, inst.tabs)));
            socket.write(wsFrameBinary(encodePageMeta(newUrl || "about:blank", title)));
            socket.write(wsFrameBinary(encodeSceneFrame(inst.frameSeq++, inst.color)));
          }
        },
        () => {
          inst.activeSockets.delete(socket);
        },
      );
    });

    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function ad(...args) {
  const raw = execFileSync("agent-desktop", args, { encoding: "utf8", timeout: 15000 });
  return JSON.parse(raw);
}

function findNode(node, pred) {
  if (!node) return null;
  if (pred(node)) return node;
  for (const child of node.children || []) {
    const hit = findNode(child, pred);
    if (hit) return hit;
  }
  return null;
}

async function waitFor(desc, timeoutMs, fn) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for: ${desc}${lastErr ? ` (${lastErr})` : ""}`);
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

const server = await startMockCloud();
const port = server.address().port;
const alphaUrl = `http://127.0.0.1:${port}/i/rw.browser-alpha.tok/`;
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "browsish-wk-e2e-"));

let child;
let stderr = "";
try {
  console.log(`==> Mock server serving real client/dist/ at ${alphaUrl}`);
  child = spawn(APP_BIN, [alphaUrl], {
    env: { ...process.env, HOME: tmpHome, RUST_LOG: "browsish_desktop=info" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => (stderr += d.toString()));

  const winId = await waitFor("spawned Browsish window", 10000, () => {
    const res = ad("list-windows", "--app", "Browsish");
    if (!res.ok) return null;
    const hit = (res.data || []).find((w) => w.pid === child.pid);
    return hit ? hit.id : null;
  });
  console.log(`==> Attached to WKWebView window ${winId} (pid ${child.pid})`);
  const snap = () => ad("snapshot", "--window-id", winId, "--max-depth", "14");

  // 1. Wait until Browser Alpha connects via native Metal bridge
  await waitFor("Browser Alpha connected via native Metal", 10000, () => {
    const res = snap();
    if (!res.ok) return null;
    const hit = findNode(res.data.tree, (n) => (n.name || "").includes("Alpha Home"));
    return hit && instances.alpha.activeSockets.size === 1 ? res : null;
  });
  assert(instances.alpha.connectCount === 1, `Expected alpha connectCount=1, got ${instances.alpha.connectCount}`);
  await waitFor("native link measurement", 5000, () => instances.alpha.downlinkKbps > 0);
  assert(instances.alpha.audioSplit, "Metal must opt out of inline audio");
  await waitFor("WKWebView audio stream", 5000, () => instances.alpha.audioStream);
  const kbps = instances.alpha.downlinkKbps;
  assert(kbps > 1000 && kbps < 3000, `Expected about 2 Mbps, got ${kbps} kbps`);
  console.log("PASS [1/6]: WKWebView loaded client/dist/ and connected via native Metal");

  // 2. Open web UI Extensions drawer -> click "Open chrome://extensions" -> verify tab opens!
  // Presses a control, given its element id or its name, once it is there.
  const press = async (idOrName) => {
    const control = await waitFor(`control ${idOrName}`, 5000, () => {
      const res = snap();
      const wanted = (n) => n.ref_id && (n.native_id?.value === idOrName || n.name === idOrName);
      return res.ok && findNode(res.data.tree, wanted);
    });
    ad("click", control.ref_id);
  };
  await press("btn-menu");
  await press("btn-extensions");
  await press("Open chrome://extensions");
  await waitFor("chrome://extensions tab created", 5000, () =>
    instances.alpha.createdUrls.includes("chrome://extensions"),
  );
  await waitFor("Extensions tab rendered in WKWebView tab bar", 5000, () => {
    const res = snap();
    return res.ok && findNode(res.data.tree, (n) => n.name === "Extensions");
  });
  console.log("PASS [2/6]: Web UI Extensions menu -> Manage extensions opens chrome://extensions cleanly");

  // 3. Switch Alpha -> Beta -> Alpha and verify Alpha stays parked & connected (ZERO disconnects/reconnects!)
  const s2 = snap();
  const toBetaBtn = findNode(s2.data.tree, (n) => n.name === "Switch to Browser Beta" && n.role === "button");
  assert(toBetaBtn, "Switch to Browser Beta button not found");
  ad("click", toBetaBtn.ref_id);
  await waitFor("Browser Beta active", 8000, () => {
    const res = snap();
    return res.ok && findNode(res.data.tree, (n) => (n.name || "").includes("Beta Docs")) && instances.beta.activeSockets.size === 1;
  });
  assert(instances.alpha.activeSockets.size === 1, "Browser Alpha MUST stay parked & connected when switching to Beta!");

  const s3 = snap();
  const toAlphaBtn = findNode(s3.data.tree, (n) => n.name === "Switch to Browser Alpha" && n.role === "button");
  assert(toAlphaBtn, "Switch to Browser Alpha button not found");
  ad("click", toAlphaBtn.ref_id);
  await waitFor("Browser Alpha resumed from parked pool", 8000, () => {
    const res = snap();
    return res.ok && findNode(res.data.tree, (n) => (n.name || "").includes("Alpha Home"));
  });
  assert(instances.alpha.connectCount === 1, `Alpha reconnected unexpectedly (${instances.alpha.connectCount})`);
  assert(instances.beta.connectCount === 1, `Beta reconnected unexpectedly (${instances.beta.connectCount})`);
  assert(instances.alpha.activeSockets.size === 1, "Alpha socket dropped on switch back");
  assert(instances.beta.activeSockets.size === 1, "Beta socket dropped on switch back");
  console.log("PASS [3/6]: Switching Alpha -> Beta -> Alpha resumes parked Metal views with ZERO reconnects!");

  // 4. Toggle Local Mac Exit Node from web UI -> verify native ExitNodeHandle connects!
  const s4 = snap();
  const exitBtn = findNode(s4.data.tree, (n) => n.name === "Exit: Direct" && n.role === "button");
  assert(exitBtn, "Exit: Direct button not found in WKWebView");
  ad("click", exitBtn.ref_id);
  await waitFor("Exit Node active in web UI and mock server", 5000, () => {
    const res = snap();
    const active = res.ok && findNode(res.data.tree, (n) => n.name === "Exit: This Mac" && n.role === "button");
    return active && instances.alpha.exitNodeActiveSockets.size === 1;
  });
  console.log("PASS [4/6]: Web UI Exit Node button drives native Rust ExitNodeHandle cleanly!");

  // 5. The owner's own browser opens by the sign-in cookie, which its page load has only just set.
  await press("Open Own Browser");
  await waitFor("own browser connected at /b/", 8000, () => {
    const res = snap();
    const shown = res.ok && findNode(res.data.tree, (n) => (n.name || "").includes("Own Home"));
    return shown && instances.owner.activeSockets.size === 1;
  });
  await waitFor("exit node of the own browser", 5000, () => instances.owner.exitNodeActiveSockets.size === 1);
  console.log("PASS [5/6]: The owner's own browser at /b/ and its exit node connect with the sign-in cookie");

  // 6. Refused: say so, and connect once a reload is accepted.
  ownerSignInAccepted = false;
  for (const socket of [...instances.owner.activeSockets]) socket.destroy();
  const reloadBtn = await waitFor("a refused browser offers to reload", 25000, () => {
    const res = snap();
    return res.ok && findNode(res.data.tree, (n) => n.name === "Reload" && n.role === "button" && !n.native_id);
  });
  ownerSignInAccepted = true;
  ad("click", reloadBtn.ref_id);
  await waitFor("own browser connected again after reloading", 8000, () => instances.owner.activeSockets.size === 1);
  console.log("PASS [6/6]: A refused browser says so, and Reload brings it back");

  assert(webPageStreams.length === 0, `The page was streamed to the web renderer: ${webPageStreams}`);
  console.log("\nALL WKWEBVIEW + NATIVE METAL E2E TESTS PASSED!");
} catch (err) {
  console.error("\n--- Browsish stderr ---\n" + stderr);
  throw err;
} finally {
  if (child && !child.killed) {
    child.kill("SIGTERM");
  }
  server.close();
  server.closeAllConnections();
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
