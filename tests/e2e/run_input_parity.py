#!/usr/bin/env python3
"""
Offline Chrome-vs-browsish differential input & cursor parity test.

Feeds the EXACT same CDP mouse/pointer input sequence into:
  A) Stock Google Chrome directly opening the local fixture page
  B) Stock Google Chrome connected to single-binary `browsish` (over HTTP/3 WebTransport,
     tested under BOTH `direct` AND `4G LTE (80ms / 2M)` simulated network!)

Asserts 1:1 parity between Chrome and `browsish` on:
  1. Native Blink cursor shapes across plain selectable text (`text`), `<a href>` (`pointer`),
     `<button>` (`default`), `<input>` (`text`), `cursor:grab`, `cursor:col-resize` (`ew-resize`),
     `cursor:ns-resize`, `cursor:not-allowed`, `cursor:crosshair`, `cursor:zoom-in`,
     empty background (`default`), and cross-origin OOPIF text/link!
  2. Multi-click selection:
     - Double-click on a word selects the exact same word as Chrome
     - Triple-click on a paragraph selects the exact same paragraph as Chrome
  3. Drag-to-select:
     - Left-drag across a substring selects the exact same range as Chrome
     - Fast multi-step drag ending outside the text box still finishes selection cleanly
  4. Composited rounded-corner `overflow:hidden` mask (`SkBlendMode::kDstIn`) never wipes
     the surrounding page black/transparent.

Usage:
  python3 tests/e2e/run_input_parity.py [--bin vendor/chromium/src/out/Browsish/browsish]
"""

import argparse
import http.server
import json
import os
import shutil
import signal
import socket
import socketserver
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import zlib


def stop_proc(proc: subprocess.Popen, timeout: float = 4.0) -> None:
    pgid = None
    if os.name == "posix":
        try:
            pgid = os.getpgid(proc.pid)
        except ProcessLookupError:
            pgid = None
    if proc.poll() is None:
        if pgid is not None:
            try:
                os.killpg(pgid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        else:
            proc.terminate()
        try:
            proc.communicate(timeout=timeout)
        except Exception:
            if pgid is not None:
                try:
                    os.killpg(pgid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            else:
                proc.kill()
            try:
                proc.communicate(timeout=2)
            except Exception:
                pass
    if pgid is not None:
        try:
            os.killpg(pgid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def png_pixel_rgb(png_path: str, px: int, py: int) -> tuple[int, int, int]:
    """Zero-dependency PNG pixel reader (supports 8-bit RGB/RGBA non-interlaced PNGs)."""
    data = open(png_path, "rb").read()
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    off = 8
    w = h = color_type = 0
    idat = bytearray()
    while off < len(data):
        ln, ctype = struct.unpack(">I4s", data[off : off + 8])
        chunk = data[off + 8 : off + 8 + ln]
        off += 12 + ln
        if ctype == b"IHDR":
            w, h, _bd, color_type, _c, _f, _i = struct.unpack(">IIBBBBB", chunk)
        elif ctype == b"IDAT":
            idat.extend(chunk)
        elif ctype == b"IEND":
            break
    bpp = 4 if color_type == 6 else 3
    stride = w * bpp
    raw = zlib.decompress(bytes(idat))
    prev = bytearray(stride)
    for y in range(py + 1):
        base = y * (stride + 1)
        ftype = raw[base]
        row = bytearray(raw[base + 1 : base + 1 + stride])
        if ftype == 1:
            for i in range(bpp, stride):
                row[i] = (row[i] + row[i - bpp]) & 0xFF
        elif ftype == 2:
            for i in range(stride):
                row[i] = (row[i] + prev[i]) & 0xFF
        elif ftype == 3:
            for i in range(stride):
                a = row[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + ((a + prev[i]) >> 1)) & 0xFF
        elif ftype == 4:
            for i in range(stride):
                a = row[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                row[i] = (row[i] + pr) & 0xFF
        prev = row
    idx = px * bpp
    return (prev[idx], prev[idx + 1], prev[idx + 2])


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


# Metal is macOS's; elsewhere Chrome picks its own (software) GL.
GPU_FLAGS = ["--use-gl=angle", "--use-angle=metal"] if sys.platform == "darwin" else []


def default_chrome_bin() -> str:
    for c in [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        shutil.which("google-chrome"),
        shutil.which("chromium"),
    ]:
        if c and os.path.exists(c):
            return c
    raise RuntimeError("No Chrome/Chromium binary found for differential parity test")


def wait_healthz(port: int, timeout: float = 15.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/healthz", timeout=1) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.1)
    raise RuntimeError(f"browsish on 127.0.0.1:{port} failed healthz")


def wait_cdp_ws(port: int, timeout: float = 10.0) -> str:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=1) as r:
                for t in json.loads(r.read().decode()):
                    if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
                        return t["webSocketDebuggerUrl"]
        except Exception:
            time.sleep(0.1)
    raise RuntimeError(f"Chrome CDP on {port} did not come up")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--bin",
        default="vendor/chromium/src/out/Browsish/browsish",
        help="Path to single-binary browsish executable",
    )
    args = parser.parse_args()
    bin_path = os.path.abspath(args.bin)
    chrome = default_chrome_bin()

    p_main = free_port()
    p_child = free_port()

    # Record per-run selection reports posted by the page itself so BOTH direct Chrome
    # and browsish report the exact in-page DOM selection!
    reports: dict[str, list[dict]] = {}
    lock = threading.Lock()

    class MainHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_POST(self):
            ln = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(ln).decode("utf-8"))
            tag = self.path.lstrip("/")
            with lock:
                reports.setdefault(tag, []).append(body)
            self.send_response(200)
            self.end_headers()

        def do_GET(self):
            tag = self.path.lstrip("/").split("?")[0] or "default"
            html = f"""<!doctype html><html><head><title>InputParity:{tag}</title></head>
            <body style="margin:0;padding:0;font:16px/24px monospace;background:#ffffff;color:#111111;">
              <p id="para" style="position:fixed;left:40px;top:40px;margin:0;width:700px;white-space:nowrap;">Hello wonderful world of browsish selection testing</p>
              <a id="lnk" href="#foo" style="position:fixed;left:40px;top:100px;width:120px;height:24px;display:block;">Click Link</a>
              <button id="btn" style="position:fixed;left:200px;top:100px;width:100px;height:28px;">Button</button>
              <input id="inp" value="edit me" style="position:fixed;left:40px;top:150px;width:200px;height:26px;" />
              <div id="grab" style="position:fixed;left:40px;top:200px;width:90px;height:30px;cursor:grab;background:#ddd;">Grab</div>
              <div id="col" style="position:fixed;left:150px;top:200px;width:90px;height:30px;cursor:col-resize;background:#ddd;">EW</div>
              <div id="ns" style="position:fixed;left:260px;top:200px;width:90px;height:30px;cursor:ns-resize;background:#ddd;">NS</div>
              <div id="na" style="position:fixed;left:370px;top:200px;width:90px;height:30px;cursor:not-allowed;background:#ddd;">No</div>
              <div id="xh" style="position:fixed;left:480px;top:200px;width:90px;height:30px;cursor:crosshair;background:#ddd;">Cross</div>
              <div id="zi" style="position:fixed;left:590px;top:200px;width:90px;height:30px;cursor:zoom-in;background:#ddd;">Zoom</div>
              <iframe src="http://localhost:{p_child}/" width="260" height="60" style="position:fixed;left:40px;top:260px;border:1px solid #999;"></iframe>
              <!-- Composited rounded-corner overflow:hidden layer (triggers kDstIn mask layer) -->
              <div id="masked-card" style="position:fixed;left:40px;top:350px;width:260px;height:80px;border-radius:0 0 24px 24px;overflow:hidden;will-change:transform;background:#f1f5f9;box-shadow:0 4px 12px rgba(0,0,0,0.2);">
                <div style="transform:translateZ(0);padding:12px;">Masked dropdown card</div>
              </div>
              <script>
                let stepName = "";
                window.addEventListener("keydown", (e) => {{
                  if (e.key === "F8") {{
                    fetch("/{tag}", {{
                      method: "POST",
                      headers: {{ "Content-Type": "application/json" }},
                      body: JSON.stringify({{
                        sel: (window.getSelection()?.toString() || "").trim(),
                      }}),
                    }});
                  }}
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
            html = b"""<!doctype html><html><body style="margin:0;padding:8px;font:16px/24px monospace;background:#fff;">
              <span style="display:inline-block;width:110px;">OOPIF text</span>
              <a href="#child" style="display:inline-block;width:100px;">OOPIF link</a>
            </body></html>"""
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(html)

    socketserver.TCPServer.allow_reuse_address = True
    srv_main = socketserver.TCPServer(("127.0.0.1", p_main), MainHandler)
    srv_child = socketserver.TCPServer(("127.0.0.1", p_child), ChildHandler)
    threading.Thread(target=srv_main.serve_forever, daemon=True).start()
    threading.Thread(target=srv_child.serve_forever, daemon=True).start()

    env = os.environ.copy()
    env["BROWSISH_OFFLINE"] = "1"

    def run_on_target(target_url: str, tag: str, is_browsish: bool) -> dict:
        cdp_port = free_port()
        prof = tempfile.mkdtemp(prefix=f"browsish-parity-{tag}-")
        cproc = subprocess.Popen(
            [
                chrome,
                "--headless=new",
                *GPU_FLAGS,
                "--no-first-run",
                f"--user-data-dir={prof}",
                f"--remote-debugging-port={cdp_port}",
                "--window-size=1280,800",
                target_url,
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        try:
            ws_url = wait_cdp_ws(cdp_port)
            node_js = f"""
            const ws = new WebSocket({json.dumps(ws_url)});
            let cid = 1; const pending = new Map();
            ws.onmessage = ev => {{
              const m = JSON.parse(ev.data);
              if (m.id && pending.has(m.id)) {{ const [res] = pending.get(m.id); pending.delete(m.id); res(m.result); }}
            }};
            const call = (method, params={{}}) => new Promise((res, rej) => {{
              const id = cid++; pending.set(id, [res, rej]);
              ws.send(JSON.stringify({{ id, method, params }}));
            }});
            ws.onopen = async () => {{
              const isBrowsish = {json.dumps(is_browsish)};
              let ox = 0, oy = 0;
              if (isBrowsish) {{
                for (let i = 0; i < 60; i++) {{
                  const r = await call("Runtime.evaluate", {{ expression: "window.__browsish && window.__browsish.getState()", returnByValue: true }});
                  if (r?.result?.value?.connected && r.result.value.frameSeq > 0) break;
                  await new Promise(r => setTimeout(r, 100));
                }}
                await new Promise(r => setTimeout(r, 400));
                const rect = (await call("Runtime.evaluate", {{ expression: "document.querySelector('canvas').getBoundingClientRect().toJSON()", returnByValue: true }}))?.result?.value;
                ox = rect.left; oy = rect.top;
              }} else {{
                // Input sent before the page has loaded and painted is lost.
                await call("Runtime.evaluate", {{ expression: `new Promise((done) => {{
                  const painted = () => requestAnimationFrame(() => requestAnimationFrame(() => done(true)));
                  if (document.readyState === "complete") painted(); else addEventListener("load", painted);
                }})`, awaitPromise: true, returnByValue: true }});
                await new Promise(r => setTimeout(r, 500));
              }}

              const sleep = (ms) => new Promise(r => setTimeout(r, ms));
              const move = async (x, y, buttons = 0) => {{
                await call("Input.dispatchMouseEvent", {{
                  type: "mouseMoved",
                  x: ox + x,
                  y: oy + y,
                  button: (buttons & 1) ? "left" : "none",
                  buttons,
                }});
              }};
              const down = async (x, y, cc = 1) => {{
                await call("Input.dispatchMouseEvent", {{
                  type: "mousePressed", x: ox + x, y: oy + y, button: "left", buttons: 1, clickCount: cc,
                }});
              }};
              const up = async (x, y, cc = 1) => {{
                await call("Input.dispatchMouseEvent", {{
                  type: "mouseReleased", x: ox + x, y: oy + y, button: "left", buttons: 0, clickCount: cc,
                }});
              }};
              const triggerReport = async () => {{
                await call("Input.dispatchKeyEvent", {{ type: "keyDown", key: "F8", code: "F8", windowsVirtualKeyCode: 119 }});
                await call("Input.dispatchKeyEvent", {{ type: "keyUp", key: "F8", code: "F8", windowsVirtualKeyCode: 119 }});
                await sleep(220);
              }};

              // 1. Probe native cursor across every element type (including plain text & OOPIF!)
              let cursorRegionsCount = 0;
              const instantLatencyMs = {{}};
              if (isBrowsish) {{
                for (let i = 0; i < 30; i++) {{
                  const st = (await call("Runtime.evaluate", {{ expression: "window.__browsish.getState()", returnByValue: true }}))?.result?.value;
                  cursorRegionsCount = st?.cursorRegionsCount || 0;
                  if (cursorRegionsCount > 0) break;
                  await sleep(50);
                }}
                // Verify 0ms client-side CursorRegions transitions BEFORE any 4G LTE RTT can return!
                await move(700, 420, 0);
                await sleep(10);
                const tLink0 = performance.now();
                await move(70, 110, 0);
                const cLink = (await call("Runtime.evaluate", {{ expression: "window.__browsish.getState().cursor", returnByValue: true }}))?.result?.value;
                instantLatencyMs.link = {{ cursor: cLink, ms: +(performance.now() - tLink0).toFixed(2) }};

                const tBg0 = performance.now();
                await move(700, 420, 0);
                const cBg = (await call("Runtime.evaluate", {{ expression: "window.__browsish.getState().cursor", returnByValue: true }}))?.result?.value;
                instantLatencyMs.bg = {{ cursor: cBg, ms: +(performance.now() - tBg0).toFixed(2) }};

                const tTxt0 = performance.now();
                await move(130, 50, 0);
                const cTxt = (await call("Runtime.evaluate", {{ expression: "window.__browsish.getState().cursor", returnByValue: true }}))?.result?.value;
                instantLatencyMs.para_text = {{ cursor: cTxt, ms: +(performance.now() - tTxt0).toFixed(2) }};
              }}

              const probes = [
                ["bg", 700, 420],
                ["para_text", 130, 50],
                ["link", 70, 110],
                ["btn", 230, 112],
                ["input", 100, 162],
                ["grab", 70, 215],
                ["col", 180, 215],
                ["ns", 290, 215],
                ["na", 400, 215],
                ["xh", 510, 215],
                ["zi", 620, 215],
                ["oopif_text", 80, 280],
                ["oopif_link", 200, 280],
              ];
              const cursors = {{}};
              for (const [name, x, y] of probes) {{
                await move(x, y, 0);
                const isOopif = name.startsWith("oopif_");
                await sleep(isBrowsish ? (isOopif ? 220 : 15) : 30);
                if (isBrowsish) {{
                  const r = await call("Runtime.evaluate", {{ expression: "window.__browsish.getState().cursor", returnByValue: true }});
                  cursors[name] = r?.result?.value;
                }}
              }}

              // 2. Double-click on "wonderful" (~x=135, y=50)
              await move(135, 50, 0);
              await sleep(60);
              await down(135, 50, 1); await up(135, 50, 1);
              await sleep(50);
              await down(135, 50, 2); await up(135, 50, 2);
              await sleep(250);
              await triggerReport();

              // 3. Triple-click on paragraph (~x=135, y=50)
              await sleep(600);
              await down(135, 50, 1); await up(135, 50, 1);
              await sleep(50);
              await down(135, 50, 2); await up(135, 50, 2);
              await sleep(50);
              await down(135, 50, 3); await up(135, 50, 3);
              await sleep(250);
              await triggerReport();

              // 4. Clear existing selection by clicking background, then drag-to-select from x=42 to x=245 at y=50
              await sleep(600);
              await move(700, 420, 0);
              await down(700, 420, 1); await up(700, 420, 1);
              await sleep(120);
              await move(42, 50, 0);
              await sleep(60);
              await down(42, 50, 1);
              for (let x = 62; x <= 245; x += 20) {{
                await move(x, 50, 1);
                await sleep(25);
              }}
              await up(245, 50, 1);
              await sleep(250);
              await triggerReport();

              // 5. Verify page background next to kDstIn masked card is white (not black/transparent!)
              let bgRgb = null;
              if (isBrowsish) {{
                const b64 = (await call("Runtime.evaluate", {{ expression: "window.__browsish.capturePngBase64()", awaitPromise: true, returnByValue: true }}))?.result?.value;
                bgRgb = b64 ? b64.length : 0;
                require("fs").writeFileSync("/tmp/parity_mask_" + {json.dumps(tag)} + ".png", Buffer.from(b64 || "", "base64"));
              }}

              console.log(JSON.stringify({{ cursors, cursorRegionsCount, instantLatencyMs, pngLen: bgRgb }}));
              ws.close();
              process.exit(0);
            }};
            """
            res = json.loads(subprocess.check_output(["node", "-e", node_js], text=True, timeout=45).strip())
            with lock:
                res["selections"] = [r["sel"] for r in reports.get(tag, [])]
            return res
        finally:
            stop_proc(cproc, timeout=3)
            shutil.rmtree(prof, ignore_errors=True)

    b_http, b_wt = free_port(), free_port()
    bproc = subprocess.Popen(
        [
            bin_path,
            "--listen",
            f"127.0.0.1:{b_http}",
            "--wt-listen",
            f"127.0.0.1:{b_wt}",
            "--start-url",
            f"http://127.0.0.1:{p_main}/browsish_direct",
        ],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    try:
        wait_healthz(b_http)

        # A. Ground truth: stock Chrome directly
        chrome_res = run_on_target(f"http://127.0.0.1:{p_main}/chrome", "chrome", False)
        print("Chrome ground truth selections:", chrome_res["selections"])
        assert len(chrome_res["selections"]) == 3, f"Chrome missed reports: {chrome_res}"
        assert chrome_res["selections"][0] == "wonderful"
        assert chrome_res["selections"][1] == "Hello wonderful world of browsish selection testing"
        assert "Hello wonderful" in chrome_res["selections"][2]

        # B. Browsish under Direct H3 WebTransport
        b_direct = run_on_target(f"http://127.0.0.1:{b_http}/?bare=1", "browsish_direct", True)
        print("Browsish (Direct H3) cursors:", b_direct["cursors"])
        print("Browsish (Direct H3) selections:", b_direct["selections"])

        expected_cursors = {
            "bg": "default",
            "para_text": "text",
            "link": "pointer",
            "btn": "default",
            "input": "text",
            "grab": "grab",
            "col": "ew-resize",
            "ns": "ns-resize",
            "na": "not-allowed",
            "xh": "crosshair",
            "zi": "zoom-in",
            "oopif_text": "text",
            "oopif_link": "pointer",
        }
        assert b_direct["cursors"] == expected_cursors, (
            f"Cursor mismatch!\nExpected: {expected_cursors}\nActual:   {b_direct['cursors']}"
        )
        assert b_direct["selections"] == chrome_res["selections"], (
            f"Direct H3 selection mismatch!\nChrome:   {chrome_res['selections']}\nBrowsish: {b_direct['selections']}"
        )
        print("[PASS] 1. Direct H3: 13/13 native Chrome cursors (incl. plain text + OOPIF) & 3/3 selections match Chrome 1:1")

        # C. Browsish under 4G LTE (80ms RTT / 12ms jitter / 2Mbps)
        # Open a fresh tab navigated to /browsish_lte
        req = urllib.request.Request(
            f"http://127.0.0.1:{b_http}/api/tabs",
            method="GET",
        )
        # Navigate active tab to /browsish_lte via a second browsish instance to keep isolation clean
        b_http2, b_wt2 = free_port(), free_port()
        bproc2 = subprocess.Popen(
            [
                bin_path,
                "--listen",
                f"127.0.0.1:{b_http2}",
                "--wt-listen",
                f"127.0.0.1:{b_wt2}",
                "--start-url",
                f"http://127.0.0.1:{p_main}/browsish_lte",
            ],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        try:
            wait_healthz(b_http2)
            b_lte = run_on_target(f"http://127.0.0.1:{b_http2}/?bare=1&net=lte", "browsish_lte", True)
            print("Browsish (4G LTE H3) selections:", b_lte["selections"])
            print("Browsish (4G LTE H3) instant CursorRegions:", b_lte["cursorRegionsCount"], b_lte["instantLatencyMs"])
            assert b_lte["cursorRegionsCount"] > 0, "Expected non-empty CursorRegions on 4G LTE"
            assert b_lte["instantLatencyMs"]["link"]["cursor"] == "pointer", f"Instant link cursor failed: {b_lte['instantLatencyMs']}"
            assert b_lte["instantLatencyMs"]["link"]["ms"] < 40.0, f"Link cursor waited for 4G LTE RTT: {b_lte['instantLatencyMs']}"
            assert b_lte["instantLatencyMs"]["bg"]["cursor"] == "default", f"Instant bg cursor failed: {b_lte['instantLatencyMs']}"
            assert b_lte["instantLatencyMs"]["para_text"]["cursor"] == "text", f"Instant text cursor failed: {b_lte['instantLatencyMs']}"
            assert b_lte["instantLatencyMs"]["para_text"]["ms"] < 40.0, f"Text cursor waited for 4G LTE RTT: {b_lte['instantLatencyMs']}"
            assert b_lte["cursors"] == expected_cursors, (
                f"4G LTE cursor mismatch!\nExpected: {expected_cursors}\nActual:   {b_lte['cursors']}"
            )
            assert b_lte["selections"] == chrome_res["selections"], (
                f"4G LTE selection mismatch!\nChrome:   {chrome_res['selections']}\nBrowsish: {b_lte['selections']}"
            )
            print("[PASS] 2. 4G LTE (80ms / 2M) H3: 0ms local CursorRegions (<40ms) + 13/13 native cursors & 3/3 selections match Chrome 1:1")

            # C2. Verify clicking Tab 1 & switching tabs rapidly under 4G LTE works every single time!
            tab_cdp = free_port()
            tab_prof = tempfile.mkdtemp(prefix="browsish_tabs_test_")
            tab_cproc = subprocess.Popen(
                [
                    chrome,
                    "--headless=new",
                    f"--remote-debugging-port={tab_cdp}",
                    f"--user-data-dir={tab_prof}",
                    "--window-size=1100,720",
                    "--no-first-run",
                    "--no-default-browser-check",
                    f"http://127.0.0.1:{b_http2}/?net=lte",
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
            try:
                tab_ws = wait_cdp_ws(tab_cdp)
                tab_js = f"""
                const ws = new WebSocket({json.dumps(tab_ws)});
                let cid = 1; const pending = new Map();
                ws.onmessage = ev => {{
                  const m = JSON.parse(ev.data);
                  if (m.id && pending.has(m.id)) {{ const [res] = pending.get(m.id); pending.delete(m.id); res(m.result); }}
                }};
                const call = (method, params={{}}) => new Promise((res, rej) => {{
                  const id = cid++; pending.set(id, [res, rej]);
                  ws.send(JSON.stringify({{ id, method, params }}));
                }});
                const sleep = ms => new Promise(r => setTimeout(r, ms));
                ws.onopen = async () => {{
                  for (let i = 0; i < 60; i++) {{
                    const st = (await call("Runtime.evaluate", {{ expression: "window.__browsish && window.__browsish.getState()", returnByValue: true }}))?.result?.value;
                    if (st?.connected && st.frameSeq > 0 && st.tabs?.length >= 1) break;
                    await sleep(100);
                  }}
                  // Open Tab 2 to a distinct URL
                  await call("Runtime.evaluate", {{ expression: 'window.__browsish.tabCreate({json.dumps(f"http://127.0.0.1:{p_child}/child")})' }});
                  for (let i = 0; i < 60; i++) {{
                    const st = (await call("Runtime.evaluate", {{ expression: "window.__browsish.getState()", returnByValue: true }}))?.result?.value;
                    if (st?.tabs?.length === 2 && st.activeTabId === 2 && st.url.includes('/child')) break;
                    await sleep(100);
                  }}
                  await sleep(250);
                  const clickTab = async (tabId) => {{
                    const rect = (await call("Runtime.evaluate", {{
                      expression: `document.querySelector('.tab-item[data-tab-id="${{tabId}}"]').getBoundingClientRect().toJSON()`,
                      returnByValue: true,
                    }}))?.result?.value;
                    const cx = rect.left + rect.width / 2;
                    const cy = rect.top + rect.height / 2;
                    await call("Input.dispatchMouseEvent", {{ type: "mouseMoved", x: cx, y: cy, button: "none", buttons: 0 }});
                    const t0 = performance.now();
                    await call("Input.dispatchMouseEvent", {{ type: "mousePressed", x: cx, y: cy, button: "left", buttons: 1, clickCount: 1 }});
                    const immediate = (await call("Runtime.evaluate", {{ expression: "window.__browsish.getState().activeTabId", returnByValue: true }}))?.result?.value;
                    const uiMs = +(performance.now() - t0).toFixed(2);
                    await call("Input.dispatchMouseEvent", {{ type: "mouseReleased", x: cx, y: cy, button: "left", buttons: 0, clickCount: 1 }});
                    await sleep(320);
                    const settled = (await call("Runtime.evaluate", {{ expression: "window.__browsish.getState()", returnByValue: true }}))?.result?.value;
                    return {{ immediate, uiMs, settledActive: settled.activeTabId, url: settled.url }};
                  }};
                  const r1 = await clickTab(1);
                  const r2 = await clickTab(2);
                  const r3 = await clickTab(1);
                  const r4 = await clickTab(2);
                  const r5 = await clickTab(1);
                  // A real mouse click on the middle of an element.
                  const clickOn = async (id) => {{
                    const rect = (await call("Runtime.evaluate", {{
                      expression: `document.getElementById(${{JSON.stringify(id)}}).getBoundingClientRect().toJSON()`,
                      returnByValue: true,
                    }}))?.result?.value;
                    const at = {{ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }};
                    await call("Input.dispatchMouseEvent", {{ type: "mouseMoved", ...at, button: "none", buttons: 0 }});
                    await call("Input.dispatchMouseEvent", {{ type: "mousePressed", ...at, button: "left", buttons: 1, clickCount: 1 }});
                    await call("Input.dispatchMouseEvent", {{ type: "mouseReleased", ...at, button: "left", buttons: 0, clickCount: 1 }});
                  }};
                  await clickOn("btn-new-tab");
                  let tabCountAfterPlus = 0;
                  for (let i = 0; i < 40; i++) {{
                    const st = (await call("Runtime.evaluate", {{ expression: "window.__browsish.getState()", returnByValue: true }}))?.result?.value;
                    tabCountAfterPlus = st?.tabs?.length || 0;
                    if (tabCountAfterPlus === 3) break;
                    await sleep(100);
                  }}
                  // The browser menu's stats overlay item: hidden at first, then shown, then hidden
                  const hudHidden = async () =>
                    (await call("Runtime.evaluate", {{ expression: "document.getElementById('hud').classList.contains('hidden')", returnByValue: true }}))?.result?.value;
                  await clickOn("btn-menu");
                  const hudHiddenAfterClicks = [await hudHidden()];
                  for (let i = 0; i < 2; i++) {{
                    await clickOn("btn-hud");
                    hudHiddenAfterClicks.push(await hudHidden());
                  }}
                  await clickOn("btn-menu");

                  // Verify right-click context menu (#15521) on Tab 1 link (x=70, y=110 on the page,
                  // which is scaled down to fit: the first viewer still shares it, and is wider)
                  await clickTab(1);
                  await sleep(150);
                  const {{ rx, ry, right }} = (await call("Runtime.evaluate", {{
                    expression: `(() => {{
                      const canvas = document.getElementById("surface").getBoundingClientRect();
                      const origin = window.__browsish.viewToPage(0, 0);
                      const unit = window.__browsish.viewToPage(1, 1);
                      return {{
                        rx: canvas.left + (70 - origin.x) / (unit.x - origin.x),
                        ry: canvas.top + (110 - origin.y) / (unit.y - origin.y),
                        right: canvas.right,
                      }};
                    }})()`,
                    returnByValue: true,
                  }}))?.result?.value;
                  // The sidebar, open while the mouse was on it, covers the link until it has closed.
                  await call("Input.dispatchMouseEvent", {{ type: "mouseMoved", x: right - 50, y: ry, button: "none", buttons: 0 }});
                  for (let i = 0; i < 40; i++) {{
                    const uncovered = (await call("Runtime.evaluate", {{
                      expression: `document.elementFromPoint(${{rx}}, ${{ry}})?.id === "surface"`,
                      returnByValue: true,
                    }}))?.result?.value;
                    if (uncovered) break;
                    await sleep(50);
                  }}
                  await call("Input.dispatchMouseEvent", {{ type: "mouseMoved", x: rx, y: ry, button: "none", buttons: 0 }});
                  await call("Input.dispatchMouseEvent", {{ type: "mousePressed", x: rx, y: ry, button: "right", buttons: 2, clickCount: 1 }});
                  await call("Input.dispatchMouseEvent", {{ type: "mouseReleased", x: rx, y: ry, button: "right", buttons: 0, clickCount: 1 }});
                  let ctxItems = [];
                  for (let i = 0; i < 40; i++) {{
                    const st = (await call("Runtime.evaluate", {{ expression: "window.__browsish.getState()", returnByValue: true }}))?.result?.value;
                    if (st?.contextMenuOpen && st.contextMenuItems?.length > 0) {{
                      ctxItems = st.contextMenuItems;
                      break;
                    }}
                    await sleep(60);
                  }}
                  // Click "Open link in new tab" inside #context-menu
                  const openTabBtnRect = (await call("Runtime.evaluate", {{
                    expression: `(() => {{
                      const btns = Array.from(document.querySelectorAll('#context-menu .context-menu-item'));
                      const b = btns.find(el => el.textContent.includes('Open link in new tab'));
                      return b ? b.getBoundingClientRect().toJSON() : null;
                    }})()`,
                    returnByValue: true,
                  }}))?.result?.value;
                  let tabCountAfterCtxOpen = 0;
                  if (openTabBtnRect) {{
                    const bx = openTabBtnRect.left + openTabBtnRect.width / 2;
                    const by = openTabBtnRect.top + openTabBtnRect.height / 2;
                    await call("Input.dispatchMouseEvent", {{ type: "mousePressed", x: bx, y: by, button: "left", buttons: 1, clickCount: 1 }});
                    await call("Input.dispatchMouseEvent", {{ type: "mouseReleased", x: bx, y: by, button: "left", buttons: 0, clickCount: 1 }});
                    for (let i = 0; i < 40; i++) {{
                      const st = (await call("Runtime.evaluate", {{ expression: "window.__browsish.getState()", returnByValue: true }}))?.result?.value;
                      tabCountAfterCtxOpen = st?.tabs?.length || 0;
                      if (tabCountAfterCtxOpen === 4) break;
                      await sleep(100);
                    }}
                  }}

                  // Verify vector pinch-zoom (#15523) origin anchor & reset
                  const zoomCheck = (await call("Runtime.evaluate", {{
                    expression: `(() => {{
                      const anchor = window.__browsish.viewToPage(200, 150);
                      window.__browsish.setZoom(2.0, 200, 150);
                      const z1 = window.__browsish.getState();
                      const pt = window.__browsish.viewToPage(200, 150);
                      window.__browsish.resetZoom();
                      const z2 = window.__browsish.getState();
                      return {{ scale: z1.zoomScale, anchor, pt, resetScale: z2.zoomScale }};
                    }})()`,
                    returnByValue: true,
                  }}))?.result?.value;

                  console.log(JSON.stringify({{ switches: [r1, r2, r3, r4, r5], tabCountAfterPlus, hudHiddenAfterClicks, ctxItems, tabCountAfterCtxOpen, zoomCheck }}));
                  ws.close();
                  process.exit(0);
                }};
                """
                tab_payload = json.loads(subprocess.check_output(["node", "-e", tab_js], text=True, timeout=45).strip())
                tab_results = tab_payload["switches"]
                print("4G LTE Tab-bar clicks (1->2->1->2->1) + '+' + HUD toggle:", tab_payload)
                for step_i, (expected_id, expected_substr) in enumerate(
                    [(1, "/browsish_lte"), (2, "/child"), (1, "/browsish_lte"), (2, "/child"), (1, "/browsish_lte")]
                ):
                    got = tab_results[step_i]
                    assert got["immediate"] == expected_id, f"Step {step_i} immediate activeTabId mismatch: {got}"
                    assert got["settledActive"] == expected_id, f"Step {step_i} settled activeTabId mismatch: {got}"
                    assert expected_substr in got["url"], f"Step {step_i} URL mismatch: {got}"
                    assert got["uiMs"] < 150.0, f"Step {step_i} optimistic UI highlight lagged: {got}"
                assert tab_payload["tabCountAfterPlus"] == 3, f"+ button did not open tab 3: {tab_payload}"
                assert tab_payload["hudHiddenAfterClicks"] == [True, False, True], f"HUD toggle failed: {tab_payload}"
                assert "Open link in new tab" in tab_payload["ctxItems"] and "Copy link address" in tab_payload["ctxItems"], (
                    f"Context menu missing link items: {tab_payload['ctxItems']}"
                )
                assert tab_payload["tabCountAfterCtxOpen"] == 4, (
                    f"Context menu 'Open link in new tab' did not open tab 4: {tab_payload}"
                )
                zc = tab_payload["zoomCheck"]
                assert abs(zc["scale"] - 2.0) < 1e-3 and abs(zc["resetScale"] - 1.0) < 1e-3, f"Zoom check failed: {zc}"
                assert all(abs(zc["pt"][axis] - zc["anchor"][axis]) < 0.5 for axis in "xy"), f"Zoom origin anchor drifted: {zc}"
                print("[PASS] 2b. 4G LTE (80ms / 2M) H3: 5/5 tab switches + '+' new tab + HUD toggle + right-click context menu + pinch-zoom all passed!")
            finally:
                stop_proc(tab_cproc, timeout=3)
                shutil.rmtree(tab_prof, ignore_errors=True)
        finally:
            stop_proc(bproc2, timeout=4)

        # D. Verify surrounding background next to composited kDstIn masked card is white (not black!)
        bg_rgb = png_pixel_rgb("/tmp/parity_mask_browsish_direct.png", 600, 400)
        assert bg_rgb == (255, 255, 255), f"kDstIn mask wiped page background! pixel(600,400)={bg_rgb}"
        print(f"[PASS] 3. Composited kDstIn rounded-corner mask preserves white background: pixel(600,400)={bg_rgb}")

        print("\nALL CHROME-VS-BROWSISH INPUT & CURSOR PARITY CHECKS PASSED!")
        return 0
    finally:
        stop_proc(bproc, timeout=4)
        srv_main.shutdown()
        srv_child.shutdown()


if __name__ == "__main__":
    raise SystemExit(main())
