"""Run with sudo on an idle runner. Uses a disposable local bucket, no production credentials."""
import http.client
import json
import pathlib
import uuid

token = pathlib.Path("/etc/browsish-runner/token").read_text().strip()
boot = uuid.uuid4().hex


def call(op, payload=None, *, path="/", expected=204, vm=boot):
    conn = http.client.HTTPConnection("127.0.0.1", 4751, timeout=100)
    headers = {"X-Runner-Key": token, "X-Runner-Id": vm, "X-Runner-Op": op}
    conn.request("GET" if op.isdigit() else "POST", path,
                 json.dumps(payload) if payload else None, headers)
    res = conn.getresponse()
    data = res.read()
    conn.close()
    if res.status != expected:
        raise RuntimeError(f"{op} returned {res.status}: {data[:250]!r}")
    print(op, res.status, flush=True)
    return data


try:
    call("start", {"maintenance": True})
    call("renew")
    call("start", {"maintenance": True}, expected=503)
    call("80", expected=400)
    call("4747", vm=uuid.uuid4().hex, expected=410)
    script = """
        test "$(cat)" = hello
        mkdir /bucket /www
        export CLADEFS_BUCKET_URL=file:///bucket CLADEFSD_TOKEN=1 CLADEFS_MASTER_KEY=$(printf '%064d' 1)
        cell=$(browsish-volume create 1073741824)
        test -f /run/cladefs/disks/$cell/volume.img
        browsish-volume delete "$cell" 1073741824
        echo browsish > /www/healthz
        httpd -p 4747 -h /www
    """
    result = json.loads(call("exec", {"args": ["sh", "-ec", script], "stdin": "hello"}, expected=200))
    if result["exitCode"] != 0:
        raise RuntimeError(result["stderr"])
    if call("4747", path="/healthz", expected=200) != b"browsish\n":
        raise RuntimeError("wrong guest response")
finally:
    call("stop")
call("renew", expected=410)
