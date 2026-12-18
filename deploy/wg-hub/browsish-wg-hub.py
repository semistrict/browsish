#!/usr/bin/env python3
"""browsish-wg-hub: dynamic per-container WireGuard peer provisioning daemon.

Runs on an ISP/residential Linux VPS alongside kernel WireGuard (`wg0`) and Caddy
(HTTPS reverse proxy). Each booting Browsish container sends ONLY its WireGuard
public key (`POST /v1/peers`); the hub allocates a unique /32 IP from a /16 subnet
(up to 65,533 concurrent containers), installs the peer live into `wg0`, persists
the lease table for crash/reboot recovery, and automatically reaps stale peers.
"""

from __future__ import annotations

import base64
import hmac
import ipaddress
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import unquote

CLIENT_ID_RE = re.compile(r"^[a-zA-Z0-9._:@-]{1,128}$")
WG_KEY_RE = re.compile(r"^[A-Za-z0-9+/]{42,44}=*$")


def is_valid_wg_key(value: str) -> bool:
    if not isinstance(value, str) or len(value) != 44 or not WG_KEY_RE.match(value):
        return False
    try:
        return len(base64.b64decode(value, validate=True)) == 32
    except Exception:
        return False


class PeerHub:
    def __init__(
        self,
        *,
        state_file: Path,
        wg_bin: str,
        wg_iface: str,
        subnet_cidr: str,
        server_pubkey: str,
        endpoint: str,
        public_ip: str | None,
        allowed_ips: list[str],
        mtu: int,
        keepalive: int,
        peer_ttl_seconds: int,
    ) -> None:
        self.state_file = state_file
        self.wg_bin = wg_bin
        self.wg_iface = wg_iface
        self.network = ipaddress.IPv4Network(subnet_cidr, strict=False)
        if self.network.prefixlen > 28:
            raise ValueError(f"Subnet too small: {subnet_cidr}")
        self.server_ip = str(self.network.network_address + 1)
        self.first_host = int(self.network.network_address) + 2
        self.last_host = int(self.network.broadcast_address) - 1
        self.server_pubkey = server_pubkey
        self.endpoint = endpoint
        self.public_ip = public_ip
        self.allowed_ips = allowed_ips
        self.mtu = mtu
        self.keepalive = keepalive
        self.peer_ttl_seconds = peer_ttl_seconds

        self._lock = threading.Lock()
        self._peers: dict[str, dict[str, Any]] = {}
        self._next_ip_int = self.first_host
        self._load_state()

    def _load_state(self) -> None:
        if not self.state_file.exists():
            return
        try:
            raw = json.loads(self.state_file.read_text(encoding="utf-8"))
        except Exception as exc:
            print(f"[browsish-wg-hub] warning: failed to read {self.state_file}: {exc}", file=sys.stderr)
            return
        peers = raw.get("peers") if isinstance(raw, dict) else None
        if not isinstance(peers, dict):
            return
        for client_id, entry in peers.items():
            if not isinstance(client_id, str) or not CLIENT_ID_RE.match(client_id):
                continue
            if not isinstance(entry, dict):
                continue
            ip = entry.get("ip")
            pub = entry.get("publicKey")
            if not isinstance(ip, str) or not isinstance(pub, str) or not is_valid_wg_key(pub):
                continue
            try:
                addr = ipaddress.IPv4Address(ip)
            except ValueError:
                continue
            if addr not in self.network or str(addr) == self.server_ip:
                continue
            self._peers[client_id] = {
                "clientId": client_id,
                "ip": str(addr),
                "publicKey": pub,
                "createdAt": float(entry.get("createdAt") or time.time()),
                "lastSeen": float(entry.get("lastSeen") or time.time()),
            }

    def _save_state_locked(self) -> None:
        self.state_file.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.state_file.with_suffix(".json.tmp")
        payload = json.dumps({"peers": self._peers}, indent=2, sort_keys=True) + "\n"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(fd, payload.encode("utf-8"))
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(tmp, self.state_file)

    def _wg_exec(self, args: list[str], *, check: bool = True) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [self.wg_bin, *args],
            check=check,
            text=True,
            capture_output=True,
            timeout=10,
        )

    def _wg_set_peer(self, public_key: str, ip: str) -> None:
        self._wg_exec(["set", self.wg_iface, "peer", public_key, "allowed-ips", f"{ip}/32"])

    def _wg_remove_peer(self, public_key: str) -> None:
        self._wg_exec(["set", self.wg_iface, "peer", public_key, "remove"], check=False)

    def _wg_handshakes(self) -> dict[str, int]:
        res = self._wg_exec(["show", self.wg_iface, "latest-handshakes"], check=False)
        out: dict[str, int] = {}
        if res.returncode != 0:
            return out
        for line in res.stdout.splitlines():
            parts = line.strip().split()
            if len(parts) >= 2:
                try:
                    out[parts[0]] = int(parts[1])
                except ValueError:
                    pass
        return out

    def reconcile_on_startup(self) -> int:
        with self._lock:
            now = time.time()
            restored = 0
            expired: list[str] = []
            for client_id, entry in self._peers.items():
                if self.peer_ttl_seconds > 0 and (now - entry["lastSeen"]) > self.peer_ttl_seconds:
                    expired.append(client_id)
                    continue
                self._wg_set_peer(entry["publicKey"], entry["ip"])
                restored += 1
            for client_id in expired:
                self._peers.pop(client_id, None)
            if expired:
                self._save_state_locked()
            return restored

    def _allocate_ip_locked(self) -> str:
        used = {p["ip"] for p in self._peers.values()}
        span = self.last_host - self.first_host + 1
        for offset in range(span):
            candidate_int = self.first_host + ((self._next_ip_int - self.first_host + offset) % span)
            candidate = str(ipaddress.IPv4Address(candidate_int))
            if candidate not in used:
                self._next_ip_int = self.first_host + ((candidate_int - self.first_host + 1) % span)
                return candidate
        raise RuntimeError("No free WireGuard tunnel IPs left in subnet")

    def upsert_peer(self, client_id: str, public_key: str) -> dict[str, Any]:
        if not CLIENT_ID_RE.match(client_id):
            raise ValueError("Invalid clientId")
        if not is_valid_wg_key(public_key):
            raise ValueError("Invalid WireGuard publicKey")

        with self._lock:
            now = time.time()
            # Ensure no other client holds this exact publicKey (WireGuard forbids duplicate keys).
            for other_id, other in list(self._peers.items()):
                if other_id != client_id and other["publicKey"] == public_key:
                    self._wg_remove_peer(public_key)
                    del self._peers[other_id]

            existing = self._peers.get(client_id)
            if existing:
                old_pub = existing["publicKey"]
                ip = existing["ip"]
                if old_pub != public_key:
                    self._wg_remove_peer(old_pub)
                self._wg_set_peer(public_key, ip)
                existing["publicKey"] = public_key
                existing["lastSeen"] = now
            else:
                ip = self._allocate_ip_locked()
                self._wg_set_peer(public_key, ip)
                self._peers[client_id] = {
                    "clientId": client_id,
                    "ip": ip,
                    "publicKey": public_key,
                    "createdAt": now,
                    "lastSeen": now,
                }
            self._save_state_locked()

            return {
                "clientId": client_id,
                "address": f"{ip}/32",
                "addresses": [f"{ip}/32"],
                "endpoint": self.endpoint,
                "peerPublicKey": self.server_pubkey,
                "allowedIps": self.allowed_ips,
                "mtu": self.mtu,
                "persistentKeepalive": self.keepalive,
                **({"publicIp": self.public_ip} if self.public_ip else {}),
            }

    def delete_peer(self, client_id: str) -> bool:
        if not CLIENT_ID_RE.match(client_id):
            return False
        with self._lock:
            existing = self._peers.pop(client_id, None)
            if not existing:
                return False
            self._wg_remove_peer(existing["publicKey"])
            self._save_state_locked()
            return True

    def list_peers(self) -> list[dict[str, Any]]:
        with self._lock:
            handshakes = self._wg_handshakes()
            items = []
            for entry in self._peers.values():
                items.append(
                    {
                        "clientId": entry["clientId"],
                        "address": f"{entry['ip']}/32",
                        "publicKey": entry["publicKey"],
                        "createdAt": int(entry["createdAt"]),
                        "lastSeen": int(entry["lastSeen"]),
                        "latestHandshake": handshakes.get(entry["publicKey"], 0),
                    }
                )
            return items

    def reap_stale_peers(self) -> int:
        if self.peer_ttl_seconds <= 0:
            return 0
        with self._lock:
            now = time.time()
            handshakes = self._wg_handshakes()
            removed = 0
            for client_id, entry in list(self._peers.items()):
                last_hs = handshakes.get(entry["publicKey"], 0)
                last_active = max(entry["lastSeen"], float(last_hs))
                if (now - last_active) > self.peer_ttl_seconds:
                    self._wg_remove_peer(entry["publicKey"])
                    del self._peers[client_id]
                    removed += 1
            if removed:
                self._save_state_locked()
            return removed

    def peer_count(self) -> int:
        with self._lock:
            return len(self._peers)


def make_handler(hub: PeerHub, token: str):
    expected_auth = f"Bearer {token}".encode("utf-8")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: Any) -> None:
            sys.stdout.write(f"[browsish-wg-hub] {self.address_string()} - {fmt % args}\n")
            sys.stdout.flush()

        def _send_json(self, status: int, body: Any) -> None:
            raw = (json.dumps(body) + "\n").encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _check_auth(self) -> bool:
            header = (self.headers.get("Authorization") or "").encode("utf-8")
            if not hmac.compare_digest(header, expected_auth):
                self._send_json(401, {"error": "unauthorized"})
                return False
            return True

        def do_GET(self) -> None:
            path = self.path.split("?", 1)[0]
            if path == "/healthz":
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "peers": hub.peer_count(),
                        "endpoint": hub.endpoint,
                        "publicIp": hub.public_ip,
                    },
                )
                return
            if path == "/v1/peers":
                if not self._check_auth():
                    return
                self._send_json(200, {"peers": hub.list_peers()})
                return
            self._send_json(404, {"error": "not_found"})

        def do_POST(self) -> None:
            path = self.path.split("?", 1)[0]
            if path != "/v1/peers":
                self._send_json(404, {"error": "not_found"})
                return
            if not self._check_auth():
                return
            try:
                length = int(self.headers.get("Content-Length") or "0")
            except ValueError:
                self._send_json(400, {"error": "invalid_content_length"})
                return
            if length <= 0 or length > 16_384:
                self._send_json(400, {"error": "invalid_body_size"})
                return
            try:
                payload = json.loads(self.rfile.read(length).decode("utf-8"))
            except Exception:
                self._send_json(400, {"error": "invalid_json"})
                return
            if not isinstance(payload, dict):
                self._send_json(400, {"error": "invalid_json"})
                return
            client_id = str(payload.get("clientId") or "").strip()
            public_key = str(payload.get("publicKey") or "").strip()
            try:
                lease = hub.upsert_peer(client_id, public_key)
            except ValueError as exc:
                self._send_json(400, {"error": str(exc)})
                return
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})
                return
            self._send_json(200, lease)

        def do_DELETE(self) -> None:
            path = self.path.split("?", 1)[0]
            if not path.startswith("/v1/peers/"):
                self._send_json(404, {"error": "not_found"})
                return
            if not self._check_auth():
                return
            client_id = unquote(path[len("/v1/peers/") :]).strip()
            removed = hub.delete_peer(client_id)
            self._send_json(200, {"ok": True, "removed": removed, "clientId": client_id})

    return Handler


def main() -> None:
    bind_host = os.environ.get("HUB_BIND_HOST", "127.0.0.1")
    bind_port = int(os.environ.get("HUB_BIND_PORT", "8443"))
    token = os.environ.get("HUB_API_TOKEN", "").strip()
    if not token:
        token_file = os.environ.get("HUB_API_TOKEN_FILE", "/etc/browsish-wg-hub/token")
        if Path(token_file).exists():
            token = Path(token_file).read_text(encoding="utf-8").strip()
    if not token:
        print("[browsish-wg-hub] HUB_API_TOKEN or HUB_API_TOKEN_FILE is required", file=sys.stderr)
        sys.exit(2)

    server_pubkey = os.environ.get("HUB_SERVER_PUBKEY", "").strip()
    if not server_pubkey:
        pub_file = os.environ.get("HUB_SERVER_PUBKEY_FILE", "/etc/browsish-wg-hub/server.pub")
        if Path(pub_file).exists():
            server_pubkey = Path(pub_file).read_text(encoding="utf-8").strip()
    if not is_valid_wg_key(server_pubkey):
        print("[browsish-wg-hub] valid HUB_SERVER_PUBKEY is required", file=sys.stderr)
        sys.exit(2)

    endpoint = os.environ.get("HUB_ENDPOINT", "").strip()
    if not endpoint:
        print("[browsish-wg-hub] HUB_ENDPOINT (host:port) is required", file=sys.stderr)
        sys.exit(2)

    allowed_raw = os.environ.get("HUB_ALLOWED_IPS", "0.0.0.0/0")
    allowed_ips = [c.strip() for c in allowed_raw.split(",") if c.strip()]
    hub = PeerHub(
        state_file=Path(os.environ.get("HUB_STATE_FILE", "/var/lib/browsish-wg-hub/peers.json")),
        wg_bin=os.environ.get("HUB_WG_BIN", "wg"),
        wg_iface=os.environ.get("HUB_WG_IFACE", "wg0"),
        subnet_cidr=os.environ.get("HUB_SUBNET", "10.99.0.0/16"),
        server_pubkey=server_pubkey,
        endpoint=endpoint,
        public_ip=os.environ.get("HUB_PUBLIC_IP", "").strip() or None,
        allowed_ips=allowed_ips or ["0.0.0.0/0"],
        mtu=int(os.environ.get("HUB_MTU", "1280")),
        keepalive=int(os.environ.get("HUB_KEEPALIVE", "25")),
        peer_ttl_seconds=int(os.environ.get("HUB_PEER_TTL_SECONDS", "86400")),
    )

    restored = hub.reconcile_on_startup()
    print(f"[browsish-wg-hub] reconciled {restored} peer(s) on {hub.wg_iface}; listening on {bind_host}:{bind_port}", flush=True)

    stop_event = threading.Event()

    def reaper_loop() -> None:
        interval = max(30, int(os.environ.get("HUB_REAP_INTERVAL_SECONDS", "600")))
        while not stop_event.wait(interval):
            try:
                reaped = hub.reap_stale_peers()
                if reaped:
                    print(f"[browsish-wg-hub] reaped {reaped} stale peer(s)", flush=True)
            except Exception as exc:
                print(f"[browsish-wg-hub] reaper error: {exc}", file=sys.stderr, flush=True)

    threading.Thread(target=reaper_loop, daemon=True).start()

    server = ThreadingHTTPServer((bind_host, bind_port), make_handler(hub, token))

    def handle_signal(_signum: int, _frame: Any) -> None:
        stop_event.set()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)
    server.serve_forever()


if __name__ == "__main__":
    main()
