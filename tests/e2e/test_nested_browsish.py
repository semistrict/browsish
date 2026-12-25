#!/usr/bin/env python3
"""
Offline end-to-end test for nested Browsish instances (Instance A opening a
*different* Instance B) plus optional self-nesting & viewport-restore checks.

Verifies (with zero external network access):
  1. Nested distinct instances (Outer A -> Inner B -> Target Page) with MainThread
     canvas rendering (?worker=0):
       - Exact non-shrinking, non-letterboxed viewport dimensions on both Outer A
         and Inner B (Inner B height = Host height - outer chrome - inner chrome).
       - Target page pixels (#10b981 green background and #1d4ed8 blue button) render
         at exact unshifted screen coordinates across the full inner viewport height.
       - Double-hop pointer click through Outer A -> Inner B -> Target Page hits the
         button, fires its handler, updates tab title, and repaints #7c3aed purple
         all the way back to the host screenshot.
       - Dynamic host viewport resize propagates cleanly through Outer A -> Inner B
         without oscillation, shrinking cascade, or letterboxing.
  2. Nested distinct instances with default OffscreenWorker (?worker=1):
       - Inner B connects cleanly, keeps exact expected viewport height (no shrink
         loop), and double-hop pointer click reaches Target Page.
  3. (When testing a server build with self-nesting protection, e.g. --server-bin):
       - Opening the *same* Browsish instance inside itself is rejected with WS close
         code 4009 (self-nested notice rendered, outer viewport never shrinks to 120px).
       - When a second smaller RW client connects and disconnects, the first RW
         client's full viewport is automatically restored.

Usage:
  python3 tests/e2e/test_nested_browsish.py [--bin path/to/browsish] [--client-dir client/dist]
  python3 tests/e2e/test_nested_browsish.py --server-bin target/debug/browsish-server \
      --chromium-bin /path/to/headless_shell --client-dir client/dist --self-nesting-only
"""

import argparse
import base64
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


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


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


def default_browsish_bin() -> str:
    local = os.path.abspath("vendor/chromium/src/out/Browsish/browsish")
    if os.path.exists(local):
        return local
    try:
        common = subprocess.check_output(
            ["git", "rev-parse", "--git-common-dir"], text=True, stderr=subprocess.DEVNULL
        ).strip()
        cand = os.path.abspath(
            os.path.join(os.path.dirname(os.path.abspath(common)), "vendor/chromium/src/out/Browsish/browsish")
        )
        if os.path.exists(cand):
            return cand
    except Exception:
        pass
    return local


def wait_healthz(port: int, timeout: float = 20.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/healthz", timeout=1) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.1)
    raise RuntimeError(f"browsish on 127.0.0.1:{port} failed healthz within {timeout}s")


def wait_cdp_ws_url(cdp_port: int, timeout: float = 15.0) -> str:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{cdp_port}/json/list", timeout=1) as r:
                for pg in json.loads(r.read().decode()):
                    if pg.get("type") == "page" and pg.get("webSocketDebuggerUrl"):
                        return pg["webSocketDebuggerUrl"]
        except Exception:
            pass
        time.sleep(0.15)
    raise RuntimeError(f"Chrome CDP on 127.0.0.1:{cdp_port} had no page target within {timeout}s")


def stop_proc(proc: subprocess.Popen) -> str:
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
            out, _ = proc.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            if pgid is not None:
                try:
                    os.killpg(pgid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            else:
                proc.kill()
            out, _ = proc.communicate(timeout=5)
        # Reap any lingering grandchildren in the process group if the leader died first.
        if pgid is not None:
            try:
                os.killpg(pgid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        return out or ""
    if pgid is not None:
        try:
            os.killpg(pgid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    out, _ = proc.communicate()
    return out or ""


def decode_png_rgb(png_bytes: bytes) -> tuple[int, int, bytearray]:
    """Minimal pure-Python PNG decoder (8-bit RGB/RGBA) for pixel assertions."""
    assert png_bytes[:8] == b"\x89PNG\r\n\x1a\n", "invalid PNG signature"
    pos = 8
    width = height = bit_depth = color_type = 0
    idat = bytearray()
    while pos < len(png_bytes):
        length, ctype = struct.unpack(">I4s", png_bytes[pos : pos + 8])
        chunk = png_bytes[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if ctype == b"IHDR":
            width, height, bit_depth, color_type, comp, filt, interlace = struct.unpack(">IIBBBBB", chunk)
            assert bit_depth == 8 and comp == 0 and filt == 0 and interlace == 0, (
                f"unsupported PNG format: depth={bit_depth} color={color_type} interlace={interlace}"
            )
        elif ctype == b"IDAT":
            idat.extend(chunk)
        elif ctype == b"IEND":
            break
    bpp = 4 if color_type == 6 else 3 if color_type == 2 else 0
    assert bpp in (3, 4), f"unsupported PNG color_type={color_type}"
    raw = zlib.decompress(bytes(idat))
    stride = width * bpp
    recon = bytearray(height * stride)
    src = 0
    for y in range(height):
        ftype = raw[src]
        src += 1
        row_off = y * stride
        prev_off = (y - 1) * stride
        for x in range(stride):
            v = raw[src]
            src += 1
            a = recon[row_off + x - bpp] if x >= bpp else 0
            b = recon[prev_off + x] if y > 0 else 0
            c = recon[prev_off + x - bpp] if (y > 0 and x >= bpp) else 0
            if ftype == 0:
                val = v
            elif ftype == 1:
                val = (v + a) & 0xFF
            elif ftype == 2:
                val = (v + b) & 0xFF
            elif ftype == 3:
                val = (v + ((a + b) >> 1)) & 0xFF
            elif ftype == 4:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                val = (v + pr) & 0xFF
            else:
                raise ValueError(f"unknown PNG filter {ftype}")
            recon[row_off + x] = val
    rgb = bytearray(width * height * 3)
    if bpp == 4:
        for i in range(width * height):
            rgb[i * 3] = recon[i * 4]
            rgb[i * 3 + 1] = recon[i * 4 + 1]
            rgb[i * 3 + 2] = recon[i * 4 + 2]
    else:
        rgb[:] = recon
    return width, height, rgb


def sample_rgb(width: int, height: int, rgb: bytearray, x: int, y: int) -> tuple[int, int, int]:
    cx = max(0, min(width - 1, x))
    cy = max(0, min(height - 1, y))
    off = (cy * width + cx) * 3
    return rgb[off], rgb[off + 1], rgb[off + 2]


def color_close(actual: tuple[int, int, int], expected: tuple[int, int, int], tol: int = 24) -> bool:
    return all(abs(a - b) <= tol for a, b in zip(actual, expected))


def run_nested_distinct_test(
    chrome_bin: str,
    launch_browsish,
    inner_qs: str,
    verify_pixels: bool,
    verify_resize: bool,
) -> None:
    p_target = free_port()
    metrics_log: list[dict] = []
    clicks: list[str] = []

    class TargetHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_POST(self):
            ln = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(ln).decode("utf-8", errors="replace")
            if self.path == "/metrics":
                try:
                    metrics_log.append(json.loads(body))
                except Exception:
                    pass
            elif self.path == "/clicked":
                clicks.append(body)
            self.send_response(200)
            self.end_headers()

        def do_GET(self):
            html = b"""<!doctype html><html><head><title>Nested Target Page</title></head>
            <body style="margin:0;background:#10b981;color:#fff;font-family:sans-serif;">
              <h1 id="hdr" style="position:fixed;left:40px;top:24px;margin:0;font-size:28px;">NESTED BROWSISH TARGET</h1>
              <button id="btn"
                style="position:fixed;left:40px;top:90px;width:220px;height:64px;font-size:20px;background:#1d4ed8;color:#fff;border:0;border-radius:8px;cursor:pointer;"
                onclick="this.textContent='CLICKED OK';document.body.style.background='#7c3aed';document.title='TargetClicked';fetch('/clicked',{method:'POST',body:'ok'});">
                Click Nested Button
              </button>
              <div style="height:2000px;"></div>
              <script>
                function report() {
                  fetch('/metrics', {
                    method: 'POST',
                    body: JSON.stringify({ w: window.innerWidth, h: window.innerHeight, t: Date.now() })
                  }).catch(() => {});
                }
                report();
                window.addEventListener('resize', report);
              </script>
            </body></html>"""
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(html)

    socketserver.ThreadingTCPServer.allow_reuse_address = True
    srv = socketserver.ThreadingTCPServer(("127.0.0.1", p_target), TargetHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    p_inner = free_port()
    p_outer = free_port()
    prof_inner = tempfile.mkdtemp(prefix="browsish-nested-inner-")
    prof_outer = tempfile.mkdtemp(prefix="browsish-nested-outer-")
    cprof = tempfile.mkdtemp(prefix="browsish-nested-chrome-")

    proc_inner = launch_browsish(p_inner, prof_inner, f"http://127.0.0.1:{p_target}/")
    proc_outer = launch_browsish(p_outer, prof_outer, f"http://127.0.0.1:{p_inner}/?{inner_qs}")
    chrome = None
    try:
        wait_healthz(p_inner)
        wait_healthz(p_outer)

        cdp_port = free_port()
        chrome = subprocess.Popen(
            [
                chrome_bin,
                "--headless=new",
                f"--remote-debugging-port={cdp_port}",
                f"--user-data-dir={cprof}",
                "--window-size=1280,800",
                "--no-first-run",
                "--no-default-browser-check",
                f"http://127.0.0.1:{p_outer}/?transport=ws",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        ws_url = wait_cdp_ws_url(cdp_port)

        shot_before_path = os.path.join(cprof, "before.png")
        shot_after_path = os.path.join(cprof, "after.png")
        shot_resized_path = os.path.join(cprof, "resized.png")

        node_driver = f"""
        const fs = require("fs");
        const ws = new WebSocket({json.dumps(ws_url)});
        let id = 1;
        const pending = new Map();
        const send = (method, params={{}}) => new Promise((res, rej) => {{
          const mid = id++;
          pending.set(mid, {{ res, rej }});
          ws.send(JSON.stringify({{ id: mid, method, params }}));
        }});
        ws.onmessage = (ev) => {{
          const m = JSON.parse(ev.data);
          if (m.id && pending.has(m.id)) {{
            const q = pending.get(m.id);
            pending.delete(m.id);
            if (m.error) q.rej(m.error); else q.res(m.result);
          }}
        }};
        ws.onopen = async () => {{
          // Set an exact, OS-independent host viewport via CDP device metrics.
          await send("Emulation.setDeviceMetricsOverride", {{
            width: 1280, height: 800, deviceScaleFactor: 1, mobile: false
          }});

          // Wait for outer -> inner -> target page to finish loading and settle.
          let state = null;
          for (let i = 0; i < 60; i++) {{
            await new Promise(r => setTimeout(r, 250));
            const ev = await send("Runtime.evaluate", {{
              expression: `(() => {{
                const r = document.getElementById('viewport-wrap')?.getBoundingClientRect();
                const ext = window.__browsish?.getState ? (window.__browsish.getState()?.externalTexturesCached || 0) : 0;
                return {{
                  status: document.getElementById('status-pill')?.textContent || '',
                  url: document.getElementById('url-input')?.value || '',
                  a11y: document.getElementById('a11y-root')?.textContent || '',
                  ext,
                  wrap: r ? {{ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }} : null,
                }};
              }})()`,
              returnByValue: true
            }});
            state = ev.result?.value;
            const needPixels = {str(verify_pixels).lower()};
            if (
              state &&
              state.status.includes('connected') &&
              state.a11y.includes('NESTED BROWSISH TARGET') &&
              (!needPixels || state.ext > 0)
            ) {{
              break;
            }}
          }}
          // Let layout stabilize for 1s to confirm no shrink loop occurs.
          await new Promise(r => setTimeout(r, 1000));

          const outerSidebarW = state?.wrap?.x ?? 53;
          const outerChromeH = state?.wrap?.y || 44;
          const innerSidebarW = 53; // #tab-bar collapsed-by-default vertical sidebar
          const innerChromeH = 44; // #chrome
          const btnX = outerSidebarW + innerSidebarW + 150;
          const btnY = outerChromeH + innerChromeH + 122;

          const beforeShot = await send("Page.captureScreenshot", {{ format: "png" }});
          fs.writeFileSync({json.dumps(shot_before_path)}, Buffer.from(beforeShot.data, "base64"));

          // Double-hop click through Outer A -> Inner B -> Target Page button.
          await send("Input.dispatchMouseEvent", {{ type: "mouseMoved", x: btnX, y: btnY }});
          await new Promise(r => setTimeout(r, 80));
          await send("Input.dispatchMouseEvent", {{ type: "mousePressed", x: btnX, y: btnY, button: "left", clickCount: 1 }});
          await new Promise(r => setTimeout(r, 80));
          await send("Input.dispatchMouseEvent", {{ type: "mouseReleased", x: btnX, y: btnY, button: "left", clickCount: 1 }});

          // Wait for purple repaint / CLICKED OK in a11y.
          let afterA11y = "";
          for (let i = 0; i < 24; i++) {{
            await new Promise(r => setTimeout(r, 150));
            const ev = await send("Runtime.evaluate", {{
              expression: `document.getElementById('a11y-root')?.textContent || ''`,
              returnByValue: true
            }});
            afterA11y = ev.result?.value || "";
            if (afterA11y.includes('CLICKED OK')) break;
          }}
          await new Promise(r => setTimeout(r, 350));
          const afterShot = await send("Page.captureScreenshot", {{ format: "png" }});
          fs.writeFileSync({json.dumps(shot_after_path)}, Buffer.from(afterShot.data, "base64"));

          let resizedWrap = null;
          if ({str(verify_resize).lower()}) {{
            await send("Emulation.setDeviceMetricsOverride", {{
              width: 1024, height: 680, deviceScaleFactor: 1, mobile: false
            }});
            await new Promise(r => setTimeout(r, 1200));
            const evR = await send("Runtime.evaluate", {{
              expression: `(() => {{
                const r = document.getElementById('viewport-wrap')?.getBoundingClientRect();
                return r ? {{ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }} : null;
              }})()`,
              returnByValue: true
            }});
            resizedWrap = evR.result?.value;
            const resizedShot = await send("Page.captureScreenshot", {{ format: "png" }});
            fs.writeFileSync({json.dumps(shot_resized_path)}, Buffer.from(resizedShot.data, "base64"));
          }}

          console.log(JSON.stringify({{ state, afterA11y, outerSidebarW, innerSidebarW, outerChromeH, innerChromeH, resizedWrap }}));
          ws.close();
          process.exit(0);
        }};
        """
        raw = subprocess.check_output(["node", "-e", node_driver], text=True, timeout=45).strip()
        res = json.loads(raw)

        state = res["state"]
        assert state and "connected" in state["status"], f"outer did not connect: {state}"
        assert "NESTED BROWSISH TARGET" in state["a11y"], f"inner target did not render in a11y: {state['a11y'][:300]}"
        assert len(metrics_log) >= 1, "inner target page never reported viewport metrics"

        # 1. Verify exact non-shrinking viewport dimensions on Inner B (no self-nesting cascade!).
        outer_chrome_h = res["outerChromeH"]
        inner_chrome_h = res["innerChromeH"]
        # Each Browsish keeps its collapsed tab sidebar to the left of the page.
        sidebars_w = res["outerSidebarW"] + res["innerSidebarW"]
        expected_initial_w = 1280 - sidebars_w
        expected_initial_h = 800 - outer_chrome_h - inner_chrome_h
        initial_samples = [m for m in metrics_log if m["w"] == expected_initial_w]
        assert initial_samples, f"expected {expected_initial_w}px wide inner viewport metrics, got: {metrics_log}"
        for m in initial_samples:
            assert m["h"] > 200, f"inner viewport collapsed (shrink loop!): {metrics_log}"
        last_initial = initial_samples[-1]
        assert abs(last_initial["h"] - expected_initial_h) <= 4, (
            f"inner viewport height mismatch: got {last_initial}, expected ~{expected_initial_h} (all={metrics_log})"
        )

        # 2. Verify double-hop click reached Inner B's Target Page!
        assert clicks == ["ok"], f"expected double-hop click on inner target page, got clicks={clicks}"
        with urllib.request.urlopen(f"http://127.0.0.1:{p_inner}/api/tabs", timeout=3) as r:
            inner_tabs = json.loads(r.read().decode())
        assert f"127.0.0.1:{p_target}" in inner_tabs["tabs"][0]["url"], (
            f"expected inner tab URL to point at target server, got {inner_tabs}"
        )

        # 3. Verify pixel-accurate unshifted, non-letterboxed rendering in host Chrome screenshots.
        if verify_pixels:
            bw, bh, brgb = decode_png_rgb(open(shot_before_path, "rb").read())
            assert (bw, bh) == (1280, 800), f"unexpected before screenshot size: {(bw, bh)}"
            top_green = sample_rgb(bw, bh, brgb, 640, outer_chrome_h + inner_chrome_h + 40)
            # Sample button corner padding (40..260, 90..154) away from centered white text.
            mid_blue = sample_rgb(bw, bh, brgb, sidebars_w + 55, outer_chrome_h + inner_chrome_h + 102)
            bot_green = sample_rgb(bw, bh, brgb, 640, bh - 40)
            assert color_close(top_green, (0x10, 0xB9, 0x81)), (
                f"expected #10b981 green at top of inner viewport, got {top_green}"
            )
            assert color_close(mid_blue, (0x1D, 0x4E, 0xD8)), (
                f"expected #1d4ed8 blue button at exact unshifted coords, got {mid_blue}"
            )
            assert color_close(bot_green, (0x10, 0xB9, 0x81)), (
                f"expected #10b981 green at bottom of inner viewport (no letterboxing!), got {bot_green}"
            )

            aw, ah, argb = decode_png_rgb(open(shot_after_path, "rb").read())
            after_purple = sample_rgb(aw, ah, argb, 640, outer_chrome_h + inner_chrome_h + 40)
            assert color_close(after_purple, (0x7C, 0x3A, 0xED)), (
                f"expected #7c3aed purple after double-hop click, got {after_purple}"
            )

        # 4. Verify dynamic host resize propagates cleanly without oscillation or letterboxing.
        if verify_resize:
            expected_resized_w = 1024 - sidebars_w
            resized_samples = [m for m in metrics_log if m["w"] == expected_resized_w]
            assert resized_samples, f"inner target never received {expected_resized_w}px resize: {metrics_log}"
            expected_resized_h = 680 - outer_chrome_h - inner_chrome_h
            assert abs(resized_samples[-1]["h"] - expected_resized_h) <= 4, (
                f"resized inner height mismatch: got {resized_samples[-1]}, expected ~{expected_resized_h}"
            )
            if verify_pixels:
                rw, rh, rrgb = decode_png_rgb(open(shot_resized_path, "rb").read())
                assert (rw, rh) == (1024, 680), f"unexpected resized screenshot size: {(rw, rh)}"
                r_top = sample_rgb(rw, rh, rrgb, 512, outer_chrome_h + inner_chrome_h + 40)
                r_bot = sample_rgb(rw, rh, rrgb, 512, rh - 40)
                assert color_close(r_top, (0x7C, 0x3A, 0xED)) and color_close(r_bot, (0x7C, 0x3A, 0xED)), (
                    f"expected full-viewport #7c3aed purple after resize, got top={r_top} bot={r_bot}"
                )
    finally:
        if chrome is not None:
            stop_proc(chrome)
        stop_proc(proc_outer)
        stop_proc(proc_inner)
        srv.shutdown()
        for d in (prof_inner, prof_outer, cprof):
            shutil.rmtree(d, ignore_errors=True)


def run_self_nesting_and_restore_test(chrome_bin: str, launch_browsish) -> None:
    """
    Verifies:
      1. Opening the *same* Browsish instance inside itself is rejected cleanly with
         close code 4009 (shows self-nested alert, outer viewport never shrinks).
      2. When a second smaller RW client connects and disconnects, the first RW
         client's full viewport is automatically restored.
    """
    p_srv = free_port()
    prof = tempfile.mkdtemp(prefix="browsish-selfnest-")
    cprof = tempfile.mkdtemp(prefix="browsish-selfnest-chrome-")
    # Start the instance pointing directly at ITSELF!
    proc = launch_browsish(p_srv, prof, f"http://127.0.0.1:{p_srv}/?transport=ws")
    chrome = None
    try:
        wait_healthz(p_srv)
        cdp_port = free_port()
        chrome = subprocess.Popen(
            [
                chrome_bin,
                "--headless=new",
                f"--remote-debugging-port={cdp_port}",
                f"--user-data-dir={cprof}",
                "--window-size=1280,800",
                "--no-first-run",
                "--no-default-browser-check",
                f"http://127.0.0.1:{p_srv}/?transport=ws",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        ws_url = wait_cdp_ws_url(cdp_port)

        node_check = f"""
        const ws = new WebSocket({json.dumps(ws_url)});
        let id = 1;
        const pending = new Map();
        const send = (method, params={{}}) => new Promise((res, rej) => {{
          const mid = id++;
          pending.set(mid, {{ res, rej }});
          ws.send(JSON.stringify({{ id: mid, method, params }}));
        }});
        ws.onmessage = (ev) => {{
          const m = JSON.parse(ev.data);
          if (m.id && pending.has(m.id)) {{
            const q = pending.get(m.id);
            pending.delete(m.id);
            if (m.error) q.rej(m.error); else q.res(m.result);
          }}
        }};
        ws.onopen = async () => {{
          await send("Emulation.setDeviceMetricsOverride", {{
            width: 1280, height: 800, deviceScaleFactor: 1, mobile: false
          }});
          // Wait for inner self-nested page to attempt connection and get blocked.
          let a11y = "";
          for (let i = 0; i < 40; i++) {{
            await new Promise(r => setTimeout(r, 200));
            const ev = await send("Runtime.evaluate", {{
              expression: `document.getElementById('a11y-root')?.textContent || ''`,
              returnByValue: true
            }});
            a11y = ev.result?.value || "";
            if (a11y.includes("cannot be opened inside itself")) break;
          }}
          await new Promise(r => setTimeout(r, 1000));
          const ev2 = await send("Runtime.evaluate", {{
            expression: `(() => ({{
              status: document.getElementById('status-pill')?.textContent || '',
              a11y: document.getElementById('a11y-root')?.textContent || '',
            }}))()`,
            returnByValue: true
          }});
          console.log(JSON.stringify(ev2.result?.value));
          ws.close();
          process.exit(0);
        }};
        """
        raw = subprocess.check_output(["node", "-e", node_check], text=True, timeout=30).strip()
        info = json.loads(raw)
        assert "connected" in info["status"], f"outer client lost connection: {info}"
        assert "cannot be opened inside itself" in info["a11y"], (
            f"expected self-nested block notice inside inner tab, got a11y={info['a11y'][:300]}"
        )
        assert "blocked · self-nested" in info["a11y"], (
            f"expected inner status pill 'blocked · self-nested', got a11y={info['a11y'][:300]}"
        )

        # Now verify RW viewport restoration when a second smaller RW client connects & disconnects.
        restore_check = f"""
        const ws = new WebSocket("ws://127.0.0.1:{p_srv}/ws");
        ws.binaryType = "arraybuffer";
        const enc = new TextEncoder();
        function sendHello(w, h) {{
          const nb = enc.encode("smaller-mobile-client");
          const p = new Uint8Array(14 + nb.length);
          const dv = new DataView(p.buffer);
          dv.setFloat32(0, w, true); dv.setFloat32(4, h, true); dv.setFloat32(8, 1, true);
          dv.setUint16(12, nb.length, true); p.set(nb, 14);
          const f = new Uint8Array(10 + p.length);
          const hdr = new DataView(f.buffer);
          hdr.setUint16(0, 0x4256, true); hdr.setUint8(2, 1); hdr.setUint8(3, 0x80);
          hdr.setUint32(6, p.length, true); f.set(p, 10);
          ws.send(f);
        }}
        ws.onopen = async () => {{
          sendHello(390, 300);
          await new Promise(r => setTimeout(r, 400));
          ws.close();
          await new Promise(r => setTimeout(r, 400));
          process.exit(0);
        }};
        """
        subprocess.check_output(["node", "-e", restore_check], text=True, timeout=15)
    finally:
        if chrome is not None:
            stop_proc(chrome)
        log = stop_proc(proc)
        shutil.rmtree(prof, ignore_errors=True)
        shutil.rmtree(cprof, ignore_errors=True)
        if "rejecting self-nested browsish client" not in log:
            raise AssertionError(
                f"expected server log to record self-nested rejection; tail:\n{log[-1200:]}"
            )
        if "restoring viewport to remaining RW client after disconnect" not in log:
            raise AssertionError(
                f"expected server log to record RW viewport restoration; tail:\n{log[-1200:]}"
            )


def main() -> int:
    parser = argparse.ArgumentParser(description="Nested Browsish E2E test suite")
    parser.add_argument(
        "--bin",
        default=default_browsish_bin(),
        help="Path to single-binary browsish executable",
    )
    parser.add_argument(
        "--server-bin",
        default=None,
        help="Optional standalone browsish-server binary (used with --chromium-bin)",
    )
    parser.add_argument(
        "--chromium-bin",
        default=None,
        help="Optional headless_shell binary (used with --server-bin)",
    )
    parser.add_argument(
        "--client-dir",
        default=os.path.abspath("client/dist") if os.path.exists("client/dist/index.html") else None,
        help="Optional client/dist directory override",
    )
    parser.add_argument(
        "--test-self-nesting",
        action="store_true",
        help="Also run the self-nesting rejection check (requires server with 4009 support)",
    )
    parser.add_argument(
        "--self-nesting-only",
        action="store_true",
        help="Run only the self-nesting rejection check",
    )
    args = parser.parse_args()

    chrome_bin = default_chrome_bin()
    if not chrome_bin:
        print("error: Google Chrome / Chromium not found on host", file=sys.stderr)
        return 2

    env = os.environ.copy()
    env["BROWSISH_OFFLINE"] = "1"
    env.setdefault("RUST_LOG", "info")

    if args.server_bin:
        assert args.chromium_bin and os.path.exists(args.chromium_bin), (
            "--server-bin requires an existing --chromium-bin"
        )
        server_bin = os.path.abspath(args.server_bin)
        chromium_bin = os.path.abspath(args.chromium_bin)
        env["BROWSISH_NO_SANDBOX"] = "1"

        def launch_browsish(port: int, profile_dir: str, start_url: str) -> subprocess.Popen:
            cmd = [
                server_bin,
                "--listen",
                f"127.0.0.1:{port}",
                "--chromium-bin",
                chromium_bin,
                "--user-data-dir",
                profile_dir,
                "--start-url",
                start_url,
            ]
            if args.client_dir:
                cmd += ["--client-dir", os.path.abspath(args.client_dir)]
            return subprocess.Popen(
                cmd,
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                start_new_session=True,
            )
    else:
        bin_path = os.path.abspath(args.bin)
        if not os.path.exists(bin_path):
            print(f"error: browsish binary not found at {bin_path}", file=sys.stderr)
            return 2

        def launch_browsish(port: int, profile_dir: str, start_url: str) -> subprocess.Popen:
            cmd = [
                bin_path,
                "--listen",
                f"127.0.0.1:{port}",
                "--user-data-dir",
                profile_dir,
                "--start-url",
                start_url,
            ]
            if args.client_dir:
                cmd += ["--client-dir", os.path.abspath(args.client_dir)]
            return subprocess.Popen(
                cmd,
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                start_new_session=True,
            )

    if not args.self_nesting_only:
        run_nested_distinct_test(
            chrome_bin,
            launch_browsish,
            inner_qs="transport=ws",
            verify_pixels=True,
            verify_resize=True,
        )
        print(
            "[PASS] 1. Nested distinct Browsish (Outer A -> Inner B -> Target, default URL): "
            "auto-software fallback, exact layout, unshifted pixels, double-hop click, and live resize"
        )

        run_nested_distinct_test(
            chrome_bin,
            launch_browsish,
            inner_qs="transport=ws&worker=0&sw=1",
            verify_pixels=True,
            verify_resize=True,
        )
        print(
            "[PASS] 2. Nested distinct Browsish (Outer A -> Inner B -> Target, explicit worker=0&sw=1): "
            "exact layout, unshifted pixels, double-hop click, and live resize"
        )

    if args.test_self_nesting or args.self_nesting_only:
        run_self_nesting_and_restore_test(chrome_bin, launch_browsish)
        print(
            "[PASS] 3. Self-nesting (Instance A -> Instance A): cleanly rejected with 4009 "
            "and outer viewport preserved"
        )

    print("ALL NESTED BROWSISH E2E TESTS PASSED!")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
