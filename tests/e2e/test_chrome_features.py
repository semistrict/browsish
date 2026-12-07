#!/usr/bin/env python3
"""End-to-end verification for Milestones 1-4 against a running Browsish //chrome server."""

import argparse
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer


def http_json(base: str, path: str, method: str = "GET", body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = urllib.request.Request(f"{base}{path}", data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=20) as resp:
        return resp.status, json.loads(resp.read().decode("utf-8"))


def wait_healthz(base: str, timeout: float = 30.0):
    deadline = time.time() + timeout
    last_err = None
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{base}/healthz", timeout=2) as r:
                if r.status == 200:
                    return
        except Exception as e:
            last_err = e
        time.sleep(0.25)
    raise RuntimeError(f"Server did not become healthy at {base}: {last_err}")


def make_test_extension(ext_dir: str):
    os.makedirs(ext_dir, exist_ok=True)
    manifest = {
        "manifest_version": 3,
        "name": "Browsish E2E Test Extension",
        "version": "1.2.3",
        "description": "Verifies real Chrome MV3 extension loading and popup capture",
        "action": {
            "default_title": "Browsish E2E",
            "default_popup": "popup.html",
        },
        "permissions": ["storage"],
    }
    with open(os.path.join(ext_dir, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=2)
    with open(os.path.join(ext_dir, "popup.html"), "w") as f:
        f.write(
            "<!doctype html><html><body style='background:#0f172a;color:#38bdf8;font-family:sans-serif'>"
            "<h1 id='ext-title'>Browsish Extension Popup OK</h1></body></html>"
        )


def start_local_fixture_server():
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass

        def do_GET(self):
            html = (
                "<!doctype html><html><head><title>Browsish Chrome Test Page</title></head>"
                "<body><h1>Chrome E2E Page</h1>"
                "<script>"
                "window.__confirmResult = null;"
                "window.triggerConfirm = () => { window.__confirmResult = window.confirm('Allow E2E action?'); };"
                "window.triggerNotif = () => { new Notification('Hello from Chrome', { body: 'Live Web Notification' }); return 'sent'; };"
                "</script></body></html>"
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(html)))
            self.end_headers()
            self.wfile.write(html)

    srv = HTTPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, f"http://127.0.0.1:{port}/"


def run_suite(base: str):
    fixture_srv, fixture_url = start_local_fixture_server()
    ext_dir = tempfile.mkdtemp(prefix="browsish-test-ext-")
    try:
        make_test_extension(ext_dir)

        print("1. Checking /api/capabilities...")
        code, caps = http_json(base, "/api/capabilities")
        assert code == 200, caps
        assert caps.get("full_chrome") is True, f"Expected full_chrome=True, got {caps}"
        assert caps.get("extensions") is True, caps
        assert caps.get("permissions") is True, caps
        print("   PASS capabilities:", caps)

        print("2. Creating tab on fixture page & verifying chrome://settings...")
        code, created = http_json(base, "/api/tabs", method="POST", body={"url": fixture_url})
        assert code in (200, 201), created
        tab_id = created["tab_id"]

        code, settings_tab = http_json(
            base, "/api/tabs", method="POST", body={"url": "chrome://settings"}
        )
        assert code in (200, 201), settings_tab
        time.sleep(1.5)
        code, tabs_data = http_json(base, "/api/tabs")
        assert code == 200
        urls = [t["url"] for t in tabs_data["tabs"]]
        assert any("chrome://settings" in u for u in urls), f"chrome://settings not found in {urls}"
        print("   PASS chrome://settings opened in tab list:", urls)
        http_json(base, f"/api/tabs/{settings_tab['tab_id']}", method="DELETE")

        print("3. Verifying Permissions Policy API (PUT & GET /api/permissions)...")
        origin = fixture_url.rstrip("/")
        code, put_res = http_json(
            base,
            "/api/permissions",
            method="PUT",
            body={"origin": origin, "permission": "notifications", "setting": "allow"},
        )
        assert code == 200 and put_res.get("ok") is True, put_res
        code, perms = http_json(base, "/api/permissions")
        assert code == 200
        assert any(
            p.get("permission") == "notifications" and p.get("setting") == "allow"
            for p in perms.get("permissions", [])
        ), f"notifications allow not reflected in {perms}"
        print("   PASS HostContentSettingsMap persisted notifications=allow")

        print("4. Verifying Notifications API (test + click + dismiss)...")
        code, test_n = http_json(
            base,
            "/api/notifications/test",
            method="POST",
            body={"title": "E2E Alert", "body": "Pipeline test", "origin": origin},
        )
        assert code == 200 and test_n.get("ok") is True
        nid = test_n["notification"]["id"]
        code, notifs = http_json(base, "/api/notifications")
        assert any(n["id"] == nid for n in notifs["notifications"]), notifs
        code, click_res = http_json(base, f"/api/notifications/{nid}/click", method="POST")
        assert code == 200 and click_res["notification"]["state"] == "clicked"
        print("   PASS Notification store + click action verified")

        print("5. Verifying Chrome Extension install / list / action / disable / enable / uninstall...")
        code, inst = http_json(
            base,
            "/api/extensions/unpacked",
            method="POST",
            body={"path": ext_dir},
        )
        assert code == 200 and inst.get("ok") is True, inst
        ext_id = inst["extension"]["id"]
        assert inst["extension"]["name"] == "Browsish E2E Test Extension", inst
        assert inst["extension"]["location"] == "unpacked", inst

        code, exts = http_json(base, "/api/extensions")
        found = [e for e in exts.get("extensions", []) if e["id"] == ext_id]
        assert len(found) == 1 and found[0]["enabled"] is True, exts
        assert found[0]["action"]["popup_url"].endswith("/popup.html"), found[0]

        code, act = http_json(
            base,
            f"/api/extensions/{ext_id}/action",
            method="POST",
            body={"tab_id": tab_id},
        )
        assert code == 200 and act["result"] == "popup", act
        assert act["popup_url"].endswith("/popup.html"), act
        code, tabs_data = http_json(base, "/api/tabs")
        popup = [t for t in tabs_data["tabs"] if t["tab_id"] == act["popup_tab_id"]]
        assert popup and popup[0]["kind"] == "extension_popup", tabs_data
        print(f"   PASS Extension {ext_id} loaded & toolbar click opened popup target {act['popup_tab_id']}")
        code, closed = http_json(base, "/api/extensions/popup/close", method="POST", body={})
        assert code == 200 and closed.get("ok") is True, closed

        code, dis = http_json(base, f"/api/extensions/{ext_id}/disable", method="POST")
        assert code == 200 and dis.get("ok") is True
        code, exts = http_json(base, "/api/extensions")
        found = [e for e in exts.get("extensions", []) if e["id"] == ext_id]
        assert found and found[0]["enabled"] is False, found

        code, en = http_json(base, f"/api/extensions/{ext_id}/enable", method="POST")
        assert code == 200 and en.get("ok") is True

        code, rm = http_json(base, f"/api/extensions/{ext_id}", method="DELETE")
        assert code == 200 and rm.get("ok") is True
        code, exts = http_json(base, "/api/extensions")
        assert not any(e["id"] == ext_id for e in exts.get("extensions", [])), exts
        print("   PASS Extension disable / enable / uninstall verified")

        print("6. Verifying Mobile Emulation API (POST /api/tabs/{id}/emulation)...")
        code, emu = http_json(
            base,
            f"/api/tabs/{tab_id}/emulation",
            method="POST",
            body={"mobile": True},
        )
        assert code == 200 and emu.get("mobile") is True, emu
        code, emu2 = http_json(
            base,
            f"/api/tabs/{tab_id}/emulation",
            method="POST",
            body={"mobile": False},
        )
        assert code == 200 and emu2.get("mobile") is False, emu2
        print("   PASS Mobile/Desktop emulation toggle verified")

        print("7. Verifying live JS confirm() prompt + /api/prompts resolve + live Web Notification via CDP...")
        import base64, hashlib, socket, struct

        def ws_connect(host, port, path):
            s = socket.create_connection((host, port), timeout=10)
            key = base64.b64encode(os.urandom(16)).decode()
            req = (
                f"GET {path} HTTP/1.1\r\n"
                f"Host: {host}:{port}\r\n"
                f"Upgrade: websocket\r\n"
                f"Connection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {key}\r\n"
                f"Sec-WebSocket-Version: 13\r\n\r\n"
            )
            s.sendall(req.encode())
            buf = b""
            while b"\r\n\r\n" not in buf:
                chunk = s.recv(4096)
                if not chunk:
                    raise RuntimeError("WS handshake closed")
                buf += chunk
            assert b"101 " in buf.split(b"\r\n", 1)[0], buf
            return s

        def ws_send_text(s, txt):
            payload = txt.encode("utf-8")
            mask = os.urandom(4)
            hdr = bytearray([0x81])
            n = len(payload)
            if n < 126:
                hdr.append(0x80 | n)
            elif n < 65536:
                hdr.append(0x80 | 126)
                hdr.extend(struct.pack("!H", n))
            else:
                hdr.append(0x80 | 127)
                hdr.extend(struct.pack("!Q", n))
            hdr.extend(mask)
            masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
            s.sendall(bytes(hdr) + masked)

        from urllib.parse import urlparse
        parsed_base = urlparse(base)
        cdp_sock = ws_connect(parsed_base.hostname, parsed_base.port, f"/api/tabs/{tab_id}/cdp")
        try:
            # Trigger window.confirm() asynchronously (it blocks JS until resolved!)
            ws_send_text(cdp_sock, json.dumps({
                "id": 101,
                "method": "Runtime.evaluate",
                "params": {"expression": "setTimeout(() => window.triggerConfirm(), 10)"},
            }))
            pending_id = None
            for _ in range(30):
                _, pdata = http_json(base, "/api/prompts?state=pending")
                js_prompts = [p for p in pdata.get("prompts", []) if p.get("kind") == "javascript_dialog"]
                if js_prompts:
                    pending_id = js_prompts[-1]["id"]
                    break
                time.sleep(0.2)
            assert pending_id is not None, "Expected pending javascript_dialog prompt"
            code, res_p = http_json(
                base,
                f"/api/prompts/{pending_id}/resolve",
                method="POST",
                body={"action": "accept", "decided_by": "api"},
            )
            assert code == 200 and res_p["prompt"]["state"] == "accepted" and res_p["prompt"]["decided_by"] == "api", res_p
            print(f"   PASS Live JS confirm() opened prompt {pending_id} and resolved via API (decided_by=api)")

            # Trigger a real Chrome Web Notification (`new Notification(...)`) now that notifications=allow!
            ws_send_text(cdp_sock, json.dumps({
                "id": 102,
                "method": "Runtime.evaluate",
                "params": {"expression": "window.triggerNotif()"},
            }))
            found_live_notif = None
            for _ in range(25):
                _, ndata = http_json(base, "/api/notifications")
                matches = [n for n in ndata.get("notifications", []) if n.get("title") == "Hello from Chrome"]
                if matches:
                    found_live_notif = matches[0]
                    break
                time.sleep(0.2)
            assert found_live_notif is not None, f"Expected live Chrome Notification in /api/notifications, got {ndata}"
            print(f"   PASS Live Chrome Web Notification captured via NotificationDisplayService: {found_live_notif['id']}")

            # window.open(): Chrome opens the tab itself and Browsish adopts it, exactly once.
            opened_url = f"{fixture_url}?opened"
            ws_send_text(cdp_sock, json.dumps({
                "id": 103,
                "method": "Runtime.evaluate",
                "params": {"expression": f"window.open({json.dumps(opened_url)}, '_blank') !== null", "userGesture": True},
            }))
            opened = []
            for _ in range(25):
                _, tabs_data = http_json(base, "/api/tabs")
                opened = [t for t in tabs_data["tabs"] if t["url"] == opened_url]
                if opened:
                    break
                time.sleep(0.2)
            time.sleep(1.0)
            _, tabs_data = http_json(base, "/api/tabs")
            opened = [t for t in tabs_data["tabs"] if t["url"] == opened_url]
            assert len(opened) == 1 and opened[0]["kind"] == "tab", f"Expected one adopted window.open tab, got {tabs_data}"
            print(f"   PASS window.open() tab adopted once as target {opened[0]['tab_id']}")
        finally:
            cdp_sock.close()

        print("\nALL MILESTONE 1-4 E2E CHECKS PASSED!")
    finally:
        fixture_srv.shutdown()
        shutil.rmtree(ext_dir, ignore_errors=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base-url", help="Already running browsish server URL")
    parser.add_argument("--bin", help="Path to browsish //chrome binary to launch")
    parser.add_argument("--port", type=int, default=4848)
    args = parser.parse_args()

    if args.base_url:
        wait_healthz(args.base_url)
        run_suite(args.base_url)
        return

    if not args.bin:
        print("error: provide --base-url or --bin", file=sys.stderr)
        sys.exit(2)

    profile_dir = tempfile.mkdtemp(prefix="browsish-e2e-profile-")
    proc = subprocess.Popen(
        [
            args.bin,
            "--listen",
            f"127.0.0.1:{args.port}",
            "--user-data-dir",
            profile_dir,
            "--start-url",
            "about:blank",
            "--no-sandbox",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    try:
        base = f"http://127.0.0.1:{args.port}"
        wait_healthz(base, timeout=35.0)
        run_suite(base)
    finally:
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
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                if pgid is not None:
                    try:
                        os.killpg(pgid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                else:
                    proc.kill()
                proc.wait(timeout=5)
        if pgid is not None:
            try:
                os.killpg(pgid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        shutil.rmtree(profile_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
