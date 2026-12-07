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
import re
import struct
import subprocess
import sys
import zlib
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
CHROME_PID=$!

# Verify Chromium stays alive and navigates a real page target (never chrome-error/about:blank).
# For the browsish client node (REQUIRE_BROWSISH_SCENE=1), also confirm the remote browsish
# server has a live tab loaded before signaling ready.
LOADED=0
for i in $(seq 1 160); do
  if ! kill -0 "$CHROME_PID" 2>/dev/null; then
    echo "chromium exited prematurely" >&2
    cat /tmp/chrome.log >&2 || true
    exit 1
  fi
  TARGETS="$(curl -fsS http://127.0.0.1:9222/json/list 2>/dev/null || true)"
  case "$TARGETS" in
    *"\"type\": \"page\""*"${EXPECTED_URL_SUBSTR}"*|*"\"type\":\"page\""*"${EXPECTED_URL_SUBSTR}"*)
      case "$TARGETS" in
        *"chrome-error://"*) ;;
        *)
          if [ "${REQUIRE_BROWSISH_SCENE:-0}" = "1" ]; then
            SRV_TARGETS="$(curl -fsS http://10.0.0.2:4747/api/tabs 2>/dev/null || true)"
            case "$SRV_TARGETS" in
              *"${FIXTURE_NAME}"*) LOADED=1; break ;;
            esac
          else
            LOADED=1
            break
          fi
          ;;
      esac
      ;;
  esac
  sleep 0.25
done
[ "$LOADED" = "1" ] || { echo "chromium never loaded ${EXPECTED_URL_SUBSTR}" >&2; cat /tmp/chrome.log >&2 || true; exit 1; }

sleep 1.0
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


_HARNESS_FRAME_RE = re.compile(r"^frame_\d+\.png$")


def _png_is_uniform_solid(png_path: Path) -> bool:
    """Returns True if an uncompressed RGB/RGBA PNG has only a single uniform pixel color."""
    data = png_path.read_bytes()
    if not data.startswith(b"\x89PNG\r\n\x1a\n"):
        return True
    pos = 8
    width = height = bit_depth = color_type = 0
    idat = bytearray()
    while pos + 8 <= len(data):
        length, ctype = struct.unpack(">I4s", data[pos : pos + 8])
        chunk = data[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if ctype == b"IHDR" and len(chunk) >= 13:
            width, height, bit_depth, color_type = struct.unpack(">IIBB", chunk[:10])
        elif ctype == b"IDAT":
            idat.extend(chunk)
        elif ctype == b"IEND":
            break
    if width == 0 or height == 0 or bit_depth != 8 or color_type not in (2, 6):
        return False
    bpp = 3 if color_type == 2 else 4
    raw = zlib.decompress(bytes(idat))
    stride = width * bpp
    if len(raw) < height * (stride + 1):
        return False
    prev = bytearray(stride)
    first_px: bytes | None = None
    for y in range(height):
        row_start = y * (stride + 1)
        filt = raw[row_start]
        cur = bytearray(raw[row_start + 1 : row_start + 1 + stride])
        if filt == 1:
            for i in range(bpp, stride):
                cur[i] = (cur[i] + cur[i - bpp]) & 0xFF
        elif filt == 2:
            for i in range(stride):
                cur[i] = (cur[i] + prev[i]) & 0xFF
        elif filt == 3:
            for i in range(stride):
                left = cur[i - bpp] if i >= bpp else 0
                cur[i] = (cur[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif filt == 4:
            for i in range(stride):
                a = cur[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                cur[i] = (cur[i] + pr) & 0xFF
        if first_px is None:
            first_px = bytes(cur[:bpp])
        for x in range(0, stride, bpp * 8):
            if bytes(cur[x : x + bpp]) != first_px:
                return False
        prev = cur
    return True


async def run_cluster(args: argparse.Namespace) -> None:
    sdk_dir = os.environ.get("REWIND_SDK", "/Users/ramon/src/rewindvm/sdk/python")
    if sdk_dir not in sys.path:
        sys.path.insert(0, sdk_dir)
    from rewind import Cluster  # type: ignore

    fixture_path = Path(args.fixture).resolve()
    fixture_b64 = base64.b64encode(fixture_path.read_bytes()).decode("ascii")
    out_dir = Path(args.out).resolve()
    # Keep each run's frames in a fresh run-owned directory so pre-existing PNGs in out_dir are never touched.
    run_frames_root = out_dir / f"run_{os.getpid()}"
    ref_dir = run_frames_root / "ref"
    cand_dir = run_frames_root / "cand"

    desktop_pkgs = [
        "nixpkgs#playwright-driver.browsers-chromium",
        "nixpkgs#labwc",
        "nixpkgs#seatd",
        "nixpkgs#dejavu_fonts",
        "nixpkgs#fontconfig",
        "nixpkgs#curl",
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
                "/build/labwc-rc.xml": LABWC_RC,
            },
            **desktop_root,
        )

        await c.start()
        await ref.wait_signal("ready", timeout_ms=120_000)
        await client.wait_signal("ready", timeout_ms=120_000)
        await c.advance(ms=2500)

        # Clean only harness-owned frame_NNNN.png files right before capturing this run's frames.
        for d in (ref_dir, cand_dir):
            d.mkdir(parents=True, exist_ok=True)
            for stale in d.iterdir():
                if stale.is_file() and _HARNESS_FRAME_RE.match(stale.name):
                    stale.unlink()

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

        # Verify both desktops actually painted non-blank content, and when wheel scrolling
        # was active with non-zero notches, verify at least one intermediate frame changed.
        ref_paths = [ref_dir / f"frame_{i:04d}.png" for i in range(args.frames)]
        cand_paths = [cand_dir / f"frame_{i:04d}.png" for i in range(args.frames)]
        ref_rendered = not _png_is_uniform_solid(ref_paths[0])
        cand_rendered = not _png_is_uniform_solid(cand_paths[0])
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

        passed = ref_rendered and cand_rendered and scroll_observed and proc.returncode == 0
        run = await c.finish(verdict="passed" if passed else "failed")
        print(
            f"Recorded deterministic RewindVM cluster run: {run['id']} (verdict={'passed' if passed else 'failed'})",
            flush=True,
        )
        if not (ref_rendered and cand_rendered):
            raise RuntimeError(
                f"Uniform blank desktop frame detected (ref_rendered={ref_rendered}, cand_rendered={cand_rendered})"
            )
        if not scroll_observed:
            raise RuntimeError(
                "No visual scroll change observed across frames on ref or client desktop"
            )
        if proc.returncode != 0:
            raise subprocess.CalledProcessError(proc.returncode, cmd)


if __name__ == "__main__":
    asyncio.run(run_cluster(parse_args()))
