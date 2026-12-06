#!/usr/bin/env node
/**
 * End-to-end macOS GUI regression test for Browsish.app using `agent-desktop`.
 *
 * Spins up a mock Browsish cloud host with 2 live BVS WebSocket browser instances
 * (`Browser Alpha` and `Browser Beta`) + MCP instance discovery + Extensions API,
 * launches the real native macOS `Browsish` app in an isolated temp HOME, and drives
 * real AppKit menus, sidebar browser switching, and tab actions via `agent-desktop`.
 *
 * Catches:
 *  - NSMenu / NSAlert RefCell re-entrancy bugs (e.g. "Manage Extensions…" doing nothing)
 *  - `wake_flag` deadlocks after modal menus (where subsequent clicks hang forever)
 *  - Disconnecting prior browser instances when switching between browsers in sidebar
 *  - Rapid multi-browser switching regressions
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

if (!fs.existsSync(APP_BIN)) {
  console.error(`Missing Browsish binary at ${APP_BIN} (run cargo build -p browsish-desktop --bin Browsish)`);
  process.exit(1);
}

// --- Minimal BVS v1 binary encoder/decoder (uncompressed frames) ---
function wrapBvs(msgType, payload) {
  const out = Buffer.alloc(10 + payload.length);
  out.writeUInt16LE(0x4256, 0); // BVS_MAGIC
  out[2] = 1; // BVS_VERSION
  out[3] = msgType;
  out[4] = 0; // flags (no zstd)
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
    idb[4] = 0; // TabKind::Tab
    parts.push(idb);
    parts.push(encodeStr(t.title));
    parts.push(encodeStr(t.url));
    parts.push(Buffer.from([0])); // is_loading
    parts.push(encodeStr("")); // favicon_url
    parts.push(encodeStr("")); // extension_id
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
  buf.writeUInt16LE(0, o); o += 2; // scroll_nodes
  buf.writeUInt16LE(0, o); o += 2; // layers
  return wrapBvs(0x06, buf);
}

// --- Tiny RFC 6455 WebSocket server (zero npm dependencies!) ---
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
        // Pong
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
const instances = {
  alpha: {
    slug: "browser-alpha",
    label: "Browser Alpha",
    running: true,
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
    running: false, // starts sleeping to test click-to-wake too!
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
};

function startMockCloud() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      const origin = `http://127.0.0.1:${server.address().port}`;

      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            resource: `${origin}/mcp`,
            authorization_servers: [origin],
          }),
        );
        return;
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: origin,
            authorization_endpoint: `${origin}/auth`,
            token_endpoint: `${origin}/token`,
            registration_endpoint: `${origin}/register`,
          }),
        );
        return;
      }
      if (url.pathname === "/mcp" && req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const rpc = JSON.parse(body || "{}");
          const tool = rpc.params?.name;
          if (tool === "browsish_list_instances") {
            const list = [instances.alpha, instances.beta].map((inst) => ({
              slug: inst.slug,
              instanceId: inst.slug,
              label: inst.label,
              running: inst.running,
              readWriteUrl: `${origin}/i/rw.${inst.slug}.tok/`,
              readUrl: `${origin}/i/r.${inst.slug}.tok/`,
            }));
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  content: [{ type: "text", text: JSON.stringify({ instances: list }) }],
                },
              }),
            );
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { content: [{ type: "text", text: "{}" }] },
            }),
          );
        });
        return;
      }
      if (url.pathname.endsWith("/api/extensions")) {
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
      res.writeHead(404);
      res.end("not found");
    });

    server.on("upgrade", (req, socket) => {
      const exitMatch = req.url.match(/^\/i\/rw\.([^.]+)\.tok\/_browsish\/exit-node\/ws/);
      if (exitMatch) {
        const inst =
          exitMatch[1] === "browser-alpha"
            ? instances.alpha
            : exitMatch[1] === "browser-beta"
              ? instances.beta
              : null;
        if (!inst) {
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
        inst.exitNodeConnectCount += 1;
        inst.exitNodeActiveSockets.add(socket);
        attachWs(
          socket,
          (payload) => {
            if (payload.length < 6 || payload[0] !== 1) return;
            const msgType = payload[1];
            if (msgType === 0x01) {
              // Hello -> reply with HelloAck (version=1, type=0x02, stream_id=0, tun_ready=1, "test")
              const ver = Buffer.from("test", "utf8");
              const ack = Buffer.alloc(6 + 1 + 2 + ver.length);
              ack[0] = 1;
              ack[1] = 0x02;
              ack.writeUInt32LE(0, 2);
              ack[6] = 1; // tun_ready
              ack.writeUInt16LE(ver.length, 7);
              ver.copy(ack, 9);
              socket.write(wsFrameBinary(ack));
            } else if (msgType === 0x03 && payload.length >= 14) {
              // Ping -> Pong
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

      const m = req.url.match(/^\/i\/rw\.([^.]+)\.tok\/ws/);
      const inst = m?.[1] === "browser-alpha" ? instances.alpha : m?.[1] === "browser-beta" ? instances.beta : null;
      if (!inst) {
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

      inst.connectCount += 1;
      inst.running = true;
      inst.activeSockets.add(socket);

      attachWs(
        socket,
        (payload) => {
          if (payload.length < 10) return;
          const msgType = payload[3];
          const body = payload.subarray(10);
          if (msgType === 0x80) {
            // ClientHello -> emit HelloAck + TabList + PageMeta + SceneFrame
            const curTab = inst.tabs.find((t) => t.tab_id === inst.activeTabId) || inst.tabs[0];
            socket.write(wsFrameBinary(encodeHelloAck(inst.slug)));
            socket.write(wsFrameBinary(encodeTabList(inst.activeTabId, inst.tabs)));
            socket.write(wsFrameBinary(encodePageMeta(curTab.url, curTab.title)));
            socket.write(wsFrameBinary(encodeSceneFrame(inst.frameSeq++, inst.color)));
          } else if (msgType === 0x88) {
            // TabCreate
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
const origin = `http://127.0.0.1:${port}`;
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "browsish-e2e-home-"));
const cfgDir = path.join(tmpHome, "Library/Application Support/browsish");
fs.mkdirSync(cfgDir, { recursive: true });
fs.writeFileSync(
  path.join(cfgDir, "desktop.json"),
  JSON.stringify({
    last_remote_url: origin,
    recent_urls: [origin],
    cloud_sessions: {
      [origin]: {
        origin,
        client_id: "test-client",
        token_endpoint: `${origin}/token`,
        resource: `${origin}/mcp`,
        access_token: "test-token",
        refresh_token: null,
        expires_at_unix: Math.floor(Date.now() / 1000) + 3600,
        last_instance_slug: "browser-alpha",
      },
    },
  }),
);

let child;
let stderr = "";
try {
  console.log(`==> Mock cloud running on ${origin}`);
  child = spawn(APP_BIN, [origin], {
    env: { ...process.env, HOME: tmpHome, RUST_LOG: "browsish_desktop=info" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => (stderr += d.toString()));

  // Target our spawned test window specifically by PID via list-windows -> --window-id
  // so we never interfere with any already-running installed Browsish.app.
  const appName = "Browsish";
  const winId = await waitFor("spawned Browsish window", 10000, () => {
    const res = ad("list-windows", "--app", appName);
    if (!res.ok) return null;
    const hit = (res.data || []).find((w) => w.pid === child.pid);
    return hit ? hit.id : null;
  });
  console.log(`==> Attached to test window ${winId} (pid ${child.pid})`);
  const snap = () => ad("snapshot", "--window-id", winId);
  const snapMenu = () => {
    try {
      const m = ad("snapshot", "--window-id", winId, "--surface", "menu");
      if (m.ok && m.data?.tree) return m;
    } catch {}
    return snap();
  };

  // 1. Wait until Browser Alpha connects
  const s1 = await waitFor("Browser Alpha connected", 10000, () => {
    const res = snap();
    if (!res.ok) return null;
    const hit = findNode(res.data.tree, (n) => n.name === "● Browser Alpha" && n.role === "button");
    const tabsLoaded = findNode(res.data.tree, (n) => n.name === "Alpha Home");
    return hit && tabsLoaded ? res : null;
  });
  console.log("PASS [1/5]: Initial connection to Browser Alpha + tab list rendered");
  assert(instances.alpha.connectCount === 1, `expected alpha connectCount=1, got ${instances.alpha.connectCount}`);
  assert(instances.alpha.activeSockets.size === 1, "expected alpha socket active");

  // 2. Click Extensions menu (🧩) -> click "Manage Extensions…" -> verify chrome://extensions tab opens!
  const extBtn = findNode(s1.data.tree, (n) => n.name === "🧩");
  assert(extBtn, "Extensions menu button 🧩 not found");
  // Trigger menu click asynchronously since NSMenu runs modal loop, then click Manage Extensions in menu!
  const clickMenuProc = spawn("agent-desktop", ["click", extBtn.ref_id], { stdio: "ignore" });
  const manageItem = await waitFor("Manage Extensions menu item visible", 5000, () => {
    const res = snapMenu();
    if (!res.ok) return null;
    return findNode(res.data.tree, (n) => (n.name || "").includes("Manage Extensions"));
  });
  ad("click", manageItem.ref_id);
  await new Promise((r) => clickMenuProc.once("exit", r));

  await waitFor("chrome://extensions tab created", 5000, () => {
    return instances.alpha.createdUrls.includes("chrome://extensions");
  });
  await waitFor("Extensions tab visible in UI (proving wake_flag NOT deadlocked!)", 5000, () => {
    const res = snap();
    return res.ok && findNode(res.data.tree, (n) => n.name === "Extensions");
  });
  console.log("PASS [2/5]: Extensions menu -> Manage Extensions… opens chrome://extensions and wake_flag stays healthy");

  // 3. Switch to sleeping Browser Beta -> verify Alpha stays connected (0 disconnects!) and Beta connects!
  const s2 = snap();
  const betaRow = findNode(s2.data.tree, (n) => n.name === "Sleeping · click to wake" || n.name === "○ Browser Beta");
  assert(betaRow, "Browser Beta row not found");
  ad("click", betaRow.ref_id);

  await waitFor("Browser Beta connected", 8000, () => {
    const res = snap();
    return res.ok && findNode(res.data.tree, (n) => n.name === "Beta Docs");
  });
  assert(instances.alpha.activeSockets.size === 1, "Browser Alpha MUST stay connected when switching to Browser Beta!");
  assert(instances.beta.activeSockets.size === 1, "Browser Beta must be connected");
  console.log("PASS [3/5]: Switching to sleeping Browser Beta wakes Beta while keeping Browser Alpha connected");

  // 4. Rapidly switch back to Browser Alpha -> Beta -> Alpha -> verify ZERO reconnects & instant swap!
  for (const [targetHeader, expectedTab] of [
    ["● Browser Alpha", "Alpha Home"],
    ["● Browser Beta", "Beta Docs"],
    ["● Browser Alpha", "Alpha Home"],
  ]) {
    const cur = snap();
    const btn = findNode(cur.data.tree, (n) => n.name === targetHeader && n.role === "button");
    assert(btn, `Sidebar button ${targetHeader} not found`);
    // If multiple buttons share the name (status pill vs sidebar), pick the one inside the scrollarea!
    const scrollArea = findNode(cur.data.tree, (n) => n.role === "scrollarea");
    const sidebarBtn = findNode(scrollArea, (n) => n.name === targetHeader && n.role === "button") || btn;
    const t0 = Date.now();
    ad("click", sidebarBtn.ref_id);
    await waitFor(`${expectedTab} active`, 3000, () => {
      const res = snap();
      return res.ok && findNode(res.data.tree, (n) => n.name === expectedTab && (n.role === "statictext" || n.role === "button"));
    });
    const dt = Date.now() - t0;
    console.log(`  Switched to ${targetHeader} in ${dt}ms`);
  }
  assert(instances.alpha.connectCount === 1, `Alpha reconnected unexpectedly (${instances.alpha.connectCount})`);
  assert(instances.beta.connectCount === 1, `Beta reconnected unexpectedly (${instances.beta.connectCount})`);
  assert(instances.alpha.activeSockets.size === 1, "Alpha socket dropped during rapid switching");
  assert(instances.beta.activeSockets.size === 1, "Beta socket dropped during rapid switching");
  console.log("PASS [4/5]: Rapid multi-browser switching is instant with ZERO disconnects or reconnects!");

  // 5. Toggle "Use This Mac as Exit Node" -> verify tunnel connects to Alpha, then follows switch to Beta!
  const s5 = snap();
  const exitBtn = findNode(s5.data.tree, (n) => n.name === "Exit: Direct" && n.role === "button");
  assert(exitBtn, "Exit: Direct button not found");
  const clickExitMenu = spawn("agent-desktop", ["click", exitBtn.ref_id], { stdio: "ignore" });
  const toggleExitItem = await waitFor("Use This Mac as Exit Node menu item visible", 5000, () => {
    const res = snapMenu();
    if (!res.ok) return null;
    return findNode(res.data.tree, (n) => (n.name || "").includes("Use This Mac as Exit Node"));
  });
  ad("click", toggleExitItem.ref_id);
  await new Promise((r) => clickExitMenu.once("exit", r));

  await waitFor("Exit Node active on Browser Alpha", 5000, () => {
    const res = snap();
    const activeBtn = res.ok && findNode(res.data.tree, (n) => (n.name || "").startsWith("● Exit: This Mac"));
    return activeBtn && instances.alpha.exitNodeActiveSockets.size === 1 ? true : null;
  });

  // Switch to Beta -> exit node should cleanly move from Alpha -> Beta!
  const s6 = snap();
  const scrollArea6 = findNode(s6.data.tree, (n) => n.role === "scrollarea");
  const betaSidebarBtn = findNode(scrollArea6, (n) => n.name === "● Browser Beta" && n.role === "button");
  assert(betaSidebarBtn, "Beta sidebar button not found");
  ad("click", betaSidebarBtn.ref_id);
  await waitFor("Exit Node followed switch to Browser Beta", 5000, () => {
    return instances.beta.exitNodeActiveSockets.size === 1 && instances.alpha.exitNodeActiveSockets.size === 0;
  });
  console.log("PASS [5/5]: Local Mac Exit Node activates via menu and follows active browser switch cleanly!");
  console.log("\nALL DESKTOP E2E TESTS PASSED!");
} catch (err) {
  console.error("\n--- Browsish stderr ---\n" + stderr);
  throw err;
} finally {
  if (child && !child.killed) {
    child.kill("SIGTERM");
  }
  server.close();
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
