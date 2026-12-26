#!/usr/bin/env python3
"""A slow network for real traffic: everything one network namespace sends and receives.

Creates namespace NAME, joined to this one by a point-to-point link whose packets cross with a
one-way delay, a rate limit, a bounded queue and random loss. The kernels on both sides see an
ordinary slow link, so TCP and QUIC back off, retransmit and queue as they do on one. (`tc netem`
does the same, but Hotbed's VM kernels are built without it.)

The host is HOST_IP on the link, the namespace PEER_IP. A program is put behind the link with
`ip netns exec NAME ...`. `--forward PORT` makes 127.0.0.1:PORT here reach 127.0.0.1:PORT in the
namespace without crossing the link, for DevTools.

Speaks JSON lines. Stdin: a profile, `{"rtt_ms", "down_kbps", "up_kbps", "loss", "queue_ms",
"seed"}` (0 kbps is no limit; down is towards the namespace), which also zeroes the counters, or
`{}` to read them. Each line is answered with the counters so far. Ends, and removes the
namespace, when stdin closes. Needs root.
"""

import argparse
import collections
import fcntl
import json
import os
import random
import select
import socket
import struct
import subprocess
import sys
import threading
import time

TUNSETIFF = 0x400454CA
IFF_TUN_NO_PI = 0x0001 | 0x1000
MIN_QUEUE_BYTES = 30_000
MTU = 1500


def sh(*cmd):
    subprocess.run(cmd, check=True)


def open_tun(name):
    fd = os.open("/dev/net/tun", os.O_RDWR | os.O_NONBLOCK)
    fcntl.ioctl(fd, TUNSETIFF, struct.pack("16sH22x", name.encode(), IFF_TUN_NO_PI))
    return fd


class Direction:
    """One way across the link."""

    def __init__(self, src, dst):
        self.src, self.dst = src, dst
        self.configure(0, 0, 0, 0, 0)

    def configure(self, delay_s, kbps, loss, queue_ms, seed):
        self.delay_s = delay_s
        self.bytes_per_s = kbps * 125
        self.loss = loss
        self.queue_bytes = max(MIN_QUEUE_BYTES, self.bytes_per_s * queue_ms / 1000)
        self.random = random.Random(seed)
        self.free_at = 0.0
        self.flying = collections.deque()
        self.reset_counters()

    def reset_counters(self):
        self.bytes = self.packets = self.lost = self.overflowed = 0
        self.max_late_s = 0.0

    def take(self):
        """Moves waiting packets from the source onto the link."""
        while True:
            try:
                packet = os.read(self.src, 65536)
            except BlockingIOError:
                return
            now = time.monotonic()
            start = max(self.free_at, now)
            if self.bytes_per_s:
                if (start - now) * self.bytes_per_s + len(packet) > self.queue_bytes:
                    self.overflowed += 1
                    continue
                start += len(packet) / self.bytes_per_s
            self.free_at = start
            self.bytes += len(packet)
            self.packets += 1
            if self.random.random() < self.loss:
                self.lost += 1
                continue
            self.flying.append((start + self.delay_s, packet))

    def deliver(self):
        """Hands over every packet that has arrived."""
        now = time.monotonic()
        while self.flying and self.flying[0][0] <= now:
            due, packet = self.flying.popleft()
            self.max_late_s = max(self.max_late_s, now - due)
            try:
                os.write(self.dst, packet)
            except OSError:
                self.overflowed += 1

    def counters(self):
        return {
            "bytes": self.bytes,
            "packets": self.packets,
            "lost": self.lost,
            "overflowed": self.overflowed,
            "maxLateMs": round(self.max_late_s * 1000, 1),
        }


def forward(port, namespace):
    """Serves 127.0.0.1:port here from 127.0.0.1:port in `namespace`."""
    # A socket stays in the namespace it was made in; the thread then moves to the other one.
    listener = socket.create_server(("127.0.0.1", port))

    def copy(src, dst):
        try:
            while data := src.recv(65536):
                dst.sendall(data)
        except OSError:
            pass
        for s in (src, dst):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def serve():
        with open(f"/run/netns/{namespace}") as ns:
            os.setns(ns.fileno(), os.CLONE_NEWNET)
        while True:
            near, _ = listener.accept()
            try:
                far = socket.create_connection(("127.0.0.1", port))
            except OSError:
                near.close()
                continue
            for pair in ((near, far), (far, near)):
                threading.Thread(target=copy, args=pair, daemon=True).start()

    threading.Thread(target=serve, daemon=True).start()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    parser.add_argument("name")
    parser.add_argument("host_ip")
    parser.add_argument("peer_ip")
    parser.add_argument("--forward", type=int, action="append", default=[])
    args = parser.parse_args()

    near_name, far_name = f"{args.name}-a", f"{args.name}-b"
    near, far = open_tun(near_name), open_tun(far_name)
    inside = ("ip", "netns", "exec", args.name)
    sh("ip", "netns", "add", args.name)
    try:
        sh("ip", "link", "set", far_name, "netns", args.name)
        for where, dev, own, other in (
            ((), near_name, args.host_ip, args.peer_ip),
            (inside, far_name, args.peer_ip, args.host_ip),
        ):
            sh(*where, "ip", "addr", "add", own, "peer", other, "dev", dev)
            sh(*where, "ip", "link", "set", dev, "mtu", str(MTU), "up")
        sh(*inside, "ip", "link", "set", "lo", "up")
        for port in args.forward:
            forward(port, args.name)
        run(Direction(near, far), Direction(far, near))
    finally:
        sh("ip", "netns", "del", args.name)


def run(down, up):
    print(json.dumps({"ready": True}), flush=True)
    stdin = sys.stdin.fileno()
    pending = b""
    while True:
        due = min((d.flying[0][0] for d in (down, up) if d.flying), default=None)
        timeout = None if due is None else max(0, due - time.monotonic())
        readable = select.select([down.src, up.src, stdin], [], [], timeout)[0]
        for direction in (down, up):
            if direction.src in readable:
                direction.take()
            direction.deliver()
        if stdin in readable:
            data = os.read(stdin, 65536)
            if not data:
                return
            *lines, pending = (pending + data).split(b"\n")
            for line in lines:
                profile = json.loads(line)
                if profile:
                    delay_s = profile["rtt_ms"] / 2000
                    common = (profile["loss"], profile["queue_ms"])
                    down.configure(delay_s, profile["down_kbps"], *common, profile["seed"])
                    up.configure(delay_s, profile["up_kbps"], *common, profile["seed"] + 1)
                print(json.dumps({"down": down.counters(), "up": up.counters()}), flush=True)


if __name__ == "__main__":
    main()
