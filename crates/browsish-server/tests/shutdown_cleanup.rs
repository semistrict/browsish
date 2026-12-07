#![cfg(unix)]

use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const FAKE_CHROMIUM_PY: &str = r#"#!/usr/bin/env python3
import base64
import hashlib
import json
import os
import signal
import socket
import sys
import threading

cdp_port = None
for arg in sys.argv[1:]:
    if arg.startswith("--remote-debugging-port="):
        cdp_port = int(arg.split("=", 1)[1])

if cdp_port is None:
    sys.exit(2)

sig_file = os.environ["FAKE_SIG_FILE"]
pid_file = os.environ["FAKE_PID_FILE"]
stop = threading.Event()

def on_term(_signum, _frame):
    with open(sig_file, "w") as f:
        f.write("got_sigterm")
    stop.set()
    os._exit(0)

signal.signal(signal.SIGTERM, on_term)

srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("127.0.0.1", cdp_port))
srv.listen(8)
srv.settimeout(0.2)

with open(pid_file, "w") as f:
    f.write(str(os.getpid()))

conns = []

def handle(conn):
    try:
        req = b""
        while b"\r\n\r\n" not in req:
            chunk = conn.recv(4096)
            if not chunk:
                return
            req += chunk
        head = req.decode("latin1")
        first_line = head.splitlines()[0]
        if "/json/list" in first_line:
            body = json.dumps([
                {
                    "type": "page",
                    "webSocketDebuggerUrl": f"ws://127.0.0.1:{cdp_port}/devtools/page/1",
                }
            ]).encode()
            resp = (
                b"HTTP/1.1 200 OK\r\n"
                b"Content-Type: application/json\r\n"
                + f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode()
                + body
            )
            conn.sendall(resp)
            conn.close()
            return
        ws_key = None
        for line in head.splitlines()[1:]:
            if line.lower().startswith("sec-websocket-key:"):
                ws_key = line.split(":", 1)[1].strip()
        if ws_key:
            accept = base64.b64encode(
                hashlib.sha1((ws_key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()
            ).decode()
            conn.sendall(
                (
                    "HTTP/1.1 101 Switching Protocols\r\n"
                    "Upgrade: websocket\r\n"
                    "Connection: Upgrade\r\n"
                    f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
                ).encode()
            )
            conns.append(conn)
            while not stop.is_set():
                try:
                    conn.settimeout(0.5)
                    data = conn.recv(4096)
                    if not data:
                        break
                except socket.timeout:
                    continue
    except Exception:
        pass

while not stop.is_set():
    try:
        conn, _ = srv.accept()
        threading.Thread(target=handle, args=(conn,), daemon=True).start()
    except socket.timeout:
        continue
"#;

struct CleanupGuard {
    dir: PathBuf,
    server: Option<Child>,
    child_pid: Option<u32>,
}

impl Drop for CleanupGuard {
    fn drop(&mut self) {
        if let Some(mut srv) = self.server.take() {
            let _ = srv.kill();
            let _ = srv.wait();
        }
        if let Some(pid) = self.child_pid {
            let _ = Command::new("kill")
                .args(["-KILL", &pid.to_string()])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn free_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
    listener.local_addr().unwrap().port()
}

fn pid_alive(pid: u32) -> bool {
    Command::new("kill")
        .args(["-0", &pid.to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

fn http_request(port: u16, req: &str) -> std::io::Result<String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port))?;
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    stream.write_all(req.as_bytes())?;
    let mut buf = String::new();
    let _ = stream.read_to_string(&mut buf);
    Ok(buf)
}

fn open_ws_connection(port: u16) -> TcpStream {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect /ws");
    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let req = format!(
        "GET /ws HTTP/1.1\r\n\
         Host: 127.0.0.1:{port}\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
         Sec-WebSocket-Version: 13\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).unwrap();
    let mut buf = [0u8; 512];
    let n = stream.read(&mut buf).unwrap();
    let head = String::from_utf8_lossy(&buf[..n]);
    assert!(
        head.starts_with("HTTP/1.1 101"),
        "expected WebSocket 101 upgrade, got: {head}"
    );
    stream
}

#[test]
fn sigterm_tears_down_external_chromium_even_with_open_ws_client() {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("browsish-shutdown-test-{stamp}"));
    fs::create_dir_all(&dir).unwrap();

    let fake_bin = dir.join("fake-headless-shell");
    let pid_file = dir.join("child.pid");
    let sig_file = dir.join("child.sig");
    fs::write(&fake_bin, FAKE_CHROMIUM_PY).unwrap();
    let mut perms = fs::metadata(&fake_bin).unwrap().permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&fake_bin, perms).unwrap();

    let port = free_port();
    let server = Command::new(env!("CARGO_BIN_EXE_browsish-server"))
        .args([
            "--listen",
            &format!("127.0.0.1:{port}"),
            "--chromium-bin",
            fake_bin.to_str().unwrap(),
            "--start-url",
            "about:blank",
        ])
        .env("FAKE_PID_FILE", &pid_file)
        .env("FAKE_SIG_FILE", &sig_file)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn browsish-server");

    let mut guard = CleanupGuard {
        dir: dir.clone(),
        server: Some(server),
        child_pid: None,
    };

    // Wait for /healthz
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Ok(resp) = http_request(
            port,
            &format!("GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"),
        ) && resp.contains("200 OK")
        {
            break;
        }
        assert!(Instant::now() < deadline, "browsish-server failed /healthz");
        std::thread::sleep(Duration::from_millis(50));
    }

    // Spawn a tab via POST /api/tabs so browsish-server launches fake-headless-shell.
    let body = r#"{"url":"about:blank","width":800,"height":600}"#;
    let create_req = format!(
        "POST /api/tabs HTTP/1.1\r\n\
         Host: 127.0.0.1:{port}\r\n\
         Content-Type: application/json\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n{body}",
        body.len()
    );
    let create_resp = http_request(port, &create_req).expect("POST /api/tabs");
    assert!(
        create_resp.contains("201 Created"),
        "expected 201 Created from /api/tabs, got: {create_resp}"
    );

    let child_pid: u32 = fs::read_to_string(&pid_file)
        .expect("fake-headless-shell should have written its PID")
        .trim()
        .parse()
        .unwrap();
    guard.child_pid = Some(child_pid);
    assert!(pid_alive(child_pid), "fake-headless-shell should be running");

    // Hold an active /ws connection open while sending SIGTERM to browsish-server.
    let _ws_conn = open_ws_connection(port);

    let server_pid = guard.server.as_ref().unwrap().id();
    let kill_status = Command::new("kill")
        .args(["-TERM", &server_pid.to_string()])
        .status()
        .expect("send SIGTERM to browsish-server");
    assert!(kill_status.success());

    // browsish-server must exit promptly with status 0 even with an open WS client.
    let exit_deadline = Instant::now() + Duration::from_secs(5);
    let exit_status = loop {
        if let Some(status) = guard.server.as_mut().unwrap().try_wait().unwrap() {
            guard.server = None;
            break status;
        }
        assert!(
            Instant::now() < exit_deadline,
            "browsish-server did not exit within 5s after SIGTERM"
        );
        std::thread::sleep(Duration::from_millis(50));
    };
    assert!(
        exit_status.success(),
        "expected browsish-server clean exit on SIGTERM, got {exit_status}"
    );

    // fake-headless-shell must have received SIGTERM and exited (not orphaned).
    let child_deadline = Instant::now() + Duration::from_secs(3);
    while pid_alive(child_pid) {
        assert!(
            Instant::now() < child_deadline,
            "fake-headless-shell (pid {child_pid}) was orphaned after browsish-server SIGTERM!"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    let sig_marker = fs::read_to_string(&sig_file).unwrap_or_default();
    assert_eq!(
        sig_marker, "got_sigterm",
        "expected child process to receive graceful SIGTERM"
    );
}

#[test]
fn delete_tab_terminates_external_chromium_gracefully() {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("browsish-delete-tab-test-{stamp}"));
    fs::create_dir_all(&dir).unwrap();

    let fake_bin = dir.join("fake-headless-shell");
    let pid_file = dir.join("child.pid");
    let sig_file = dir.join("child.sig");
    fs::write(&fake_bin, FAKE_CHROMIUM_PY).unwrap();
    let mut perms = fs::metadata(&fake_bin).unwrap().permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&fake_bin, perms).unwrap();

    let port = free_port();
    let server = Command::new(env!("CARGO_BIN_EXE_browsish-server"))
        .args([
            "--listen",
            &format!("127.0.0.1:{port}"),
            "--chromium-bin",
            fake_bin.to_str().unwrap(),
            "--start-url",
            "about:blank",
        ])
        .env("FAKE_PID_FILE", &pid_file)
        .env("FAKE_SIG_FILE", &sig_file)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn browsish-server");

    let mut guard = CleanupGuard {
        dir: dir.clone(),
        server: Some(server),
        child_pid: None,
    };

    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Ok(resp) = http_request(
            port,
            &format!("GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"),
        ) && resp.contains("200 OK")
        {
            break;
        }
        assert!(Instant::now() < deadline, "browsish-server failed /healthz");
        std::thread::sleep(Duration::from_millis(50));
    }

    let body = r#"{"url":"about:blank","width":800,"height":600}"#;
    let create_req = format!(
        "POST /api/tabs HTTP/1.1\r\n\
         Host: 127.0.0.1:{port}\r\n\
         Content-Type: application/json\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n{body}",
        body.len()
    );
    let create_resp = http_request(port, &create_req).expect("POST /api/tabs");
    assert!(create_resp.contains("201 Created"), "got: {create_resp}");

    let child_pid: u32 = fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    guard.child_pid = Some(child_pid);
    assert!(pid_alive(child_pid));

    let delete_req = format!(
        "DELETE /api/tabs/1 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    let delete_resp = http_request(port, &delete_req).expect("DELETE /api/tabs/1");
    assert!(delete_resp.contains("200 OK"), "got: {delete_resp}");

    let child_deadline = Instant::now() + Duration::from_secs(3);
    while pid_alive(child_pid) {
        assert!(
            Instant::now() < child_deadline,
            "fake-headless-shell (pid {child_pid}) survived DELETE /api/tabs/1"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(
        fs::read_to_string(&sig_file).unwrap_or_default(),
        "got_sigterm"
    );

    // Cleanly stop server via SIGTERM too.
    let server_pid = guard.server.as_ref().unwrap().id();
    let _ = Command::new("kill")
        .args(["-TERM", &server_pid.to_string()])
        .status();
    let exit_deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(status) = guard.server.as_mut().unwrap().try_wait().unwrap() {
            guard.server = None;
            assert!(status.success(), "got {status}");
            break;
        }
        assert!(Instant::now() < exit_deadline);
        std::thread::sleep(Duration::from_millis(50));
    }
}
