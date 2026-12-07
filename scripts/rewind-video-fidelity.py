#!/usr/bin/env python3
"""Deterministic multi-node RewindVM video pixel-comparison harness for browsish.

Boots a fully deterministic Linux VM cluster under RewindVM (KVM or Apple Silicon HVF):
  - `fixture` (10.0.0.1): static HTTP server hosting the target HTML/MHTML fixture
  - `server`  (10.0.0.2): Linux `browsish` server rendering the fixture over BVS
  - `ref`     (10.0.0.3): Wayland (`seatd` + `labwc`) + stock Chromium loading the
                          fixture directly on `/dev/fb0` (ground-truth reference)
  - `client`  (10.0.0.4): Wayland (`seatd` + `labwc`) + stock Chromium loading the
                          browsish CanvasKit web client from `http://10.0.0.2:4747/?bare=1&dpr=1`

Both `ref` and `client` receive the exact same paravirtual Linux evdev HID wheel/pointer
events (`EV_REL / REL_WHEEL`) at identical virtual timestamps over a deterministic virtual
Ethernet switch (`--latency-ms`, `--jitter-us`). At every virtual frame tick, both nodes'
lossless `/dev/fb0` framebuffers are captured via `node.screenshot(...)`, then fed directly
into `video_fidelity compare` to emit:
  - `comparison.mp4` & `comparison_slowmo.mp4` (`[Reference | Browsish | Diff Heatmap]`)
  - `worst_frames.png` contact sheet
  - `report.json` with spatial SSIM, localized 32x32 tile error, motion-compensated
    temporal churn, and stutter metrics
  - Full RewindVM cluster recording (replayable with `rewind cluster replay`, scrubbable
    with `rewind open <cluster_id>`, and forkable at any artifact timestamp!).

Usage:
  REWIND_SDK=/Users/ramon/src/rewindvm/sdk/python \\
  python3 scripts/rewind-video-fidelity.py \\
    --fixture tests/fidelity/fixtures/08_nested_table_and_sticky_scroll.html \\
    --browsish-erofs /path/to/browsish-linux.erofs \\
    --desktop-erofs /path/to/playwright-wayland.erofs \\
    --out target/rewind-video-fidelity \\
    --latency-ms 25 --frames 90 --fps 30
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import os
import subprocess
import sys
import tempfile
from pathlib import Path

EV_SYN = 0x00
SYN_REPORT = 0x00
EV_REL = 0x02
REL_WHEEL = 0x08

LABWC_RC = """<?xml version="1.0"?>
<labwc_config>
  <core><decoration>client</decoration></core>
  <windowRules>
    <windowRule identifier="*"><action name="Maximize"/></windowRule>
  </windowRules>
</labwc_config>
"""

CDP_WAIT_READY_PY = r"""#!/usr/bin/env python3
import base64, hashlib, json, os, socket, struct, sys, time, urllib.parse, urllib.request

EXPECTED = os.environ["EXPECTED_URL_SUBSTR"]
REQUIRE_BROWSISH = os.environ.get("REQUIRE_BROWSISH_SCENE", "0") == "1"
FIXTURE_NAME = os.environ.get("FIXTURE_NAME", "")
CHROME_PID = int(os.environ["CHROME_PID"])

def ws_eval(ws_url: str, expr: str):
    u = urllib.parse.urlparse(ws_url)
    host = u.hostname or "127.0.0.1"
    port = u.port or 9222
    path = u.path + (f"?{u.query}" if u.query else "")
    key = base64.b64encode(os.urandom(16)).decode("ascii")
    s = socket.create_connection((host, port), timeout=5)
    try:
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            f"Upgrade: websocket\r\n"
            f"Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            f"Sec-WebSocket-Version: 13\r\n\r\n"
        )
        s.sendall(req.encode("ascii"))
        hdr = b""
        while b"\r\n\r\n" not in hdr:
            chunk = s.recv(4096)
            if not chunk:
                raise RuntimeError("ws handshake closed")
            hdr += chunk
        if b" 101 " not in hdr.split(b"\r\n", 1)[0]:
            raise RuntimeError(f"ws handshake failed: {hdr[:80]!r}")
        buf = bytearray(hdr.split(b"\r\n\r\n", 1)[1])

        payload = json.dumps({
            "id": 1,
            "method": "Runtime.evaluate",
            "params": {"expression": expr, "returnByValue": True},
        }).encode("utf-8")
        mask = os.urandom(4)
        frame = bytearray([0x81])
        n = len(payload)
        if n < 126:
            frame.append(0x80 | n)
        elif n < 65536:
            frame.append(0x80 | 126)
            frame.extend(struct.pack("!H", n))
        else:
            frame.append(0x80 | 127)
            frame.extend(struct.pack("!Q", n))
        frame.extend(mask)
        frame.extend(bytes(b ^ mask[i & 3] for i, b in enumerate(payload)))
        s.sendall(frame)

        def read_exact(k: int) -> bytes:
            while len(buf) < k:
                c = s.recv(4096)
                if not c:
                    raise RuntimeError("ws eof")
                buf.extend(c)
            out = bytes(buf[:k])
            del buf[:k]
            return out

        for _ in range(32):
            b0, b1 = read_exact(2)
            ln = b1 & 0x7F
            if ln == 126:
                ln = struct.unpack("!H", read_exact(2))[0]
            elif ln == 127:
                ln = struct.unpack("!Q", read_exact(8))[0]
            mkey = read_exact(4) if (b1 & 0x80) else None
            data = read_exact(ln)
            if mkey:
                data = bytes(b ^ mkey[i & 3] for i, b in enumerate(data))
            if (b0 & 0x0F) == 1:
                msg = json.loads(data.decode("utf-8"))
                if msg.get("id") == 1:
                    return msg.get("result", {}).get("result", {}).get("value")
    finally:
        s.close()
    return None

expr = (
    "(() => { const b = window.__browsish; if (!b || !b.getState) return null; "
    "const st = b.getState(); return { connected: !!st.connected, frameSeq: Number(st.frameSeq || 0), "
    "layers: Number(st.lastSceneLayers || 0), url: String(st.url || '') }; })()"
    if REQUIRE_BROWSISH
    else "({ ready: document.readyState === 'complete', href: String(location.href || '') })"
)

for _ in range(200):
    try:
        os.kill(CHROME_PID, 0)
    except OSError:
        print("chromium exited prematurely", file=sys.stderr)
        sys.exit(1)
    try:
        with urllib.request.urlopen("http://127.0.0.1:9222/json/list", timeout=2) as resp:
            targets = json.loads(resp.read().decode("utf-8"))
        for t in targets:
            if t.get("type") != "page":
                continue
            url = str(t.get("url") or "")
            if "chrome-error://" in url or EXPECTED not in url:
                continue
            ws = t.get("webSocketDebuggerUrl")
            if not ws:
                continue
            val = ws_eval(ws, expr)
            if not isinstance(val, dict):
                continue
            if REQUIRE_BROWSISH:
                if val.get("connected") and val.get("frameSeq", 0) > 0 and val.get("layers", 0) > 0 and FIXTURE_NAME in str(val.get("url", "")):
                    sys.exit(0)
            else:
                if val.get("ready") and EXPECTED in str(val.get("href", "")):
                    sys.exit(0)
    except Exception:
        pass
    time.sleep(0.25)

print(f"timed out waiting for presented fixture scene (expected={EXPECTED}, fixture={FIXTURE_NAME})", file=sys.stderr)
sys.exit(1)
"""

DESKTOP_START_SH = r"""#!/bin/sh
set -eu
export HOME=/tmp
export XDG_RUNTIME_DIR=/tmp/xdg
mkdir -p "$XDG_RUNTIME_DIR" /tmp/labwc
cp /build/labwc-rc.xml /tmp/labwc/rc.xml
seatd -u 0 -g 0 >/tmp/seatd.log 2>&1 &
sleep 0.2
WLR_BACKENDS=drm,libinput WLR_RENDERER=pixman WLR_LIBINPUT_NO_DEVICES=1 \
  labwc -C /tmp/labwc >/tmp/labwc.log 2>&1 &
for i in $(seq 1 80); do
  if [ -S "$XDG_RUNTIME_DIR/wayland-0" ]; then break; fi
  sleep 0.05
done
[ -S "$XDG_RUNTIME_DIR/wayland-0" ] || { echo "labwc wayland socket failed to start" >&2; exit 1; }
export WAYLAND_DISPLAY=wayland-0

# Wait for the target HTTP endpoint to answer before launching Chromium.
for i in $(seq 1 120); do
  if curl -fsS -o /dev/null "${READY_HTTP_URL}"; then break; fi
  sleep 0.25
done
curl -fsS -o /dev/null "${READY_HTTP_URL}" || { echo "target endpoint ${READY_HTTP_URL} unreachable" >&2; exit 1; }

CHROMIUM="$(command -v chromium || command -v google-chrome || find /nix/store -maxdepth 4 -name chrome -type f 2>/dev/null | head -n 1)"
[ -n "$CHROMIUM" ] || { echo "chromium binary not found" >&2; exit 1; }
"$CHROMIUM" \
  --ozone-platform=wayland --no-sandbox --disable-gpu --incognito --kiosk \
  --no-first-run --no-default-browser-check \
  --user-data-dir=/tmp/chrome-profile \
  --remote-debugging-port=9222 \
  --window-size="${DISPLAY_W},${DISPLAY_H}" \
  "${TARGET_URL}" >/tmp/chrome.log 2>&1 &
export CHROME_PID=$!

# Verify via CDP Runtime.evaluate that the page actually loaded (and for the browsish
# viewer, that it connected and presented a real BVS scene for the expected fixture).
python3 /build/cdp_wait_ready.py || { cat /tmp/chrome.log >&2 || true; exit 1; }

sleep 0.5
kill -0 "$CHROME_PID" 2>/dev/null || { echo "chromium exited right after load" >&2; exit 1; }
curl -fsS -X POST http://rewind/signal/ready >/dev/null 2>&1 || true
curl -fsS http://rewind/barrier/done >/dev/null 2>&1 || true
"""


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Deterministic RewindVM video fidelity runner")
    p.add_argument("--fixture", required=True, help="Local HTML/MHTML fixture file to test")
    p.add_argument("--out", default="target/rewind-video-fidelity", help="Output directory")
    p.add_argument("--browsish-erofs", default=os.environ.get("REWIND_BROWSISH_EROFS"), help="Linux EROFS/rootfs containing `browsish` binary")
    p.add_argument("--desktop-erofs", default=os.environ.get("REWIND_DESKTOP_EROFS"), help="Linux EROFS/rootfs with labwc + seatd + Chromium")
    p.add_argument("--browsish-bin", default="/usr/local/bin/browsish", help="Path to browsish inside the server VM")
    p.add_argument("--video-fidelity-bin", default="target/debug/video_fidelity", help="Path to host `video_fidelity` binary")
    p.add_argument("--width", type=int, default=960)
    p.add_argument("--height", type=int, default=720)
    p.add_argument("--fps", type=int, default=30)
    p.add_argument("--frames", type=int, default=90)
    p.add_argument("--wheel-notches", type=int, default=-1, help="REL_WHEEL notch per scroll step (negative = down)")
    p.add_argument("--latency-ms", type=int, default=25, help="One-way virtual switch latency in ms (RTT = 2x)")
    p.add_argument("--jitter-us", type=int, default=500)
    p.add_argument("--min-ssim", type=float, default=None)
    p.add_argument("--max-tile-diff32", type=float, default=None)
    return p.parse_args()


async def run_cluster(args: argparse.Namespace) -> None:
    sdk_dir = os.environ.get("REWIND_SDK", "/Users/ramon/src/rewindvm/sdk/python")
    if sdk_dir not in sys.path:
        sys.path.insert(0, sdk_dir)
    from rewind import Cluster  # type: ignore

    fixture_path = Path(args.fixture).resolve()
    fixture_b64 = base64.b64encode(fixture_path.read_bytes()).decode("ascii")
    out_dir = Path(args.out).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    # Exclusively create a fresh run-owned directory so pre-existing PNGs in out_dir are never touched.
    run_frames_root = Path(tempfile.mkdtemp(prefix="run_", dir=out_dir))
    ref_dir = run_frames_root / "ref"
    cand_dir = run_frames_root / "cand"

    desktop_pkgs = [
        "nixpkgs#playwright-driver.browsers-chromium",
        "nixpkgs#labwc",
        "nixpkgs#seatd",
        "nixpkgs#dejavu_fonts",
        "nixpkgs#fontconfig",
        "nixpkgs#curl",
        "nixpkgs#python3",
    ]
    desktop_root = {"root": args.desktop_erofs} if args.desktop_erofs else {"packages": desktop_pkgs}
    server_root = {"root": args.browsish_erofs} if args.browsish_erofs else desktop_root

    fixture_url = f"http://10.0.0.1:8080/{fixture_path.name}"
    client_url = "http://10.0.0.2:4747/?bare=1&dpr=1&sw=1"
    fixture_dest = f"/build/site/{fixture_path.name}"

    async with Cluster(
        f"browsish-video-fidelity-{fixture_path.stem}",
        latency_ms=args.latency_ms,
        jitter_us=args.jitter_us,
        mem_mib=1024,
        stop_when="driver",
        max_virtual_ms=180_000,
        slice_us=250,
    ) as c:
        c.add_node(
            "fixture",
            [
                "/bin/sh",
                "-c",
                'mkdir -p /build/site && python3 -c "import base64,pathlib,sys; pathlib.Path(sys.argv[1]).write_bytes(base64.b64decode(pathlib.Path(sys.argv[2]).read_text()))" "$1" /build/fixture.b64 && cd /build/site && exec python3 -m http.server 8080 --bind 0.0.0.0',
                "fixture-start",
                fixture_dest,
            ],
            ip="10.0.0.1",
            role="service",
            mem_mib=256,
            files={"/build/fixture.b64": fixture_b64},
            packages=["nixpkgs#python3"] if not args.desktop_erofs else None,
            **({"root": args.desktop_erofs} if args.desktop_erofs else {}),
        )
        c.add_node(
            "server",
            [args.browsish_bin, "--listen", "0.0.0.0:4747", "--start-url", fixture_url],
            ip="10.0.0.2",
            role="service",
            mem_mib=1536,
            **server_root,
        )
        ref = c.add_node(
            "ref",
            ["/bin/sh", "/build/desktop_start.sh"],
            ip="10.0.0.3",
            role="service",
            mem_mib=1536,
            display=True,
            display_width=args.width,
            display_height=args.height,
            env=[
                f"DISPLAY_W={args.width}",
                f"DISPLAY_H={args.height}",
                f"TARGET_URL={fixture_url}",
                f"READY_HTTP_URL={fixture_url}",
                f"EXPECTED_URL_SUBSTR={fixture_path.name}",
                "REQUIRE_BROWSISH_SCENE=0",
            ],
            files={
                "/build/desktop_start.sh": DESKTOP_START_SH,
                "/build/cdp_wait_ready.py": CDP_WAIT_READY_PY,
                "/build/labwc-rc.xml": LABWC_RC,
            },
            **desktop_root,
        )
        client = c.add_node(
            "client",
            ["/bin/sh", "/build/desktop_start.sh"],
            ip="10.0.0.4",
            role="driver",
            mem_mib=1536,
            display=True,
            display_width=args.width,
            display_height=args.height,
            env=[
                f"DISPLAY_W={args.width}",
                f"DISPLAY_H={args.height}",
                f"TARGET_URL={client_url}",
                "READY_HTTP_URL=http://10.0.0.2:4747/",
                "EXPECTED_URL_SUBSTR=10.0.0.2:4747",
                "REQUIRE_BROWSISH_SCENE=1",
                f"FIXTURE_NAME={fixture_path.name}",
            ],
            files={
                "/build/desktop_start.sh": DESKTOP_START_SH,
                "/build/cdp_wait_ready.py": CDP_WAIT_READY_PY,
                "/build/labwc-rc.xml": LABWC_RC,
            },
            **desktop_root,
        )

        await c.start()
        await ref.wait_signal("ready", timeout_ms=120_000)
        await client.wait_signal("ready", timeout_ms=120_000)
        await c.advance(ms=2500)

        ref_dir.mkdir(parents=True, exist_ok=True)
        cand_dir.mkdir(parents=True, exist_ok=True)

        # Position pointer identically at viewport center on both nodes.
        cx, cy = args.width // 2, args.height // 2
        await ref.mouse_move(cx, cy, width=args.width, height=args.height)
        await client.mouse_move(cx, cy, width=args.width, height=args.height)
        await c.advance(ms=100)

        step_ms = max(1, round(1000.0 / max(1, args.fps)))
        pre = 5
        post = min(15, args.frames // 4)
        active = max(0, args.frames - pre - post)

        for i in range(args.frames):
            if pre <= i < pre + active:
                wheel = [(EV_REL, REL_WHEEL, args.wheel_notches), (EV_SYN, SYN_REPORT, 0)]
                await ref.send_hid(wheel)
                await client.send_hid(wheel)
            await c.advance(ms=step_ms)
            await ref.screenshot(ref_dir / f"frame_{i:04d}.png")
            await client.screenshot(cand_dir / f"frame_{i:04d}.png")

        await ref.release("done")
        await client.release("done")

        # When wheel scrolling was active with non-zero notches, verify at least one intermediate
        # frame changed on both desktops (valid single-color first viewports are still allowed).
        ref_paths = [ref_dir / f"frame_{i:04d}.png" for i in range(args.frames)]
        cand_paths = [cand_dir / f"frame_{i:04d}.png" for i in range(args.frames)]
        if active > 0 and args.wheel_notches != 0:
            ref_b0 = ref_paths[0].read_bytes()
            cand_b0 = cand_paths[0].read_bytes()
            scroll_observed = any(p.read_bytes() != ref_b0 for p in ref_paths[1:]) and any(
                p.read_bytes() != cand_b0 for p in cand_paths[1:]
            )
        else:
            scroll_observed = True

        cmd = [
            args.video_fidelity_bin,
            "compare",
            "--ref-dir",
            str(ref_dir),
            "--cand-dir",
            str(cand_dir),
            "--out-dir",
            str(out_dir),
            "--fps",
            str(args.fps),
        ]
        if args.min_ssim is not None:
            cmd.extend(["--min-ssim", str(args.min_ssim)])
        if args.max_tile_diff32 is not None:
            cmd.extend(["--max-tile-diff32", str(args.max_tile_diff32)])
        proc = subprocess.run(cmd)

        passed = scroll_observed and proc.returncode == 0
        run = await c.finish(verdict="passed" if passed else "failed")
        print(
            f"Recorded deterministic RewindVM cluster run: {run['id']} (verdict={'passed' if passed else 'failed'})",
            flush=True,
        )
        if not scroll_observed:
            raise RuntimeError(
                "No visual scroll change observed across frames on ref or client desktop"
            )
        if proc.returncode != 0:
            raise subprocess.CalledProcessError(proc.returncode, cmd)


if __name__ == "__main__":
    asyncio.run(run_cluster(parse_args()))
