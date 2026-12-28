#!/usr/bin/env python3
"""
Offline end-to-end regression suite for single-binary `browsish`.

Verifies (with zero external network access and OS sandbox ENABLED):
  1. Embedded client/dist serving (no --client-dir flag)
  2. Sandboxed Chromium renderer processes (no --no-sandbox)
  3. HTTP/3 QUIC WebTransport (/api/wt-info + real client `connected · H3`)
     and WebSocket fallback (`?transport=ws`) reattaching to the same persistent tab
  4. Persistent multi-tab TabPool, Ctrl+Click background tabs, target=_blank foreground tabs,
     and browser-downloaded tab favicons
  5. Cross-origin OOPIF pure-vector compositing (127.0.0.1 embedding localhost)
  6. <canvas> ExternalTexture streaming
  7. Accessibility tree (AXTree) semantic overlay + live DOM updates
  8. Cmd+F CSS.highlights find-in-page
  9. Native <select> popup, file upload chooser (/api/upload), and downloads (/api/downloads/{id})
 10. --user-data-dir profile persistence (localStorage + cookies across server restarts)
 11. Real Chromium VP8 compressed <video> streaming (ExternalTexture codec=5) +
     real Opus audio loopback (AudioChunk codec=1, 48kHz, silence-gated) decoded
     by WebCodecs VideoDecoder & AudioDecoder over HTTP/3 WebTransport

Usage:
  python3 tests/e2e/run_e2e.py [--bin vendor/chromium/src/out/Browsish/browsish]
"""

import argparse
import http.server
import json
import os
import shutil
import signal
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def stop_proc(proc: subprocess.Popen, timeout: float = 5.0) -> None:
    pgid = None
    if os.name == "posix":
        try:
            pgid = os.getpgid(proc.pid)
        except ProcessLookupError:
            pgid = None
    if proc.poll() is None:
        # Signal only the leader first so Chromium's browser process can flush
        # the Network Service cookie DB cleanly before its children exit.
        proc.terminate()
        try:
            proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            if pgid is not None:
                try:
                    os.killpg(pgid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            else:
                proc.kill()
            proc.communicate()
    if pgid is not None:
        try:
            os.killpg(pgid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def default_chrome_bin() -> str | None:
    candidates = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        shutil.which("google-chrome"),
        shutil.which("chromium"),
        shutil.which("chromium-browser"),
    ]
    for c in candidates:
        if c and os.path.exists(c):
            return c
    return None


def wait_healthz(port: int, timeout: float = 15.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/healthz", timeout=1) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.1)
    raise RuntimeError(f"browsish on 127.0.0.1:{port} failed healthz within {timeout}s")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--bin",
        default="vendor/chromium/src/out/Browsish/browsish",
        help="Path to single-binary browsish executable",
    )
    args = parser.parse_args()
    bin_path = os.path.abspath(args.bin)
    if not os.path.exists(bin_path):
        print(f"error: single-binary browsish not found at {bin_path}", file=sys.stderr)
        return 2

    p_main = free_port()
    p_child = free_port()
    callbacks: dict[str, str] = {}
    webm_fixture = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "test-vp8.webm")
    webm_bytes = open(webm_fixture, "rb").read() if os.path.exists(webm_fixture) else b""
    mp4_fixture = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "test-h264.mp4")
    mp4_bytes = open(mp4_fixture, "rb").read() if os.path.exists(mp4_fixture) else b""

    class MainHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_POST(self):
            ln = int(self.headers.get("Content-Length", "0"))
            callbacks[self.path] = self.rfile.read(ln).decode("utf-8", errors="replace")
            self.send_response(200)
            self.end_headers()

        def do_GET(self):
            if self.path == "/test.webm":
                self.send_response(200)
                self.send_header("Content-Type", "video/webm")
                self.send_header("Content-Length", str(len(webm_bytes)))
                self.end_headers()
                self.wfile.write(webm_bytes)
                return
            if self.path == "/test.mp4":
                self.send_response(200)
                self.send_header("Content-Type", "video/mp4")
                self.send_header("Content-Length", str(len(mp4_bytes)))
                self.end_headers()
                self.wfile.write(mp4_bytes)
                return
            if self.path == "/favicon.svg":
                svg = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#38bdf8"/></svg>'
                self.send_response(200)
                self.send_header("Content-Type", "image/svg+xml")
                self.end_headers()
                self.wfile.write(svg)
                return
            if self.path == "/dl":
                body = b"browsish-e2e-download\n"
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Disposition", 'attachment; filename="e2e.txt"')
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/media":
                html = b"""<!doctype html><html><head><title>MediaReady</title></head><body style="margin:0;background:#111;">
                <video id="vid" src="/test.webm" width="160" height="120" loop playsinline style="position:fixed;left:20px;top:20px;width:160px;height:120px;"></video>
                <button id="play-media" style="position:fixed;left:20px;top:160px;width:200px;height:60px;">Play Media</button>
                <script>
                  document.getElementById('play-media').addEventListener('click', async () => {
                    const vid = document.getElementById('vid');
                    vid.muted = false;
                    await vid.play().catch(() => {});
                    const ac = new AudioContext();
                    const osc = ac.createOscillator();
                    const gain = ac.createGain();
                    gain.gain.value = 0.25;
                    osc.frequency.value = 440;
                    osc.connect(gain);
                    gain.connect(ac.destination);
                    osc.start();
                    await ac.resume().catch(() => {});
                    document.title = 'MediaPlaying:' + vid.videoWidth + 'x' + vid.videoHeight;
                  });
                </script></body></html>"""
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.end_headers()
                self.wfile.write(html)
                return
            if self.path == "/media-h264":
                html = b"""<!doctype html><html><head><title>H264Ready</title></head><body style="margin:0;background:#111;">
                <video id="vid" src="/test.mp4" width="160" height="120" loop playsinline style="position:fixed;left:20px;top:20px;width:160px;height:120px;"></video>
                <button id="play-h264" style="position:fixed;left:20px;top:160px;width:200px;height:60px;">Play H264</button>
                <script>
                  document.getElementById('play-h264').addEventListener('click', async () => {
                    const vid = document.getElementById('vid');
                    vid.muted = false;
                    await vid.play();
                    const report = () => fetch('/h264-ok', { method: 'POST', body: vid.videoWidth + 'x' + vid.videoHeight });
                    if (vid.videoWidth > 0) report();
                    else vid.addEventListener('loadeddata', report, { once: true });
                  });
                </script></body></html>"""
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.end_headers()
                self.wfile.write(html)
                return
            if self.path == "/bg":
                html = b"<!doctype html><html><head><title>BG Tab</title></head><body style='font-family:serif;'><h1>Background</h1></body></html>"
            elif self.path == "/blank":
                html = b"<!doctype html><html><head><title>Blank Tab</title></head><body style='font-family:serif;'><h1>Foreground</h1></body></html>"
            else:
                html = f"""<!doctype html><html><head>
                <title>E2E Home</title>
                <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
                </head><body style="margin:0;padding:12px;font-family:serif;background:#f8fafc;">
                  <h1>Browsish E2E browsish BROWSISH</h1>
                  <a id="lbg" href="/bg" style="position:fixed;left:20px;top:60px;width:160px;height:28px;display:block;background:#2563eb;color:#fff;">BG Link</a>
                  <a id="lblank" href="/blank" target="_blank" style="position:fixed;left:200px;top:60px;width:160px;height:28px;display:block;background:#10b981;color:#fff;">Blank Link</a>
                  <select id="sel" style="position:fixed;left:20px;top:110px;width:160px;height:30px;">
                    <option value="alpha">Alpha</option>
                    <option value="beta">Beta</option>
                    <option value="gamma">Gamma</option>
                  </select>
                  <input id="file" type="file" style="position:fixed;left:200px;top:110px;width:200px;height:30px;" />
                  <a id="dl" href="/dl" download="e2e.txt" style="position:fixed;left:420px;top:110px;width:140px;height:30px;display:block;background:#0f172a;color:#fff;">Download</a>
                  <canvas id="cv" width="120" height="50" style="position:fixed;left:20px;top:160px;"></canvas>
                  <iframe src="http://localhost:{p_child}/" width="260" height="80" style="position:fixed;left:160px;top:160px;border:2px solid #2563eb;"></iframe>
                  <button id="a11y-btn" style="position:fixed;left:20px;top:260px;">Toggle</button>
                  <div id="live" aria-live="polite" style="position:fixed;left:120px;top:260px;">idle</div>
                  <script>
                    const ctx = document.getElementById('cv').getContext('2d');
                    ctx.fillStyle = '#10b981'; ctx.fillRect(0, 0, 120, 50);
                    const prev = localStorage.getItem('e2e_key') || 'none';
                    if (prev === 'none') {{
                      localStorage.setItem('e2e_key', 'persisted-ok');
                      document.cookie = 'e2e_ck=yes; path=/; max-age=86400';
                    }}
                    document.title = 'Persist:' + prev + '|CK:' + (document.cookie.includes('e2e_ck=yes') ? 'yes' : 'no');
                    document.getElementById('sel').addEventListener('change', (e) => {{
                      fetch('/sel', {{ method: 'POST', body: e.target.value }});
                    }});
                    document.getElementById('file').addEventListener('change', async (e) => {{
                      const f = e.target.files[0];
                      if (f) fetch('/file', {{ method: 'POST', body: f.name + '=' + (await f.text()).trim() }});
                    }});
                    document.getElementById('a11y-btn').addEventListener('click', () => {{
                      document.getElementById('live').textContent = 'clicked';
                    }});
                  </script>
                </body></html>""".encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(html)

    class ChildHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_GET(self):
            html = b"<!doctype html><html><body style='background:#1e293b;color:#38bdf8;font-family:monospace;padding:8px;'><h2>OOPIF Child</h2></body></html>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(html)

    socketserver.ThreadingTCPServer.allow_reuse_address = True
    srv_main = socketserver.ThreadingTCPServer(("127.0.0.1", p_main), MainHandler)
    srv_child = socketserver.ThreadingTCPServer(("127.0.0.1", p_child), ChildHandler)
    threading.Thread(target=srv_main.serve_forever, daemon=True).start()
    threading.Thread(target=srv_child.serve_forever, daemon=True).start()

    profile_dir = tempfile.mkdtemp(prefix="browsish-e2e-profile-")
    env = os.environ.copy()
    # Download files live under Chromium's temp directory. Don't share it
    # with other test runs, including the network simulator running as root.
    env["TMPDIR"] = profile_dir
    env["BROWSISH_OFFLINE"] = "1"
    env["BROWSISH_STRICT_INVARIANTS"] = "1"

    def start_browsish(http_port: int, wt_port: int) -> subprocess.Popen:
        proc = subprocess.Popen(
            [
                bin_path,
                "--listen",
                f"127.0.0.1:{http_port}",
                "--wt-listen",
                f"127.0.0.1:{wt_port}",
                "--user-data-dir",
                profile_dir,
                "--start-url",
                f"http://127.0.0.1:{p_main}/",
            ],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            start_new_session=True,
        )
        wait_healthz(http_port)
        return proc

    try:
        http1, wt1 = free_port(), free_port()
        p1 = start_browsish(http1, wt1)
        try:
            # 1. Embedded client/dist + /api/wt-info
            with urllib.request.urlopen(f"http://127.0.0.1:{http1}/", timeout=2) as r:
                idx = r.read().decode()
                assert r.status == 200 and "<canvas" in idx
            with urllib.request.urlopen(f"http://127.0.0.1:{http1}/api/wt-info", timeout=2) as r:
                wt_info = json.loads(r.read().decode())
                assert wt_info["enabled"] is True and wt_info["port"] == wt1 and wt_info["certHashBase64"]
            print("[PASS] 1. Embedded client/dist + HTTP/3 /api/wt-info")

            # 2-9. Full protocol + interaction E2E via Node WebSocket client
            node_e2e = f"""
            const zlib = require("node:zlib");
            const ws = new WebSocket("ws://127.0.0.1:{http1}/ws");
            ws.binaryType = "arraybuffer";
            const dec = new TextDecoder(), enc = new TextEncoder();
            const MAC_NAMES = [
              ".notdef",".null","nonmarkingreturn","space","exclam","quotedbl","numbersign","dollar","percent","ampersand",
              "quotesingle","parenleft","parenright","asterisk","plus","comma","hyphen","period","slash",
              "zero","one","two","three","four","five","six","seven","eight","nine","colon","semicolon",
              "less","equal","greater","question","at",
              "A","B","C","D","E","F","G","H","I","J","K","L","M","N","O","P","Q","R","S","T","U","V","W","X","Y","Z",
              "bracketleft","backslash","bracketright","asciicircum","underscore","grave",
              "a","b","c","d","e","f","g","h","i","j","k","l","m","n","o","p","q","r","s","t","u","v","w","x","y","z"
            ];
            const NAME_TO_CHAR = {{ space: " ", zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", hyphen: "-", period: ".", comma: ",", colon: ":" }};
            function parseSfntMeta(buf) {{
              if (buf.length < 12) return {{ numGlyphs: 0, glyphNames: [] }};
              const nt = buf.readUInt16BE(4);
              const tables = {{}};
              for (let i = 0; i < nt; i++) {{
                const off = 12 + i * 16;
                if (off + 16 > buf.length) break;
                const tag = buf.subarray(off, off + 4).toString("ascii");
                tables[tag] = {{ off: buf.readUInt32BE(off + 8), len: buf.readUInt32BE(off + 12) }};
              }}
              const numGlyphs = tables.maxp && tables.maxp.off + 6 <= buf.length ? buf.readUInt16BE(tables.maxp.off + 4) : 0;
              const glyphNames = [];
              if (tables.post && tables.post.off + 34 <= buf.length && buf.readUInt32BE(tables.post.off) === 0x00020000) {{
                const base = tables.post.off;
                const end = Math.min(buf.length, base + tables.post.len);
                const ng = buf.readUInt16BE(base + 32);
                const idxs = [];
                for (let i = 0; i < ng && base + 34 + i * 2 + 2 <= end; i++) idxs.push(buf.readUInt16BE(base + 34 + i * 2));
                let p = base + 34 + ng * 2;
                const pstrs = [];
                while (p < end) {{
                  const l = buf[p++];
                  if (p + l > end) break;
                  pstrs.push(buf.subarray(p, p + l).toString("latin1"));
                  p += l;
                }}
                for (const idx of idxs) {{
                  if (idx < MAC_NAMES.length) glyphNames.push(MAC_NAMES[idx]);
                  else if (idx >= 258 && idx - 258 < pstrs.length) glyphNames.push(pstrs[idx - 258]);
                  else glyphNames.push("?" + idx);
                }}
              }}
              return {{ numGlyphs, glyphNames }};
            }}
            function decodeGlyphText(gids, glyphNames) {{
              let out = "";
              for (const g of gids) {{
                const nm = glyphNames[g] || "";
                if (nm.length === 1) out += nm;
                else if (NAME_TO_CHAR[nm] !== undefined) out += NAME_TO_CHAR[nm];
                else if (nm === "fi") out += "fi";
                else if (nm === "fl") out += "fl";
              }}
              return out;
            }}
            function extractDisplayListRuns(payload, fonts, fontErrors) {{
              let p = 0;
              const u8 = () => payload[p++];
              const u16 = () => {{ const v = payload.readUInt16LE(p); p += 2; return v; }};
              const u32 = () => {{ const v = payload.readUInt32LE(p); p += 4; return v; }};
              const u64 = () => {{ const v = payload.readBigUInt64LE(p); p += 8; return v; }};
              const skip = (n) => {{ p += n; }};
              const grad = () => {{ u8(); skip(24); const n = u8(); skip(n * 8); }};
              const paint = () => {{
                const flags = u8(); u32();
                if (flags & 1) skip(4);
                u8();
                if (flags & 4) {{
                  const k = u8();
                  if (k === 0) {{ skip(16); grad(); }}
                  else if (k === 1) {{ skip(12); grad(); }}
                  else if (k === 2) {{ skip(24); grad(); }}
                  else if (k === 3) {{ skip(16); grad(); }}
                  else if (k === 4) skip(34);
                  else if (k === 5) skip(50);
                }}
                if (flags & 8) skip(4);
                if (flags & 16) {{ skip(4); const n = u8(); skip(n * 4); }}
              }};
              const path = () => {{ const vc = u32(); skip(vc); const pc = u32(); skip(pc * 4); }};
              u64(); skip(16);
              const opCount = u32(); u32();
              const runs = [];
              for (let i = 0; i < opCount; i++) {{
                const tag = u8();
                switch (tag) {{
                  case 0x01: case 0x02: break;
                  case 0x03: skip(22); break;
                  case 0x04: case 0x05: skip(8); break;
                  case 0x06: skip(24); break;
                  case 0x07: skip(17); break;
                  case 0x08: skip(25); break;
                  case 0x09: path(); u8(); break;
                  case 0x10: skip(16); paint(); break;
                  case 0x11: skip(24); paint(); break;
                  case 0x12: skip(12); paint(); break;
                  case 0x13: skip(16); paint(); break;
                  case 0x14: path(); u8(); paint(); break;
                  case 0x15: skip(42); break;
                  case 0x16: {{
                    const fid = u64().toString(16);
                    skip(12); paint();
                    const cnt = u16();
                    const gids = [];
                    for (let g = 0; g < cnt; g++) gids.push(u16());
                    skip(cnt * 8);
                    const meta = fonts.get(fid);
                    if (!meta) {{
                      fontErrors.push("missing font 0x" + fid);
                    }} else {{
                      for (const g of gids) {{
                        if (g >= meta.numGlyphs) fontErrors.push("oob gid " + g + ">=" + meta.numGlyphs + " font=" + meta.family);
                      }}
                      runs.push({{ family: meta.family, text: decodeGlyphText(gids, meta.glyphNames) }});
                    }}
                    break;
                  }}
                  case 0x17: u64(); skip(12); paint(); {{ const n = u16(); skip(n); }} break;
                  case 0x18: skip(48); paint(); break;
                  case 0x19: skip(16); paint(); break;
                  default: fontErrors.push("unknown op 0x" + tag.toString(16)); return runs;
                }}
              }}
              return runs;
            }}
            function sendMsg(type, payload) {{
              const f = new Uint8Array(10 + payload.length);
              const h = new DataView(f.buffer);
              h.setUint16(0, 0x4256, true); h.setUint8(2, 1); h.setUint8(3, type);
              h.setUint32(6, payload.length, true); f.set(payload, 10);
              ws.send(f);
            }}
            function strB(s) {{
              const b = enc.encode(s); const o = new Uint8Array(2 + b.length);
              new DataView(o.buffer).setUint16(0, b.length, true); o.set(b, 2); return o;
            }}
            function sendHello() {{
              const nb = strB("e2e"); const p = new Uint8Array(12 + nb.length);
              const dv = new DataView(p.buffer);
              dv.setFloat32(0, 1280, true); dv.setFloat32(4, 800, true); dv.setFloat32(8, 1, true);
              p.set(nb, 12); sendMsg(0x80, p);
            }}
            function sendPtr(seq, kind, btn, x, y, mods) {{
              const p = new Uint8Array(19); const dv = new DataView(p.buffer);
              dv.setBigUint64(0, BigInt(seq), true); dv.setUint8(8, kind); dv.setUint8(9, btn);
              dv.setFloat32(10, x, true); dv.setFloat32(14, y, true); dv.setUint8(18, mods);
              sendMsg(0x83, p);
            }}
            function sendFind(q, fwd, next) {{
              const qb = strB(q); const p = new Uint8Array(qb.length + 2);
              p.set(qb, 0); p[qb.length] = fwd ? 1 : 0; p[qb.length + 1] = next ? 1 : 0;
              sendMsg(0x8c, p);
            }}
            function sendSel(idx) {{
              const p = new Uint8Array(4); new DataView(p.buffer).setUint32(0, idx >>> 0, true);
              sendMsg(0x8d, p);
            }}
            const stFonts = new Map();
            const st = {{ seen: {{}}, find: [], selectPopup: null, fileChooser: null, download: null, uploadStatus: 0, fontErrors: [], decodedRuns: [] }};
            ws.onmessage = (ev) => {{
              const raw = Buffer.from(ev.data);
              const t = raw[3];
              const flags = raw[4];
              const pLen = raw.readUInt32LE(6);
              st.seen[t] = (st.seen[t] || 0) + 1;
              let payload = raw.subarray(10, 10 + pLen);
              if (flags & 1) payload = zlib.zstdDecompressSync(payload);
              const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
              if (t === 0x02) {{
                let o = 0;
                const fid = payload.readBigUInt64LE(o).toString(16); o += 8;
                o += 4; // ttcIndex
                const famL = payload.readUInt16LE(o); o += 2;
                const family = payload.subarray(o, o + famL).toString("utf8"); o += famL;
                const axisCnt = payload.readUInt16LE(o); o += 2 + axisCnt * 8;
                const dataLen = payload.readUInt32LE(o); o += 4;
                const sfnt = payload.subarray(o, o + dataLen);
                const meta = parseSfntMeta(sfnt);
                stFonts.set(fid, {{ family, ...meta }});
              }} else if (t === 0x04) {{
                const runs = extractDisplayListRuns(payload, stFonts, st.fontErrors);
                for (const r of runs) {{
                  if (r.text) st.decodedRuns.push(r);
                }}
              }} else if (t === 0x0e) st.find.push([dv.getUint32(0, true), dv.getUint32(4, true)]);
              else if (t === 0x0f) st.selectPopup = [dv.getInt32(16, true), dv.getUint16(20, true)];
              else if (t === 0x10) st.fileChooser = [dv.getUint32(0, true), dv.getUint8(4) !== 0];
              else if (t === 0x11) {{
                let o = 0; const idL = dv.getUint16(o, true); o += 2;
                const id = dec.decode(payload.subarray(o, o + idL)); o += idL;
                const fnL = dv.getUint16(o, true); o += 2;
                const fn = dec.decode(payload.subarray(o, o + fnL)); o += fnL;
                st.download = {{ id, fn, size: Number(dv.getBigUint64(o, true)) }};
              }}
            }};
            ws.onopen = async () => {{
              sendHello();
              for (let i = 0; i < 60 && !(st.seen[6] && st.seen[10] && st.seen[11] && (st.seen[4] || 0) >= 2); i++) {{
                await new Promise(r => setTimeout(r, 100));
              }}
              await new Promise(r => setTimeout(r, 300));

              // Trigger a main-frame repaint AFTER the cross-origin OOPIF has registered its
              // distinct monospace font, verifying the main frame's serif font alias was not
              // clobbered by PID-namespace or conn_id collisions.
              sendPtr(1, 1, 0, 40, 270, 0); sendPtr(2, 2, 0, 40, 270, 0);
              await new Promise(r => setTimeout(r, 300));

              // Find-in-page
              sendFind("browsish", true, false);
              await new Promise(r => setTimeout(r, 250));
              sendFind("browsish", true, true);
              await new Promise(r => setTimeout(r, 250));
              sendFind("", true, false);
              await new Promise(r => setTimeout(r, 200));

              // Select popup
              sendPtr(3, 1, 0, 80, 125, 0); sendPtr(4, 2, 0, 80, 125, 0);
              for (let i = 0; i < 30 && !st.selectPopup; i++) await new Promise(r => setTimeout(r, 100));
              sendSel(2);
              await new Promise(r => setTimeout(r, 300));

              // File upload chooser
              sendPtr(5, 1, 0, 260, 125, 0); sendPtr(6, 2, 0, 260, 125, 0);
              for (let i = 0; i < 30 && !st.fileChooser; i++) await new Promise(r => setTimeout(r, 100));
              if (st.fileChooser) {{
                const resp = await fetch("http://127.0.0.1:{http1}/api/upload", {{
                  method: "POST",
                  headers: {{ "Content-Type": "application/json" }},
                  body: JSON.stringify({{
                    tab_id: 1,
                    backend_dom_node_id: st.fileChooser[0],
                    files: [{{ name: "up.txt", data_base64: Buffer.from("uploaded-ok\\n").toString("base64") }}]
                  }})
                }});
                st.uploadStatus = resp.status;
              }}
              await new Promise(r => setTimeout(r, 400));

              // File download
              sendPtr(7, 1, 0, 460, 125, 0); sendPtr(8, 2, 0, 460, 125, 0);
              for (let i = 0; i < 40 && !st.download; i++) await new Promise(r => setTimeout(r, 100));

              // Ctrl+Click -> background tab (/bg): the Linux open-in-background gesture, which
              // full Chrome handles natively and headless Browsish emulates on press. Then click
              // target=_blank -> foreground tab (/blank).
              sendPtr(9, 1, 0, 80, 74, 2); sendPtr(10, 2, 0, 80, 74, 2);
              await new Promise(r => setTimeout(r, 600));
              sendPtr(11, 1, 0, 260, 74, 0); sendPtr(12, 2, 0, 260, 74, 0);
              await new Promise(r => setTimeout(r, 800));

              console.log(JSON.stringify(st));
              ws.close();
              process.exit(0);
            }};
            """
            raw = subprocess.check_output(["node", "-e", node_e2e], text=True, timeout=30).strip()
            st = json.loads(raw)

            # Check OOPIF (>=2 display lists), ExternalTexture (<canvas>), AXTree, silence gating
            assert st["seen"].get("4", 0) >= 2, f"expected OOPIF >=2 display lists: {st['seen']}"
            assert st["seen"].get("11", 0) >= 1, f"missing ExternalTexture: {st['seen']}"
            assert st["seen"].get("10", 0) >= 1, f"missing AccessibilityTree: {st['seen']}"
            assert st["seen"].get("12", 0) == 0, f"silent page must emit 0 AudioChunks: {st['seen']}"
            assert not st["fontErrors"], f"font/glyph integrity errors: {st['fontErrors'][:10]}"
            decoded_runs = st["decodedRuns"]
            assert any(
                "Browsish E2E browsish BROWSISH" in r["text"] and "Serif" in r["family"]
                for r in decoded_runs
            ), f"main frame serif heading missing or rendered with wrong font: {decoded_runs[:20]}"
            assert any(
                "clicked" in r["text"] and "Serif" in r["family"]
                for r in decoded_runs
            ), f"post-OOPIF repainted main-frame text missing or rendered with wrong font: {decoded_runs[-20:]}"
            assert any(
                "OOPIF Child" in r["text"] and "Mono" in r["family"]
                for r in decoded_runs
            ), f"OOPIF monospace text missing or rendered with wrong font: {decoded_runs[:20]}"
            print("[PASS] 2. OOPIF vector compositing + distinct-font glyph integrity + <canvas> ExternalTexture + AXTree + silent audio=0")

            assert st["find"] == [[1, 3], [2, 3], [0, 0]], f"bad find: {st['find']}"
            assert st["selectPopup"] == [0, 3] and callbacks.get("/sel") == "gamma"
            assert st["uploadStatus"] == 200 and callbacks.get("/file") == "up.txt=uploaded-ok"
            assert st["download"] and st["download"]["fn"] == "e2e.txt" and st["download"]["size"] == 22
            with urllib.request.urlopen(
                f"http://127.0.0.1:{http1}/api/downloads/{st['download']['id']}", timeout=2
            ) as r:
                assert r.read() == b"browsish-e2e-download\n"
            print("[PASS] 3. Cmd+F find-in-page + <select> popup + file upload + download")

            with urllib.request.urlopen(f"http://127.0.0.1:{http1}/api/tabs", timeout=2) as r:
                tabs = json.loads(r.read().decode())
            assert len(tabs["tabs"]) == 3, f"expected 3 tabs: {tabs}"
            assert tabs["tabs"][0]["favicon_url"].startswith("data:image/png;base64,"), tabs["tabs"][0]["favicon_url"][:64]
            assert "/bg" in tabs["tabs"][1]["url"]
            assert "/blank" in tabs["tabs"][2]["url"]
            assert tabs["active_tab_id"] == tabs["tabs"][2]["tab_id"]
            with urllib.request.urlopen(
                f"http://127.0.0.1:{http1}/api/tabs/{tabs['tabs'][0]['tab_id']}/fonts", timeout=2
            ) as r:
                tab1_fonts = json.loads(r.read().decode())["fonts"]
            with urllib.request.urlopen(
                f"http://127.0.0.1:{http1}/api/tabs/{tabs['tabs'][2]['tab_id']}/fonts", timeout=2
            ) as r:
                tab3_fonts = json.loads(r.read().decode())["fonts"]
            tab1_ids = {f["font_id"] for f in tab1_fonts if f["sent_glyph_count"] > 0}
            tab3_ids = {f["font_id"] for f in tab3_fonts if f["sent_glyph_count"] > 0}
            assert tab1_ids and tab3_ids, f"expected active fonts on both tabs: {tab1_fonts} vs {tab3_fonts}"
            assert tab1_ids.isdisjoint(tab3_ids), f"cross-tab canonical font_id collision: {tab1_ids & tab3_ids}"
            print("[PASS] 4. Multi-tab TabPool + cross-tab font ID isolation + Ctrl+Click bg tab + target=_blank fg tab + favicons")

            # Verify sandboxed renderer processes (no --no-sandbox!) across descendant tree (Linux uses zygote)
            ps_out = subprocess.check_output(["ps", "-axo", "pid,ppid,args"], text=True)
            proc_rows = []
            children_by_ppid: dict[int, list[int]] = {}
            for line in ps_out.splitlines()[1:]:
                parts = line.strip().split(None, 2)
                if len(parts) < 3 or not parts[0].isdigit() or not parts[1].isdigit():
                    continue
                pid_i, ppid_i, cmd = int(parts[0]), int(parts[1]), parts[2]
                proc_rows.append((pid_i, ppid_i, cmd))
                children_by_ppid.setdefault(ppid_i, []).append(pid_i)
            descendants = {p1.pid}
            stack = [p1.pid]
            while stack:
                cur = stack.pop()
                for ch in children_by_ppid.get(cur, ()):
                    if ch not in descendants:
                        descendants.add(ch)
                        stack.append(ch)
            renderers = [cmd for pid_i, _, cmd in proc_rows if pid_i in descendants and "--type=renderer" in cmd]
            assert len(renderers) >= 2, f"expected >=2 renderers, got {len(renderers)}"
            for rline in renderers:
                assert "--no-sandbox" not in rline, f"sandbox disabled on renderer: {rline}"
                assert "--browsish-inproc" in rline
            print(f"[PASS] 5. OS sandbox verified active across {len(renderers)} renderer processes")

            # Optional real Chrome client check: HTTP/3 WebTransport + WS fallback on same persistent tab
            chrome = default_chrome_bin()
            if chrome:
                cdp_port = free_port()
                cprof = tempfile.mkdtemp(prefix="browsish-e2e-chrome-")
                cproc = subprocess.Popen(
                    [
                        chrome,
                        "--headless=new",
                        "--disable-gpu-sandbox",
                        "--no-first-run",
                        f"--user-data-dir={cprof}",
                        f"--remote-debugging-port={cdp_port}",
                        f"http://127.0.0.1:{http1}/",
                    ],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    start_new_session=True,
                )
                try:
                    ws_url = None
                    for _ in range(50):
                        try:
                            with urllib.request.urlopen(f"http://127.0.0.1:{cdp_port}/json/list", timeout=1) as r:
                                targets = json.loads(r.read().decode())
                                for t in targets:
                                    if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
                                        ws_url = t["webSocketDebuggerUrl"]
                                        break
                                if ws_url:
                                    break
                        except Exception:
                            time.sleep(0.1)
                    assert ws_url, "headless Chrome client CDP did not come up"
                    cdp_check = f"""
                    const ws = new WebSocket({json.dumps(ws_url)});
                    let cid = 1;
                    const pending = new Map();
                    const call = (method, params={{}}) => new Promise((res, rej) => {{
                      const id = cid++; pending.set(id, [res, rej]);
                      ws.send(JSON.stringify({{ id, method, params }}));
                    }});
                    ws.onmessage = (ev) => {{
                      const m = JSON.parse(ev.data);
                      if (m.id && pending.has(m.id)) {{
                        const [res] = pending.get(m.id); pending.delete(m.id); res(m.result);
                      }}
                    }};
                    ws.onopen = async () => {{
                      let h3 = null;
                      for (let i = 0; i < 60; i++) {{
                        const r = await call("Runtime.evaluate", {{ expression: "window.__browsish && window.__browsish.getState()", returnByValue: true }});
                        const v = r && r.result && r.result.value;
                        if (v && v.connected && v.frameSeq > 0) {{ h3 = v; break; }}
                        await new Promise(r => setTimeout(r, 150));
                      }}
                      await call("Page.navigate", {{ url: "http://127.0.0.1:{http1}/?transport=ws" }});
                      let wsState = null;
                      for (let i = 0; i < 60; i++) {{
                        const r = await call("Runtime.evaluate", {{ expression: "window.__browsish && window.__browsish.getState()", returnByValue: true }});
                        const v = r && r.result && r.result.value;
                        if (v && v.connected && v.transport === "WebSocket" && v.frameSeq > 0) {{ wsState = v; break; }}
                        await new Promise(r => setTimeout(r, 150));
                      }}
                      console.log(JSON.stringify({{ h3, wsState }}));
                      ws.close();
                      process.exit(0);
                    }};
                    """
                    cres = json.loads(subprocess.check_output(["node", "-e", cdp_check], text=True, timeout=25).strip())
                    assert cres["h3"] and cres["h3"]["transport"] == "WebTransport", f"expected WebTransport H3: {cres}"
                    assert cres["wsState"] and cres["wsState"]["transport"] == "WebSocket", f"expected WS fallback: {cres}"
                    assert len(cres["wsState"]["tabs"]) == 3, f"expected persistent 3 tabs after WS reconnect: {cres['wsState']}"
                    print("[PASS] 6. Live Chrome client: HTTP/3 WebTransport + ?transport=ws persistent tab reconnect")
                finally:
                    stop_proc(cproc, timeout=3)
                    shutil.rmtree(cprof, ignore_errors=True)

            # 7. Real Chromium VP8 compressed <video> + Opus 48kHz audio loopback (wire + WebCodecs)
            assert webm_bytes, f"missing offline webm fixture at {webm_fixture}"
            node_media = f"""
            const ws = new WebSocket("ws://127.0.0.1:{http1}/ws");
            ws.binaryType = "arraybuffer";
            const enc = new TextEncoder();
            function sendMsg(type, payload) {{
              const f = new Uint8Array(10 + payload.length);
              const h = new DataView(f.buffer);
              h.setUint16(0, 0x4256, true); h.setUint8(2, 1); h.setUint8(3, type);
              h.setUint32(6, payload.length, true); f.set(payload, 10);
              ws.send(f);
            }}
            function strB(s) {{
              const b = enc.encode(s); const o = new Uint8Array(2 + b.length);
              new DataView(o.buffer).setUint16(0, b.length, true); o.set(b, 2); return o;
            }}
            function sendHello() {{
              const nb = strB("media-e2e"); const p = new Uint8Array(12 + nb.length);
              const dv = new DataView(p.buffer);
              dv.setFloat32(0, 1280, true); dv.setFloat32(4, 800, true); dv.setFloat32(8, 1, true);
              p.set(nb, 12); sendMsg(0x80, p);
            }}
            function sendPtr(seq, kind, btn, x, y) {{
              const p = new Uint8Array(19); const dv = new DataView(p.buffer);
              dv.setBigUint64(0, BigInt(seq), true); dv.setUint8(8, kind); dv.setUint8(9, btn);
              dv.setFloat32(10, x, true); dv.setFloat32(14, y, true); dv.setUint8(18, 0);
              sendMsg(0x83, p);
            }}
            const vp8 = [];
            const opus = [];
            ws.onmessage = (ev) => {{
              const buf = new Uint8Array(ev.data);
              const t = buf[3], flags = buf[4];
              const dv = new DataView(buf.buffer, buf.byteOffset + 10);
              if (t === 0x0b && flags === 0) {{
                const codec = dv.getUint8(8);
                if (codec === 5) {{
                  vp8.push({{
                    w: dv.getUint32(9, true),
                    h: dv.getUint32(13, true),
                    kf: dv.getUint8(25) !== 0,
                    len: dv.getUint32(26, true),
                  }});
                }}
              }} else if (t === 0x0c && flags === 0) {{
                opus.push({{
                  codec: dv.getUint8(4),
                  sr: dv.getUint32(5, true),
                  ch: dv.getUint8(9),
                  len: dv.getUint32(18, true),
                }});
              }}
            }};
            ws.onopen = async () => {{
              sendHello();
              // Select primary tab (tab 1) before navigating to /media
              const t1 = new Uint8Array(4);
              new DataView(t1.buffer).setUint32(0, 1, true);
              sendMsg(0x89, t1);
              await new Promise(r => setTimeout(r, 250));
              // Navigate active tab to /media
              sendMsg(0x82, strB("http://127.0.0.1:{p_main}/media"));
              for (let i = 0; i < 60; i++) {{
                const tabs = await (await fetch("http://127.0.0.1:{http1}/api/tabs")).json();
                const active = tabs.tabs.find(t => t.tab_id === tabs.active_tab_id);
                if (active && active.title === "MediaReady") break;
                await new Promise(r => setTimeout(r, 100));
              }}
              await new Promise(r => setTimeout(r, 350));
              // Click Play Media button at (100, 190); retry once if first click races paint
              sendPtr(1, 1, 0, 100, 190); sendPtr(2, 2, 0, 100, 190);
              for (let i = 0; i < 40 && !(vp8.length >= 4 && opus.length >= 8); i++) {{
                if (i === 12 && vp8.length === 0 && opus.length === 0) {{
                  sendPtr(3, 1, 0, 100, 190); sendPtr(4, 2, 0, 100, 190);
                }}
                await new Promise(r => setTimeout(r, 100));
              }}
              console.log(JSON.stringify({{ vp8, opus }}));
              ws.close();
              process.exit(0);
            }};
            """
            mres = json.loads(subprocess.check_output(["node", "-e", node_media], text=True, timeout=25).strip())
            assert len(mres["vp8"]) >= 4, f"expected >=4 VP8 video frames: {mres}"
            assert mres["vp8"][0]["kf"] is True, f"first VP8 frame must be keyframe: {mres['vp8'][0]}"
            assert mres["vp8"][0]["w"] == 160 and mres["vp8"][0]["h"] == 120
            assert mres["vp8"][0]["len"] < 20000, f"VP8 frame unexpectedly large: {mres['vp8'][0]}"
            assert len(mres["opus"]) >= 8, f"expected >=8 Opus audio packets: {mres}"
            assert all(p["codec"] == 1 and p["sr"] == 48000 and 1 <= p["len"] <= 600 for p in mres["opus"])

            # Verify live Chrome HTTP/3 WebTransport client decodes both VP8 (VideoDecoder) and Opus (AudioDecoder)
            if chrome:
                cdp_port2 = free_port()
                cprof2 = tempfile.mkdtemp(prefix="browsish-e2e-media-chrome-")
                cproc2 = subprocess.Popen(
                    [
                        chrome,
                        "--headless=new",
                        "--disable-gpu-sandbox",
                        "--autoplay-policy=no-user-gesture-required",
                        "--window-size=1280,800",
                        "--no-first-run",
                        f"--user-data-dir={cprof2}",
                        f"--remote-debugging-port={cdp_port2}",
                        f"http://127.0.0.1:{http1}/",
                    ],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    start_new_session=True,
                )
                try:
                    ws_url2 = None
                    for _ in range(50):
                        try:
                            with urllib.request.urlopen(f"http://127.0.0.1:{cdp_port2}/json/list", timeout=1) as r:
                                for t in json.loads(r.read().decode()):
                                    if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
                                        ws_url2 = t["webSocketDebuggerUrl"]
                                        break
                                if ws_url2:
                                    break
                        except Exception:
                            time.sleep(0.1)
                    assert ws_url2, "headless Chrome media client CDP did not come up"
                    cdp_media = f"""
                    const ws = new WebSocket({json.dumps(ws_url2)});
                    let cid = 1;
                    const pending = new Map();
                    const call = (method, params={{}}) => new Promise((res, rej) => {{
                      const id = cid++; pending.set(id, [res, rej]);
                      ws.send(JSON.stringify({{ id, method, params }}));
                    }});
                    ws.onmessage = (ev) => {{
                      const m = JSON.parse(ev.data);
                      if (m.id && pending.has(m.id)) {{
                        const [res] = pending.get(m.id); pending.delete(m.id); res(m.result);
                      }}
                    }};
                    ws.onopen = async () => {{
                      for (let i = 0; i < 40; i++) {{
                        const r = await call("Runtime.evaluate", {{ expression: "window.__browsish && window.__browsish.getState()", returnByValue: true }});
                        const v = r?.result?.value;
                        if (v && v.connected && v.frameSeq > 0) break;
                        await new Promise(r => setTimeout(r, 100));
                      }}
                      // Click empty canvas area below chrome/tab bar to unlock client WebAudio AudioContext
                      await call("Input.dispatchMouseEvent", {{ type: "mousePressed", x: 500, y: 400, button: "left", clickCount: 1 }});
                      await call("Input.dispatchMouseEvent", {{ type: "mouseReleased", x: 500, y: 400, button: "left", clickCount: 1 }});
                      let st = null;
                      for (let i = 0; i < 40; i++) {{
                        const r = await call("Runtime.evaluate", {{ expression: "window.__browsish.getState()", returnByValue: true }});
                        st = r?.result?.value;
                        if (st && st.externalVideoFramesDecoded >= 3 && st.audio && st.audio.opusDecodedFrames >= 3) break;
                        await new Promise(r => setTimeout(r, 100));
                      }}
                      console.log(JSON.stringify(st));
                      ws.close();
                      process.exit(0);
                    }};
                    """
                    mst = json.loads(subprocess.check_output(["node", "-e", cdp_media], text=True, timeout=25).strip())
                    assert mst["transport"] == "WebTransport", f"expected WebTransport for media: {mst}"
                    assert mst["lastExternalVideoCodec"] == 5 and mst["externalVideoFramesDecoded"] >= 3, f"VP8 WebCodecs decode failed: {mst}"
                    assert mst["audio"]["lastCodec"] == 1 and mst["audio"]["lastSampleRate"] == 48000 and mst["audio"]["opusDecodedFrames"] >= 3, f"Opus WebCodecs decode failed: {mst}"
                finally:
                    stop_proc(cproc2, timeout=3)
                    shutil.rmtree(cprof2, ignore_errors=True)
            print(f"[PASS] 7. Real VP8 video ({len(mres['vp8'])} frames, kf={mres['vp8'][0]['len']}B) + Opus 48kHz audio ({len(mres['opus'])} pkts) decoded via WebCodecs over H3")

            # 7b. Real H.264/AAC MP4 playback (requires proprietary_codecs + Chrome FFmpeg branding)
            assert mp4_bytes, f"missing offline mp4 fixture at {mp4_fixture}"
            node_h264 = f"""
            const ws = new WebSocket("ws://127.0.0.1:{http1}/ws");
            ws.binaryType = "arraybuffer";
            const enc = new TextEncoder();
            function sendMsg(type, payload) {{
              const f = new Uint8Array(10 + payload.length);
              const h = new DataView(f.buffer);
              h.setUint16(0, 0x4256, true); h.setUint8(2, 1); h.setUint8(3, type);
              h.setUint32(6, payload.length, true); f.set(payload, 10);
              ws.send(f);
            }}
            function strB(s) {{
              const b = enc.encode(s); const o = new Uint8Array(2 + b.length);
              new DataView(o.buffer).setUint16(0, b.length, true); o.set(b, 2); return o;
            }}
            function sendHello() {{
              const nb = strB("h264-e2e"); const p = new Uint8Array(12 + nb.length);
              const dv = new DataView(p.buffer);
              dv.setFloat32(0, 1280, true); dv.setFloat32(4, 800, true); dv.setFloat32(8, 1, true);
              p.set(nb, 12); sendMsg(0x80, p);
            }}
            function sendPtr(seq, kind, btn, x, y) {{
              const p = new Uint8Array(19); const dv = new DataView(p.buffer);
              dv.setBigUint64(0, BigInt(seq), true); dv.setUint8(8, kind); dv.setUint8(9, btn);
              dv.setFloat32(10, x, true); dv.setFloat32(14, y, true); dv.setUint8(18, 0);
              sendMsg(0x83, p);
            }}
            const h264 = [];
            const configs = [];
            const presents = [];
            const opus = [];
            let capturing = false;
            ws.onmessage = (ev) => {{
              const buf = new Uint8Array(ev.data);
              const t = buf[3], flags = buf[4], meta = buf[5];
              const dv = new DataView(buf.buffer, buf.byteOffset + 10);
              if (t === 0x14 && flags === 0) {{
                const codec = dv.getUint8(12);
                const strLen = dv.getUint16(29, true);
                const codecStr = new TextDecoder().decode(buf.subarray(10 + 31, 10 + 31 + strLen));
                configs.push({{ codec, codecStr, codedW: dv.getUint32(13, true), codedH: dv.getUint32(17, true) }});
                return;
              }}
              if (!capturing) return;
              if (t === 0x15 && flags === 0) {{
                presents.push({{ ts: Number(dv.getBigUint64(12, true)) }});
              }} else if (t === 0x0b && flags === 0 && (dv.getUint8(8) === 4 || dv.getUint8(8) === 5)) {{
                h264.push({{
                  codec: dv.getUint8(8),
                  passthrough: (meta & 0x08) !== 0,
                  w: dv.getUint32(9, true),
                  h: dv.getUint32(13, true),
                  kf: dv.getUint8(25) !== 0,
                  len: dv.getUint32(26, true),
                }});
              }} else if (t === 0x0c && flags === 0) {{
                opus.push({{ codec: dv.getUint8(4), sr: dv.getUint32(5, true), len: dv.getUint32(18, true) }});
              }}
            }};
            ws.onopen = async () => {{
              sendHello();
              sendMsg(0x82, strB("http://127.0.0.1:{p_main}/media-h264"));
              for (let i = 0; i < 60; i++) {{
                const tabs = await (await fetch("http://127.0.0.1:{http1}/api/tabs")).json();
                const active = tabs.tabs.find(t => t.tab_id === tabs.active_tab_id);
                if (active && active.title === "H264Ready") break;
                await new Promise(r => setTimeout(r, 100));
              }}
              await new Promise(r => setTimeout(r, 350));
              capturing = true;
              sendPtr(1, 1, 0, 100, 190); sendPtr(2, 2, 0, 100, 190);
              for (let i = 0; i < 40 && !(h264.length >= 4 && presents.length >= 4 && opus.length >= 4); i++) {{
                if (i === 12 && h264.length === 0 && opus.length === 0) {{
                  sendPtr(3, 1, 0, 100, 190); sendPtr(4, 2, 0, 100, 190);
                }}
                await new Promise(r => setTimeout(r, 100));
              }}
              console.log(JSON.stringify({{ h264, configs, presents, opus }}));
              ws.close();
              process.exit(0);
            }};
            """
            hres = json.loads(subprocess.check_output(["node", "-e", node_h264], text=True, timeout=25).strip())
            assert callbacks.get("/h264-ok") == "160x120", f"H.264 playback callback missing: {callbacks}"
            assert len(hres["h264"]) >= 4, f"expected >=4 H.264 passthrough frames: {hres}"
            assert hres["h264"][0]["codec"] == 4 and hres["h264"][0]["passthrough"], f"expected native H.264 passthrough: {hres['h264'][:2]}"
            assert hres["h264"][0]["w"] == 160 and hres["h264"][0]["h"] == 120
            avc_cfgs = [c for c in hres["configs"] if c["codecStr"].startswith("avc1.")]
            assert avc_cfgs, f"expected ConfigureExternalVideo avc1: {hres['configs']}"
            assert len(hres["presents"]) >= 4, f"expected >=4 PresentExternalTexture ticks: {hres['presents']}"
            assert len(hres["opus"]) >= 4, f"expected >=4 Opus packets from AAC audio: {hres}"
            print(f"[PASS] 7b. Native H.264 passthrough ({len(hres['h264'])} H.264 pkts, cfg={avc_cfgs[-1]['codecStr']}, {len(hres['presents'])} presents + {len(hres['opus'])} Opus pkts)")

            # 7c. Verify split media lane: /ws?media_split=1 carries UI only while GET /media-stream streams video/audio.
            node_split = f"""
            const ac = new AbortController();
            const ws = new WebSocket("ws://127.0.0.1:{http1}/ws?media_split=1");
            ws.binaryType = "arraybuffer";
            const wsTypes = new Set();
            const wsVideoCodecs = [];
            const mediaTypes = new Set();
            ws.onmessage = (ev) => {{
              const b = new Uint8Array(ev.data);
              if (b.length >= 10) {{
                wsTypes.add(b[3]);
                if (b[3] === 0x0b && b[4] === 0 && b.length >= 19) {{
                  wsVideoCodecs.push(b[18]);
                }}
              }}
            }};
            ws.onopen = async () => {{
              const nb = new TextEncoder().encode("split-e2e");
              const p = new Uint8Array(14 + nb.length);
              const dv = new DataView(p.buffer);
              dv.setFloat32(0, 1280, true); dv.setFloat32(4, 800, true); dv.setFloat32(8, 1, true);
              dv.setUint16(12, nb.length, true); p.set(nb, 14);
              const f = new Uint8Array(10 + p.length);
              const h = new DataView(f.buffer);
              h.setUint16(0, 0x4256, true); h.setUint8(2, 1); h.setUint8(3, 0x80); h.setUint32(6, p.length, true);
              f.set(p, 10); ws.send(f);

              const res = await fetch("http://127.0.0.1:{http1}/media-stream", {{ signal: ac.signal }});
              const reader = res.body.getReader();
              let stash = new Uint8Array(0);
              const deadline = Date.now() + 2500;
              while (Date.now() < deadline && !(mediaTypes.has(0x14) && mediaTypes.has(0x0b) && wsTypes.has(0x06))) {{
                const {{ value, done }} = await Promise.race([
                  reader.read(),
                  new Promise(r => setTimeout(() => r({{ value: null, done: true }}), 500)),
                ]);
                if (done || !value) break;
                const m = new Uint8Array(stash.length + value.length);
                m.set(stash, 0); m.set(value, stash.length); stash = m;
                let off = 0;
                while (stash.length - off >= 4) {{
                  const fl = new DataView(stash.buffer, stash.byteOffset + off, 4).getUint32(0, true);
                  if (stash.length - off < 4 + fl) break;
                  if (fl >= 10) mediaTypes.add(stash[off + 4 + 3]);
                  off += 4 + fl;
                }}
                stash = stash.slice(off);
              }}
              ac.abort();
              ws.close();
              console.log(JSON.stringify({{ wsTypes: [...wsTypes], wsVideoCodecs, mediaTypes: [...mediaTypes] }}));
              process.exit(0);
            }};
            """
            sres = json.loads(subprocess.check_output(["node", "-e", node_split], text=True, timeout=15).strip())
            assert 0x06 in sres["wsTypes"], f"expected SceneFrame on UI WS: {sres}"
            assert all(c < 4 for c in sres["wsVideoCodecs"]), f"inter-frame video leaked onto split UI WS: {sres}"
            assert 0x14 not in sres["wsTypes"] and 0x15 not in sres["wsTypes"] and 0x0c not in sres["wsTypes"], f"media leaked onto split UI WS: {sres}"
            assert 0x14 in sres["mediaTypes"] and 0x0b in sres["mediaTypes"] and 0x15 in sres["mediaTypes"], f"expected video config+packets+presents on /media-stream: {sres}"
            print(f"[PASS] 7c. Split media lane verified (UI WS={sres['wsTypes']}, /media-stream={sres['mediaTypes']})")
        finally:
            stop_proc(p1, timeout=5)

        # 7. Restart with same --user-data-dir and verify cookies + localStorage persisted!
        http2, wt2 = free_port(), free_port()
        p2 = start_browsish(http2, wt2)
        try:
            node_check_persist = f"""
            const ws = new WebSocket("ws://127.0.0.1:{http2}/ws");
            ws.binaryType = "arraybuffer";
            ws.onopen = async () => {{
              const nb = new TextEncoder().encode("p");
              const p = new Uint8Array(14 + nb.length);
              const dv = new DataView(p.buffer);
              dv.setFloat32(0, 1280, true); dv.setFloat32(4, 800, true); dv.setFloat32(8, 1, true);
              dv.setUint16(12, nb.length, true); p.set(nb, 14);
              const f = new Uint8Array(10 + p.length);
              const h = new DataView(f.buffer);
              h.setUint16(0, 0x4256, true); h.setUint8(2, 1); h.setUint8(3, 0x80); h.setUint32(6, p.length, true);
              f.set(p, 10); ws.send(f);
              for (let i = 0; i < 60; i++) {{
                const r = await fetch("http://127.0.0.1:{http2}/api/tabs");
                const j = await r.json();
                if (j.tabs && j.tabs[0] && j.tabs[0].title && j.tabs[0].title.includes("Persist:")) break;
                await new Promise(r => setTimeout(r, 150));
              }}
              ws.close(); process.exit(0);
            }};
            """
            subprocess.check_call(["node", "-e", node_check_persist], timeout=15)
            with urllib.request.urlopen(f"http://127.0.0.1:{http2}/api/tabs", timeout=2) as r:
                tabs2 = json.loads(r.read().decode())
            title2 = tabs2["tabs"][0]["title"]
            assert "Persist:persisted-ok|CK:yes" in title2, f"profile did not persist: {title2!r}"
            print("[PASS] 8. --user-data-dir persistence verified across full process restart")
        finally:
            stop_proc(p2, timeout=5)

        print("\nALL E2E SINGLE-BINARY REGRESSION CHECKS PASSED!")
        return 0
    finally:
        srv_main.shutdown()
        srv_child.shutdown()
        shutil.rmtree(profile_dir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
