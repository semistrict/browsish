#!/usr/bin/env python3
"""Extract the built Chrome DevTools frontend from a Chromium out/ directory.

Reads `gen/third_party/devtools-frontend/src/front_end/devtools_resources.grd`
produced by a Chromium build, copies every runtime file into the destination
directory, patches `devtools_app.html` and `inspector.html` for hosted same-origin
WSS/WS connections with the Browsish bridge scripts, and stamps a short `VERSION`
hash for cache busting.
"""

from __future__ import annotations

import argparse
import hashlib
import os
import re
import shutil
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

CSP_CONNECT_RE = re.compile(r"(connect-src\s+[^;\"]+)")


def patch_html(html: str, entrypoint_rel: str) -> str:
    """Widen connect-src for remote WSS/WS and inject the Browsish bridge scripts."""
    def widen_connect_src(match: re.Match[str]) -> str:
        val = match.group(1)
        tokens = set(val.split())
        additions = []
        if "ws:" not in tokens:
            additions.append("ws:")
        if "wss:" not in tokens:
            additions.append("wss:")
        return f"{val} {' '.join(additions)}" if additions else val

    patched = CSP_CONNECT_RE.sub(widen_connect_src, html, count=1)

    entry_tag = f'<script type="module" src="./{entrypoint_rel}"></script>'
    bridge_tags = (
        '<script src="./browsish_bridge.js"></script>\n'
        f"{entry_tag}\n"
        '<script type="module" src="./browsish_host_patch.js"></script>'
    )
    if entry_tag in patched and "./browsish_bridge.js" not in patched:
        patched = patched.replace(entry_tag, bridge_tags, 1)
    return patched


def resolve_front_end_dir(chromium_out: Path) -> Path:
    candidates = [
        chromium_out / "gen" / "third_party" / "devtools-frontend" / "src" / "front_end",
        chromium_out,
    ]
    for candidate in candidates:
        if (candidate / "devtools_resources.grd").is_file():
            return candidate
    raise FileNotFoundError(
        f"devtools_resources.grd not found under {chromium_out}"
    )


def extract(chromium_out: Path, output_dir: Path, bridge_dir: Path) -> tuple[int, int, str]:
    front_end_dir = resolve_front_end_dir(chromium_out)
    grd_path = front_end_dir / "devtools_resources.grd"
    tree = ET.parse(grd_path)

    if output_dir.exists():
        shutil.rmtree(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)

    hasher = hashlib.sha256()
    file_count = 0
    total_bytes = 0

    for include in tree.findall(".//include"):
        rel = include.attrib.get("file", "")
        if not rel or "${" in rel:
            continue
        if rel.endswith(".compressed"):
            rel = rel[: -len(".compressed")]
        src = front_end_dir / rel
        if not src.is_file():
            continue
        dst = output_dir / rel
        dst.parent.mkdir(parents=True, exist_ok=True)

        data = src.read_bytes()
        if rel == "devtools_app.html":
            data = patch_html(
                data.decode("utf-8"),
                "entrypoints/devtools_app/devtools_app.js",
            ).encode("utf-8")
        elif rel == "inspector.html":
            data = patch_html(
                data.decode("utf-8"),
                "entrypoints/inspector/inspector.js",
            ).encode("utf-8")

        dst.write_bytes(data)
        hasher.update(rel.encode("utf-8"))
        hasher.update(b"\0")
        hasher.update(hashlib.sha256(data).digest())
        file_count += 1
        total_bytes += len(data)

    for bridge_name in ("browsish_bridge.js", "browsish_host_patch.js"):
        src = bridge_dir / bridge_name
        if not src.is_file():
            raise FileNotFoundError(f"Missing bridge script: {src}")
        data = src.read_bytes()
        (output_dir / bridge_name).write_bytes(data)
        hasher.update(bridge_name.encode("utf-8"))
        hasher.update(b"\0")
        hasher.update(hashlib.sha256(data).digest())
        file_count += 1
        total_bytes += len(data)

    version = hasher.hexdigest()[:12]
    (output_dir / "VERSION").write_text(f"{version}\n", encoding="utf-8")
    return file_count, total_bytes, version


def main() -> int:
    repo_root = Path(__file__).resolve().parent.parent
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--chromium-out",
        required=True,
        type=Path,
        help="Path to Chromium out/<Dir> (or directly to gen/third_party/devtools-frontend/src/front_end)",
    )
    parser.add_argument(
        "--output",
        required=True,
        type=Path,
        help="Destination directory for extracted devtools-frontend assets",
    )
    parser.add_argument(
        "--bridge-dir",
        default=repo_root / "client" / "devtools",
        type=Path,
        help="Directory containing browsish_bridge.js and browsish_host_patch.js",
    )
    args = parser.parse_args()

    count, total_bytes, version = extract(args.chromium_out, args.output, args.bridge_dir)
    print(
        f"Extracted {count} DevTools frontend files ({total_bytes / (1024 * 1024):.2f} MiB, rev={version}) -> {args.output}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
