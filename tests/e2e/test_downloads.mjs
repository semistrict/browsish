#!/usr/bin/env node
// End-to-end verification of Browsish downloads against the full-Chrome runtime:
//  1. Same-tab <a download> emits exactly one DownloadReady and serves exact bytes.
//  2. Duplicate filenames keep distinct content (allowAndName, no overwrite).
//  3. target="_blank" downloads emit DownloadReady to the active whole-browser client.
//  4. blob: URL downloads emit DownloadReady and serve exact bytes.
//  5. Non-ASCII / Unicode filenames emit valid ASCII RFC 5987 Content-Disposition headers.
//  6. GET /api/downloads lists completed downloads newest-first.
//  7. Read-only and tab-link viewers do not receive DownloadReady or reach /api/downloads.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const binIdx = args.indexOf("--bin");
const binPath =
  binIdx !== -1 && args[binIdx + 1]
    ? path.resolve(args[binIdx + 1])
    : path.resolve("target/release/browsish-chrome/chrome");

assert.ok(fs.existsSync(binPath), `browsish binary not found: ${binPath}`);

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

function wrapBvs(kind, payload) {
  const out = new Uint8Array(10 + payload.length);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, 0x4256, true);
  out[2] = 1;
  out[3] = kind;
  dv.setUint32(6, payload.length, true);
  out.set(payload, 10);
  return out;
}

function encodeClientHello(w, h, dpr) {
  const p = new Uint8Array(14);
  const dv = new DataView(p.buffer);
  dv.setFloat32(0, w, true);
  dv.setFloat32(4, h, true);
  dv.setFloat32(8, dpr, true);
  dv.setUint16(12, 0, true);
  return wrapBvs(0x80, p);
}

function encodePointer(seq, kind, btn, x, y, mod = 0) {
  const p = new Uint8Array(19);
  const dv = new DataView(p.buffer);
  dv.setBigUint64(0, BigInt(seq), true);
  dv.setUint8(8, kind);
  dv.setUint8(9, btn);
  dv.setFloat32(10, x, true);
  dv.setFloat32(14, y, true);
  dv.setUint8(18, mod);
  return wrapBvs(0x83, p);
}

function decodeDownloadReady(buf) {
  if (buf.length < 14 || buf[3] !== 0x11) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let o = 10;
  const idLen = dv.getUint16(o, true);
  o += 2;
  const id = new TextDecoder().decode(buf.subarray(o, o + idLen));
  o += idLen;
  const fnLen = dv.getUint16(o, true);
  o += 2;
  const fn = new TextDecoder().decode(buf.subarray(o, o + fnLen));
  o += fnLen;
  const size = Number(dv.getBigUint64(o, true));
  return { id, fn, size };
}

async function waitFor(label, pred, timeoutMs = 15000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await pred();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const server = http.createServer((req, res) => {
  if (req.url === "/dl/one") {
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": 'attachment; filename="same.txt"',
    });
    res.end("payload-one\n");
    return;
  }
  if (req.url === "/dl/two") {
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": 'attachment; filename="same.txt"',
    });
    res.end("payload-two-different-length\n");
    return;
  }
  if (req.url === "/dl/blank") {
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": 'attachment; filename="from-blank.txt"',
    });
    res.end("blank-target-download\n");
    return;
  }
  if (req.url === "/dl/unicode") {
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition":
        "attachment; filename=\"resume.txt\"; filename*=UTF-8''r%C3%A9sum%C3%A9%202026%E2%80%AFPM.txt",
    });
    res.end("unicode-payload\n");
    return;
  }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><html><body style="margin:0;background:#fff">
    <a id="dl1" href="/dl/one" style="position:fixed;left:20px;top:20px;width:160px;height:40px;display:block;background:#1d4ed8;color:#fff">DL1</a>
    <a id="dl2" href="/dl/two" style="position:fixed;left:20px;top:70px;width:160px;height:40px;display:block;background:#047857;color:#fff">DL2</a>
    <a id="dl3" href="/dl/blank" target="_blank" style="position:fixed;left:20px;top:120px;width:160px;height:40px;display:block;background:#b91c1c;color:#fff">DL3 Blank</a>
    <button id="dl4" style="position:fixed;left:20px;top:170px;width:160px;height:40px">DL4 Blob</button>
    <a id="dl5" href="/dl/unicode" style="position:fixed;left:20px;top:220px;width:160px;height:40px;display:block;background:#6d28d9;color:#fff">DL5 Unicode</a>
    <script>
      document.getElementById("dl4").addEventListener("click", () => {
        const b = new Blob(["blob-download-ok\\n"], { type: "text/plain" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(b);
        a.download = "blob.txt";
        document.body.appendChild(a);
        a.click();
        a.remove();
      });
    </script>
  </body></html>`);
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const fixturePort = server.address().port;
const browsishPort = await freePort();
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "browsish-dl-e2e-"));

const proc = spawn(
  binPath,
  [
    "--listen",
    `127.0.0.1:${browsishPort}`,
    "--user-data-dir",
    userDataDir,
    "--start-url",
    `http://127.0.0.1:${fixturePort}/`,
    "--no-sandbox",
  ],
  { stdio: ["ignore", "pipe", "pipe"] },
);

let logs = "";
proc.stdout.on("data", (d) => (logs += d.toString()));
proc.stderr.on("data", (d) => (logs += d.toString()));

async function cleanup() {
  try {
    proc.kill("SIGTERM");
  } catch {}
  await new Promise((r) => {
    const t = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
      r();
    }, 3000);
    proc.once("exit", () => {
      clearTimeout(t);
      r();
    });
  });
  server.close();
  fs.rmSync(userDataDir, { recursive: true, force: true });
}

try {
  await waitFor("healthz", async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${browsishPort}/healthz`);
      return r.ok;
    } catch {
      return false;
    }
  });

  const ws = new WebSocket(`ws://127.0.0.1:${browsishPort}/ws`);
  ws.binaryType = "arraybuffer";
  await new Promise((r, rej) => {
    ws.addEventListener("open", r);
    ws.addEventListener("error", rej);
  });

  const received = [];
  ws.addEventListener("message", (ev) => {
    const dl = decodeDownloadReady(new Uint8Array(ev.data));
    if (dl) received.push(dl);
  });

  ws.send(encodeClientHello(1280, 800, 1));

  const tabsInfo = await waitFor("initial tab loaded", async () => {
    const r = await fetch(`http://127.0.0.1:${browsishPort}/api/tabs`);
    if (!r.ok) return null;
    const j = await r.json();
    if (j.tabs?.length > 0 && j.tabs[0].url.includes(String(fixturePort)) && !j.tabs[0].is_loading) {
      return j;
    }
    return null;
  });
  const bootId = tabsInfo.boot_id;
  const tabId = tabsInfo.tabs[0].tab_id;

  // Connect a read-only viewer and a tab-link viewer to verify neither gets DownloadReady.
  const roWs = new WebSocket(`ws://127.0.0.1:${browsishPort}/ws`, {
    headers: { "x-browsish-readonly": "1" },
  });
  roWs.binaryType = "arraybuffer";
  await new Promise((r) => roWs.addEventListener("open", r));
  const roReceived = [];
  roWs.addEventListener("message", (ev) => {
    const dl = decodeDownloadReady(new Uint8Array(ev.data));
    if (dl) roReceived.push(dl);
  });
  roWs.send(encodeClientHello(1280, 800, 1));

  const tabLinkWs = new WebSocket(`ws://127.0.0.1:${browsishPort}/ws`, {
    headers: { "x-browsish-tab": `${bootId}.${tabId}` },
  });
  tabLinkWs.binaryType = "arraybuffer";
  await new Promise((r) => tabLinkWs.addEventListener("open", r));
  const tabLinkReceived = [];
  tabLinkWs.addEventListener("message", (ev) => {
    const dl = decodeDownloadReady(new Uint8Array(ev.data));
    if (dl) tabLinkReceived.push(dl);
  });
  tabLinkWs.send(encodeClientHello(1280, 800, 1));

  await new Promise((r) => setTimeout(r, 400));

  let seq = 1;
  const click = (x, y) => {
    ws.send(encodePointer(seq++, 1, 0, x, y));
    ws.send(encodePointer(seq++, 2, 0, x, y));
  };

  // 1. First same.txt
  click(80, 40);
  await waitFor("dl1", () => received.length >= 1);
  // 2. Second same.txt (must NOT overwrite first!)
  click(80, 90);
  await waitFor("dl2", () => received.length >= 2);
  // 3. target="_blank" download
  click(80, 140);
  await waitFor("dl3 blank", () => received.length >= 3);
  // 4. blob: download
  click(80, 190);
  await waitFor("dl4 blob", () => received.length >= 4);
  // 5. Unicode filename
  click(80, 240);
  await waitFor("dl5 unicode", () => received.length >= 5);

  // Brief settle to ensure no duplicate DownloadReady events fire.
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(received.length, 5, `expected exactly 5 DownloadReady events, got ${JSON.stringify(received)}`);

  const [d1, d2, d3, d4, d5] = received;
  assert.equal(d1.fn, "same.txt");
  assert.equal(d2.fn, "same.txt");
  assert.notEqual(d1.id, d2.id, "duplicate filename downloads must have distinct IDs");
  assert.equal(d3.fn, "from-blank.txt");
  assert.equal(d4.fn, "blob.txt");
  assert.equal(d5.fn, "résumé 2026\u202fPM.txt");

  const fetchDl = async (d) => {
    const r = await fetch(`http://127.0.0.1:${browsishPort}/api/downloads/${encodeURIComponent(d.id)}`);
    assert.equal(r.status, 200, `expected 200 for ${d.fn} (${d.id})`);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    return { body: await r.text(), cd: r.headers.get("content-disposition") || "" };
  };

  const r1 = await fetchDl(d1);
  const r2 = await fetchDl(d2);
  const r3 = await fetchDl(d3);
  const r4 = await fetchDl(d4);
  const r5 = await fetchDl(d5);

  assert.equal(r1.body, "payload-one\n", "first same.txt must not be overwritten by second");
  assert.equal(r2.body, "payload-two-different-length\n");
  assert.equal(r3.body, "blank-target-download\n");
  assert.equal(r4.body, "blob-download-ok\n");
  assert.equal(r5.body, "unicode-payload\n");
  assert.ok(
    r5.cd.includes("filename*=UTF-8''r%C3%A9sum%C3%A9%202026%E2%80%AFPM.txt"),
    `expected RFC 5987 UTF-8 filename in Content-Disposition, got: ${r5.cd}`,
  );

  // 6. GET /api/downloads lists all 5 newest-first
  const listRes = await fetch(`http://127.0.0.1:${browsishPort}/api/downloads`);
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.downloads.length, 5);
  assert.equal(listJson.downloads[0].download_id, d5.id);
  assert.equal(listJson.downloads[4].download_id, d1.id);

  // 7. Read-only & tab-link isolation
  assert.equal(roReceived.length, 0, "read-only viewer must not receive DownloadReady");
  assert.equal(tabLinkReceived.length, 0, "tab-link viewer must not receive DownloadReady");
  const tlList = await fetch(`http://127.0.0.1:${browsishPort}/api/downloads`, {
    headers: { "x-browsish-tab": `${bootId}.${tabId}` },
  });
  assert.equal(tlList.status, 403);
  const tlGet = await fetch(`http://127.0.0.1:${browsishPort}/api/downloads/${d1.id}`, {
    headers: { "x-browsish-tab": `${bootId}.${tabId}` },
  });
  assert.equal(tlGet.status, 403);

  ws.close();
  roWs.close();
  tabLinkWs.close();
  console.log("[PASS] test_downloads: same-tab, duplicate-name, target=_blank, blob, unicode RFC5987, list API, and isolation");
} catch (err) {
  console.error("FAILURE:", err);
  console.error("--- browsish logs ---\n" + logs.slice(-4000));
  process.exitCode = 1;
} finally {
  await cleanup();
}
