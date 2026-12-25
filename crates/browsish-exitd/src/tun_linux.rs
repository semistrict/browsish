#![cfg(target_os = "linux")]

use std::ffi::CString;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::process::Command;
use std::sync::Arc;

use tokio::io::unix::AsyncFd;
use tokio::sync::mpsc;
use tracing::{info, warn};

const IFF_TUN: libc::c_short = 0x0001;
const IFF_NO_PI: libc::c_short = 0x1000;
const TUNSETIFF: libc::c_ulong = 0x4004_54ca;

const EXIT_TABLE: &str = "53";
const EXIT_IPV4: &str = "100.64.240.1/24";
const EXIT_IPV6: &str = "fd7a:115c:b005::1/120";

#[repr(C)]
struct IfReq {
    ifr_name: [u8; 16],
    ifr_flags: libc::c_short,
    _pad: [u8; 22],
}

pub struct LinuxTunDevice {
    name: String,
    chrome_uid: u32,
    async_fd: Arc<AsyncFd<OwnedFd>>,
}

impl LinuxTunDevice {
    pub fn open(name: &str, chrome_uid: u32) -> io::Result<Self> {
        let path = CString::new("/dev/net/tun").unwrap();
        let raw_fd = unsafe { libc::open(path.as_ptr(), libc::O_RDWR | libc::O_NONBLOCK | libc::O_CLOEXEC) };
        if raw_fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let fd = unsafe { OwnedFd::from_raw_fd(raw_fd) };

        let mut ifr = IfReq {
            ifr_name: [0u8; 16],
            ifr_flags: IFF_TUN | IFF_NO_PI,
            _pad: [0u8; 22],
        };
        let bytes = name.as_bytes();
        let copy_len = bytes.len().min(15);
        ifr.ifr_name[..copy_len].copy_from_slice(&bytes[..copy_len]);

        let rc = unsafe { libc::ioctl(fd.as_raw_fd(), TUNSETIFF as _, &mut ifr) };
        if rc < 0 {
            return Err(io::Error::last_os_error());
        }

        let actual_name = std::str::from_utf8(
            &ifr.ifr_name[..ifr.ifr_name.iter().position(|&b| b == 0).unwrap_or(16)],
        )
        .unwrap_or(name)
        .to_owned();

        configure_tun_interface(&actual_name)?;
        // Ensure stale rule 5050 from any prior crash is cleaned up on startup.
        disable_chrome_exit_route();

        // SAFETY: an OwnedFd is an open descriptor, and stays the same one until it is dropped.
        let async_fd = Arc::new(unsafe { AsyncFd::register(fd) }?);
        info!(tun = %actual_name, chrome_uid, "opened Linux TUN device for desktop exit node");
        Ok(Self {
            name: actual_name,
            chrome_uid,
            async_fd,
        })
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn chrome_uid(&self) -> u32 {
        self.chrome_uid
    }

    /// Spawn background read/write pumps connecting this TUN fd to the given channels,
    /// stopping when `cancel` becomes `true`.
    pub fn spawn_pumps(
        &self,
        tun_in_tx: mpsc::Sender<Vec<u8>>,
        mut tun_out_rx: mpsc::Receiver<Vec<u8>>,
        mut cancel_rx: tokio::sync::watch::Receiver<bool>,
    ) {
        let fd_read = Arc::clone(&self.async_fd);
        let mut cancel_read = cancel_rx.clone();
        tokio::spawn(async move {
            let mut buf = vec![0u8; 65536];
            loop {
                let mut guard = tokio::select! {
                    biased;
                    _ = cancel_read.changed() => {
                        if *cancel_read.borrow() { break; }
                        continue;
                    }
                    res = fd_read.readable() => match res {
                        Ok(g) => g,
                        Err(err) => {
                            warn!(?err, "TUN readable wait failed");
                            break;
                        }
                    }
                };

                loop {
                    let n = unsafe {
                        libc::read(
                            fd_read.get_ref().as_raw_fd(),
                            buf.as_mut_ptr() as *mut libc::c_void,
                            buf.len(),
                        )
                    };
                    if n > 0 {
                        let pkt = buf[..n as usize].to_vec();
                        if tun_in_tx.try_send(pkt).is_err() {
                            // Channel full or closed.
                            if tun_in_tx.is_closed() {
                                return;
                            }
                        }
                    } else if n < 0 {
                        let err = io::Error::last_os_error();
                        if err.kind() == io::ErrorKind::WouldBlock {
                            guard.clear_ready();
                            break;
                        }
                        if err.kind() == io::ErrorKind::Interrupted {
                            continue;
                        }
                        warn!(?err, "TUN read failed");
                        return;
                    } else {
                        return;
                    }
                }
            }
        });

        let fd_write = Arc::clone(&self.async_fd);
        tokio::spawn(async move {
            loop {
                let pkt = tokio::select! {
                    biased;
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() { break; }
                        continue;
                    }
                    maybe_pkt = tun_out_rx.recv() => match maybe_pkt {
                        Some(p) => p,
                        None => break,
                    }
                };

                loop {
                    let mut guard = match fd_write.writable().await {
                        Ok(g) => g,
                        Err(err) => {
                            warn!(?err, "TUN writable wait failed");
                            return;
                        }
                    };
                    let n = unsafe {
                        libc::write(
                            fd_write.get_ref().as_raw_fd(),
                            pkt.as_ptr() as *const libc::c_void,
                            pkt.len(),
                        )
                    };
                    if n >= 0 {
                        break;
                    }
                    let err = io::Error::last_os_error();
                    if err.kind() == io::ErrorKind::WouldBlock {
                        guard.clear_ready();
                        continue;
                    }
                    if err.kind() == io::ErrorKind::Interrupted {
                        continue;
                    }
                    warn!(?err, "TUN write failed");
                    break;
                }
            }
        });
    }
}

/// RAII guard that activates Chrome UID policy routing through `exit0` (`table 53`)
/// while a desktop exit-node WebSocket is connected and unconditionally removes it
/// on drop so Chrome can never be blackholed.
pub struct RouteGuard {
    active: bool,
}

impl RouteGuard {
    pub fn activate(chrome_uid: u32) -> io::Result<Self> {
        enable_chrome_exit_route(chrome_uid)?;
        Ok(Self { active: true })
    }
}

impl Drop for RouteGuard {
    fn drop(&mut self) {
        if self.active {
            disable_chrome_exit_route();
            self.active = false;
        }
    }
}

fn run_ip(args: &[&str]) -> io::Result<()> {
    let out = Command::new("ip").args(args).output()?;
    if out.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr);
        Err(io::Error::other(format!(
            "ip {} failed: {}",
            args.join(" "),
            stderr.trim()
        )))
    }
}

fn run_ip_ignore(args: &[&str]) {
    let _ = Command::new("ip").args(args).output();
}

fn configure_tun_interface(dev: &str) -> io::Result<()> {
    run_ip(&["link", "set", "dev", dev, "mtu", "1500", "up"])?;
    run_ip(&["addr", "replace", EXIT_IPV4, "dev", dev])?;
    run_ip_ignore(&["-6", "addr", "replace", EXIT_IPV6, "dev", dev]);
    run_ip(&["route", "replace", "default", "dev", dev, "table", EXIT_TABLE])?;
    run_ip_ignore(&["-6", "route", "replace", "default", "dev", dev, "table", EXIT_TABLE]);
    Ok(())
}

pub fn enable_chrome_exit_route(chrome_uid: u32) -> io::Result<()> {
    disable_chrome_exit_route();
    let uid_range = format!("{chrome_uid}-{chrome_uid}");
    let browsish_port = std::env::var("BROWSISH_PORT").unwrap_or_else(|_| "4747".into());
    let mcp_port = std::env::var("BROWSISH_MCP_PORT").unwrap_or_else(|_| "4748".into());
    let exit_port = std::env::var("BROWSISH_EXIT_NODE_PORT").unwrap_or_else(|_| "4749".into());

    // Keep Worker-facing server replies on the container's direct main table.
    // Uses prefs 4970-4972 so they never collide with browsish-ctl Tailscale rules (4980-4990).
    for fam in ["-4", "-6"] {
        let _ = run_ip(&[fam, "rule", "add", "pref", "4970", "ipproto", "tcp", "sport", &browsish_port, "lookup", "main"]);
        let _ = run_ip(&[fam, "rule", "add", "pref", "4971", "ipproto", "tcp", "sport", &mcp_port, "lookup", "main"]);
        let _ = run_ip(&[fam, "rule", "add", "pref", "4972", "ipproto", "tcp", "sport", &exit_port, "lookup", "main"]);
    }

    // Route Chrome UID traffic into table 53 (exit0) ahead of Tailscale (5210-5270).
    run_ip(&["-4", "rule", "add", "pref", "5050", "uidrange", &uid_range, "lookup", EXIT_TABLE])?;
    run_ip_ignore(&["-6", "rule", "add", "pref", "5050", "uidrange", &uid_range, "lookup", EXIT_TABLE]);
    run_ip_ignore(&["route", "flush", "cache"]);
    info!(chrome_uid, "enabled Chrome exit-node policy route (pref 5050 -> table 53)");
    Ok(())
}

pub fn disable_chrome_exit_route() {
    for fam in ["-4", "-6"] {
        for pref in ["5050", "4970", "4971", "4972"] {
            for _ in 0..8 {
                let ok = Command::new("ip")
                    .args([fam, "rule", "del", "pref", pref])
                    .output()
                    .map(|o| o.status.success())
                    .unwrap_or(false);
                if !ok {
                    break;
                }
            }
        }
    }
    run_ip_ignore(&["route", "flush", "cache"]);
}
