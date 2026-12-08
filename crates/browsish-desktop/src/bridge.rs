use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bvs_proto::bridge::{
    BridgeMsg, MAX_NM_PAYLOAD_BYTES, decode_bridge_msg, encode_bridge_msg,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tracing::{debug, info, warn};
use url::Url;

use crate::webauthn::{
    LocalTouchIdAuthenticator, WebAuthnError, parse_create_request_json, parse_get_request_json,
};

pub const VIRTUAL_WEBAUTHN_HOST: &str = "com.semistrict.browsish.webauthn";
pub const APPLE_PASSWORDS_HOST: &str = "com.apple.passwordmanager";

/// Strict allowlist of local macOS Chrome Native Messaging hosts that Browsish will ever bridge.
const ALLOWLISTED_NATIVE_HOSTS: &[(&str, &str)] = &[
    (APPLE_PASSWORDS_HOST, "Apple Passwords"),
    ("com.1password.1password", "1Password"),
    ("com.8bit.bitwarden", "Bitwarden"),
    ("org.keepassxc.keepassxc_browser", "KeePassXC"),
];

#[derive(Debug, Clone, Deserialize)]
pub struct LocalNativeManifest {
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub path: String,
    #[serde(default)]
    pub allowed_origins: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredHostInfo {
    pub name: String,
    pub label: String,
    pub installed: bool,
    /// `"ready" | "requires_entitlement" | "not_installed"`
    pub status: String,
    pub path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceBridgeState {
    Off,
    Connecting,
    Active,
    Error(String),
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceBridgeSnapshot {
    pub state: DeviceBridgeState,
    pub rtt_ms: Option<u64>,
    pub has_apple_browser_entitlement: bool,
    pub apple_passkeys_auth_state: String,
    pub apple_passkeys_available: bool,
    pub touch_id_available: bool,
    pub passkeys_backend: String,
    pub hosts: Vec<DiscoveredHostInfo>,
    pub active_channels: usize,
}

impl Default for DeviceBridgeSnapshot {
    fn default() -> Self {
        Self::probe_initial()
    }
}

impl DeviceBridgeSnapshot {
    pub fn probe_initial() -> Self {
        let caps = probe_caps();
        let hosts = discover_local_hosts(caps.apple_passwords_helper_allowed)
            .into_iter()
            .map(|(info, _)| info)
            .collect();
        Self {
            state: DeviceBridgeState::Off,
            rtt_ms: None,
            has_apple_browser_entitlement: caps.has_apple_browser_entitlement,
            apple_passkeys_auth_state: caps.apple_passkeys_auth_state,
            apple_passkeys_available: caps.apple_passkeys_available,
            touch_id_available: caps.touch_id_available,
            passkeys_backend: caps.active_backend,
            hosts,
            active_channels: 0,
        }
    }
}

#[derive(Debug, Clone)]
struct Caps {
    has_apple_browser_entitlement: bool,
    apple_passkeys_auth_state: String,
    apple_passkeys_available: bool,
    apple_passwords_helper_allowed: bool,
    touch_id_available: bool,
    active_backend: String,
}

fn probe_caps() -> Caps {
    #[cfg(target_os = "macos")]
    {
        let snap = crate::macos::apple_passkeys::probe_browser_entitlements();
        Caps {
            has_apple_browser_entitlement: snap.has_apple_browser_entitlement,
            apple_passkeys_auth_state: snap.apple_passkeys_auth_state,
            apple_passkeys_available: snap.apple_passkeys_available,
            apple_passwords_helper_allowed: snap.apple_passwords_helper_allowed,
            touch_id_available: snap.touch_id_available,
            active_backend: snap.active_backend,
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        Caps {
            has_apple_browser_entitlement: false,
            apple_passkeys_auth_state: "unsupported_os".into(),
            apple_passkeys_available: false,
            apple_passwords_helper_allowed: false,
            touch_id_available: false,
            active_backend: "local_fallback".into(),
        }
    }
}

/// Converts a Browsish instance capability URL (`https://<host>/i/<tok>`) into the
/// `/_browsish/bridge/ws` WebSocket URL (or passes through direct `ws://` / `wss://` URLs).
pub fn bridge_ws_url_for_base(base_url: &str) -> Option<String> {
    let trimmed = base_url.trim();
    if trimmed.starts_with("ws://") || trimmed.starts_with("wss://") {
        return Some(trimmed.to_owned());
    }
    let mut u = Url::parse(trimmed).ok()?;
    match u.scheme() {
        "https" => u.set_scheme("wss").ok()?,
        "http" => u.set_scheme("ws").ok()?,
        _ => return None,
    }
    let base_path = u.path().trim_end_matches('/');
    u.set_path(&format!("{base_path}/_browsish/bridge/ws"));
    u.set_query(None);
    u.set_fragment(None);
    Some(u.to_string())
}

fn manifest_search_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(home) = std::env::var("HOME") {
        dirs.push(
            PathBuf::from(&home)
                .join("Library")
                .join("Application Support")
                .join("Google")
                .join("Chrome")
                .join("NativeMessagingHosts"),
        );
        dirs.push(
            PathBuf::from(&home)
                .join("Library")
                .join("Application Support")
                .join("Chromium")
                .join("NativeMessagingHosts"),
        );
    }
    dirs.push(PathBuf::from("/Library/Google/Chrome/NativeMessagingHosts"));
    dirs.push(PathBuf::from("/Library/Application Support/Chromium/NativeMessagingHosts"));
    dirs
}

/// Discovers allowlisted local macOS password-manager native messaging hosts.
pub fn discover_local_hosts(
    apple_passwords_entitled: bool,
) -> Vec<(DiscoveredHostInfo, Option<LocalNativeManifest>)> {
    let dirs = manifest_search_dirs();
    let try_apple_env = std::env::var("BROWSISH_TRY_APPLE_PASSWORDS")
        .ok()
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));

    let mut out = Vec::new();
    for &(host_name, label) in ALLOWLISTED_NATIVE_HOSTS {
        let mut found: Option<LocalNativeManifest> = None;
        for dir in &dirs {
            let candidate = dir.join(format!("{host_name}.json"));
            let Ok(raw) = std::fs::read_to_string(&candidate) else {
                continue;
            };
            let Ok(manifest) = serde_json::from_str::<LocalNativeManifest>(&raw) else {
                continue;
            };
            if manifest.name == host_name && std::path::Path::new(&manifest.path).exists() {
                found = Some(manifest);
                break;
            }
        }

        let (installed, status, path) = match &found {
            Some(m) => {
                let st = if host_name == APPLE_PASSWORDS_HOST
                    && !apple_passwords_entitled
                    && !try_apple_env
                {
                    "requires_entitlement".to_owned()
                } else {
                    "ready".to_owned()
                };
                (true, st, Some(m.path.clone()))
            }
            None => (false, "not_installed".to_owned(), None),
        };

        out.push((
            DiscoveredHostInfo {
                name: host_name.to_owned(),
                label: label.to_owned(),
                installed,
                status,
                path,
            },
            found,
        ));
    }
    out
}

pub fn validate_host_origin(manifest: &LocalNativeManifest, origin: &str) -> bool {
    let normalized = origin.trim();
    if normalized.is_empty() {
        return false;
    }
    manifest.allowed_origins.iter().any(|allowed| allowed == normalized)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BridgeConfigCmd {
    ws_url: Option<String>,
}

pub struct DeviceBridgeHandle {
    cmd_tx: watch::Sender<BridgeConfigCmd>,
    snapshot: Arc<RwLock<DeviceBridgeSnapshot>>,
}

impl DeviceBridgeHandle {
    pub fn spawn(on_change: Arc<dyn Fn() + Send + Sync>) -> Self {
        let (cmd_tx, cmd_rx) = watch::channel(BridgeConfigCmd { ws_url: None });
        let snapshot = Arc::new(RwLock::new(DeviceBridgeSnapshot::probe_initial()));
        let snap_clone = Arc::clone(&snapshot);

        std::thread::Builder::new()
            .name("browsish-device-bridge".into())
            .spawn(move || {
                let rt = tokio::runtime::Builder::new_multi_thread()
                    .worker_threads(2)
                    .enable_all()
                    .build()
                    .expect("device-bridge tokio runtime");
                rt.block_on(run_bridge_manager(cmd_rx, snap_clone, on_change));
            })
            .expect("spawn device-bridge thread");

        Self { cmd_tx, snapshot }
    }

    /// Points the bridge at `ws_url` (or turns it off); the same target again changes nothing,
    /// so a live session is not torn down by being configured twice.
    pub fn configure(&self, ws_url: Option<String>) {
        self.cmd_tx.send_if_modified(|cmd| {
            if cmd.ws_url == ws_url {
                return false;
            }
            cmd.ws_url = ws_url;
            true
        });
    }

    pub fn snapshot(&self) -> DeviceBridgeSnapshot {
        self.snapshot.read().unwrap().clone()
    }
}

fn local_client_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Browsish Mac".to_owned())
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

async fn run_bridge_manager(
    mut cmd_rx: watch::Receiver<BridgeConfigCmd>,
    snapshot: Arc<RwLock<DeviceBridgeSnapshot>>,
    on_change: Arc<dyn Fn() + Send + Sync>,
) {
    let mut backoff = Duration::from_secs(1);

    loop {
        let cfg = cmd_rx.borrow().clone();
        let Some(ws_url) = cfg.ws_url else {
            {
                let mut s = snapshot.write().unwrap();
                s.state = DeviceBridgeState::Off;
                s.rtt_ms = None;
                s.active_channels = 0;
            }
            on_change();
            if cmd_rx.changed().await.is_err() {
                break;
            }
            backoff = Duration::from_secs(1);
            continue;
        };

        {
            let mut s = snapshot.write().unwrap();
            s.state = DeviceBridgeState::Connecting;
            s.rtt_ms = None;
        }
        on_change();

        let connect_fut = run_single_bridge_session(&ws_url, &mut cmd_rx, &snapshot, &on_change);
        match connect_fut.await {
            SessionOutcome::ConfigChanged => {
                backoff = Duration::from_secs(1);
                continue;
            }
            SessionOutcome::Closed => {
                backoff = Duration::from_secs(1);
            }
            SessionOutcome::Error(msg) => {
                warn!(error = %msg, "device bridge connection error; retrying");
                {
                    let mut s = snapshot.write().unwrap();
                    s.state = DeviceBridgeState::Error(msg);
                    s.rtt_ms = None;
                    s.active_channels = 0;
                }
                on_change();
            }
        }

        tokio::select! {
            _ = tokio::time::sleep(backoff) => {
                backoff = (backoff * 2).min(Duration::from_secs(15));
            }
            res = cmd_rx.changed() => {
                if res.is_err() {
                    break;
                }
                backoff = Duration::from_secs(1);
            }
        }
    }
}

enum SessionOutcome {
    ConfigChanged,
    Closed,
    Error(String),
}

struct ActiveCeremony {
    request_id: Value,
    canceled: Arc<AtomicBool>,
}

async fn run_single_bridge_session(
    ws_url: &str,
    cmd_rx: &mut watch::Receiver<BridgeConfigCmd>,
    snapshot: &Arc<RwLock<DeviceBridgeSnapshot>>,
    on_change: &Arc<dyn Fn() + Send + Sync>,
) -> SessionOutcome {
    let mut req = match ws_url.into_client_request() {
        Ok(req) => req,
        Err(err) => return SessionOutcome::Error(format!("invalid URL: {err}")),
    };
    crate::link_grants::attach_to(&mut req);
    let connect_res = tokio::select! {
        res = tokio_tungstenite::connect_async(req) => res,
        changed = cmd_rx.changed() => {
            return if changed.is_ok() { SessionOutcome::ConfigChanged } else { SessionOutcome::Closed };
        }
    };

    let (ws_stream, _) = match connect_res {
        Ok(pair) => pair,
        Err(err) => return SessionOutcome::Error(format!("connect failed: {err}")),
    };

    let (mut ws_sink, mut ws_rx) = ws_stream.split();

    let caps = probe_caps();
    let discovered = discover_local_hosts(caps.apple_passwords_helper_allowed);
    let mut manifests: HashMap<String, LocalNativeManifest> = HashMap::new();
    let mut available_hosts: Vec<String> = vec![VIRTUAL_WEBAUTHN_HOST.to_owned()];
    let mut host_infos = Vec::new();
    for (info, manifest) in discovered {
        if info.status == "ready" {
            available_hosts.push(info.name.clone());
        }
        if let Some(m) = manifest {
            manifests.insert(info.name.clone(), m);
        }
        host_infos.push(info);
    }

    let hello = encode_bridge_msg(&BridgeMsg::Hello {
        client_name: local_client_name(),
        available_hosts: available_hosts.clone(),
        webauthn_ready: true,
    });
    if let Err(err) = ws_sink.send(Message::Binary(hello.into())).await {
        return SessionOutcome::Error(format!("failed sending Hello: {err}"));
    }

    let ack = tokio::time::timeout(Duration::from_secs(10), async {
        while let Some(frame) = ws_rx.next().await {
            if let Ok(Message::Binary(bytes)) = frame {
                if let Ok(BridgeMsg::HelloAck { daemon_version }) = decode_bridge_msg(&bytes) {
                    return Ok(daemon_version);
                }
            }
        }
        Err("bridge closed before HelloAck".to_owned())
    })
    .await;

    match ack {
        Ok(Ok(ver)) => {
            info!(daemon_version = %ver, backend = %caps.active_backend, hosts = ?available_hosts, "device bridge connected");
        }
        Ok(Err(e)) => return SessionOutcome::Error(e),
        Err(_) => return SessionOutcome::Error("timed out waiting for HelloAck".into()),
    }

    {
        let mut s = snapshot.write().unwrap();
        s.state = DeviceBridgeState::Active;
        s.has_apple_browser_entitlement = caps.has_apple_browser_entitlement;
        s.apple_passkeys_auth_state = caps.apple_passkeys_auth_state.clone();
        s.apple_passkeys_available = caps.apple_passkeys_available;
        s.touch_id_available = caps.touch_id_available;
        s.passkeys_backend = caps.active_backend.clone();
        s.hosts = host_infos;
        s.active_channels = 0;
    }
    on_change();

    let (ws_out_tx, mut ws_out_rx) = mpsc::channel::<BridgeMsg>(256);
    let channels: Arc<Mutex<HashMap<u32, mpsc::Sender<Vec<u8>>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let active_ceremony: Arc<Mutex<Option<ActiveCeremony>>> = Arc::new(Mutex::new(None));
    let local_auth = Arc::new(LocalTouchIdAuthenticator::new(
        LocalTouchIdAuthenticator::default_store_path(),
    ));

    let mut ping_interval = tokio::time::interval(Duration::from_secs(5));
    ping_interval.tick().await;
    let mut last_activity = tokio::time::Instant::now();

    let outcome = loop {
        tokio::select! {
            biased;
            changed = cmd_rx.changed() => {
                break if changed.is_ok() { SessionOutcome::ConfigChanged } else { SessionOutcome::Closed };
            }
            _ = ping_interval.tick() => {
                if last_activity.elapsed() > Duration::from_secs(20) {
                    break SessionOutcome::Error("bridge heartbeat timed out".into());
                }
                let ping = encode_bridge_msg(&BridgeMsg::Ping { timestamp_ms: now_unix_ms() });
                if ws_sink.send(Message::Binary(ping.into())).await.is_err() {
                    break SessionOutcome::Error("bridge write failed".into());
                }
            }
            maybe_out = ws_out_rx.recv() => {
                let Some(msg) = maybe_out else { break SessionOutcome::Closed; };
                if let BridgeMsg::NmClose { channel_id, .. } = &msg {
                    channels.lock().unwrap().remove(channel_id);
                    snapshot.write().unwrap().active_channels = channels.lock().unwrap().len();
                    on_change();
                }
                let bytes = encode_bridge_msg(&msg);
                if ws_sink.send(Message::Binary(bytes.into())).await.is_err() {
                    break SessionOutcome::Error("bridge write failed".into());
                }
            }
            maybe_in = ws_rx.next() => {
                let Some(frame_res) = maybe_in else {
                    break SessionOutcome::Error("bridge closed by server".into());
                };
                match frame_res {
                    Ok(Message::Binary(bytes)) => {
                        last_activity = tokio::time::Instant::now();
                        match decode_bridge_msg(&bytes) {
                            Ok(BridgeMsg::Ping { timestamp_ms }) => {
                                let pong = encode_bridge_msg(&BridgeMsg::Pong { timestamp_ms });
                                if ws_sink.send(Message::Binary(pong.into())).await.is_err() {
                                    break SessionOutcome::Error("bridge pong failed".into());
                                }
                            }
                            Ok(BridgeMsg::Pong { timestamp_ms }) => {
                                let now = now_unix_ms();
                                if now >= timestamp_ms {
                                    snapshot.write().unwrap().rtt_ms = Some(now - timestamp_ms);
                                    on_change();
                                }
                            }
                            Ok(BridgeMsg::NmOpen { channel_id, host_name, origin }) => {
                                handle_nm_open(
                                    channel_id,
                                    &host_name,
                                    &origin,
                                    &caps,
                                    &manifests,
                                    &channels,
                                    &active_ceremony,
                                    &local_auth,
                                    &ws_out_tx,
                                );
                                snapshot.write().unwrap().active_channels = channels.lock().unwrap().len();
                                on_change();
                            }
                            Ok(BridgeMsg::NmData { channel_id, payload }) => {
                                let tx = channels.lock().unwrap().get(&channel_id).cloned();
                                if let Some(tx) = tx {
                                    let _ = tx.try_send(payload);
                                }
                            }
                            Ok(BridgeMsg::NmClose { channel_id, .. }) => {
                                channels.lock().unwrap().remove(&channel_id);
                                snapshot.write().unwrap().active_channels = channels.lock().unwrap().len();
                                on_change();
                            }
                            Ok(_) => {}
                            Err(err) => debug!(?err, "ignoring malformed bridge frame"),
                        }
                    }
                    Ok(Message::Ping(p)) => {
                        last_activity = tokio::time::Instant::now();
                        if ws_sink.send(Message::Pong(p)).await.is_err() {
                            break SessionOutcome::Error("bridge pong failed".into());
                        }
                    }
                    Ok(Message::Pong(_)) => {
                        last_activity = tokio::time::Instant::now();
                    }
                    Ok(Message::Close(_)) | Err(_) => {
                        break SessionOutcome::Error("bridge socket closed".into());
                    }
                    Ok(Message::Text(_)) | Ok(Message::Frame(_)) => {}
                }
            }
        }
    };

    // Tear down all active channels (and child native messaging hosts) cleanly on disconnect.
    channels.lock().unwrap().clear();
    if let Some(c) = active_ceremony.lock().unwrap().take() {
        c.canceled.store(true, Ordering::SeqCst);
    }
    snapshot.write().unwrap().active_channels = 0;
    on_change();
    let _ = ws_sink.send(Message::Close(None)).await;
    outcome
}

#[allow(clippy::too_many_arguments)]
fn handle_nm_open(
    channel_id: u32,
    host_name: &str,
    origin: &str,
    caps: &Caps,
    manifests: &HashMap<String, LocalNativeManifest>,
    channels: &Arc<Mutex<HashMap<u32, mpsc::Sender<Vec<u8>>>>>,
    active_ceremony: &Arc<Mutex<Option<ActiveCeremony>>>,
    local_auth: &Arc<LocalTouchIdAuthenticator>,
    ws_out_tx: &mpsc::Sender<BridgeMsg>,
) {
    if host_name == VIRTUAL_WEBAUTHN_HOST {
        // Strictly allow only our bundled Browsish WebAuthn proxy extension ID.
        if origin != "chrome-extension://iagklnaimhfefaiehblgbfcebkpllaom/" {
            warn!(origin = %origin, "rejected unauthorized origin for virtual webauthn host");
            let _ = ws_out_tx.try_send(BridgeMsg::NmClose {
                channel_id,
                reason: "origin_not_allowed".into(),
            });
            return;
        }
        let (in_tx, in_rx) = mpsc::channel::<Vec<u8>>(64);
        channels.lock().unwrap().insert(channel_id, in_tx);
        let _ = ws_out_tx.try_send(BridgeMsg::NmOpenOk { channel_id });
        tokio::spawn(run_virtual_webauthn_channel(
            channel_id,
            caps.clone(),
            in_rx,
            ws_out_tx.clone(),
            Arc::clone(active_ceremony),
            Arc::clone(local_auth),
        ));
        return;
    }

    let Some(manifest) = manifests.get(host_name).cloned() else {
        let _ = ws_out_tx.try_send(BridgeMsg::NmClose {
            channel_id,
            reason: "host_not_installed_or_not_allowed".into(),
        });
        return;
    };

    if !validate_host_origin(&manifest, origin) {
        warn!(host = %host_name, origin = %origin, "rejected native host origin not in local manifest");
        let _ = ws_out_tx.try_send(BridgeMsg::NmClose {
            channel_id,
            reason: "origin_not_allowed".into(),
        });
        return;
    }

    let try_apple_env = std::env::var("BROWSISH_TRY_APPLE_PASSWORDS")
        .ok()
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    if host_name == APPLE_PASSWORDS_HOST && !caps.apple_passwords_helper_allowed && !try_apple_env {
        info!(
            "gracefully declining com.apple.passwordmanager: Browsish.app does not yet carry {}",
            "com.apple.developer.web-browser.public-key-credential"
        );
        let _ = ws_out_tx.try_send(BridgeMsg::NmClose {
            channel_id,
            reason: "apple_entitlement_required".into(),
        });
        return;
    }

    let (in_tx, in_rx) = mpsc::channel::<Vec<u8>>(64);
    channels.lock().unwrap().insert(channel_id, in_tx);
    let origin_owned = origin.to_owned();
    let host_owned = host_name.to_owned();
    let out_tx = ws_out_tx.clone();
    tokio::spawn(run_external_native_host_channel(
        channel_id,
        host_owned,
        manifest.path,
        origin_owned,
        in_rx,
        out_tx,
    ));
}

async fn run_external_native_host_channel(
    channel_id: u32,
    host_name: String,
    binary_path: String,
    origin: String,
    mut in_rx: mpsc::Receiver<Vec<u8>>,
    ws_out_tx: mpsc::Sender<BridgeMsg>,
) {
    let mut cmd = Command::new(&binary_path);
    cmd.arg(&origin)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            warn!(host = %host_name, path = %binary_path, ?err, "failed spawning native host");
            let _ = ws_out_tx
                .send(BridgeMsg::NmClose {
                    channel_id,
                    reason: format!("spawn_failed: {err}"),
                })
                .await;
            return;
        }
    };

    // Give AMFI/macOS 25ms to reject launch constraints if applicable before reporting OpenOk.
    tokio::time::sleep(Duration::from_millis(25)).await;
    if let Ok(Some(status)) = child.try_wait() {
        #[cfg(unix)]
        let sig = std::os::unix::process::ExitStatusExt::signal(&status);
        #[cfg(not(unix))]
        let sig: Option<i32> = None;
        let reason = if sig == Some(9) && host_name == APPLE_PASSWORDS_HOST {
            warn!("com.apple.passwordmanager terminated by SIGKILL (AMFI launch constraint: Apple browser entitlement required)");
            "apple_entitlement_required".to_owned()
        } else {
            format!("host_exited_immediately({status})")
        };
        let _ = ws_out_tx
            .send(BridgeMsg::NmClose { channel_id, reason })
            .await;
        return;
    }

    if ws_out_tx
        .send(BridgeMsg::NmOpenOk { channel_id })
        .await
        .is_err()
    {
        return;
    }

    info!(channel_id, host = %host_name, "bridging local native messaging host");

    let mut child_stdin = child.stdin.take().unwrap();
    let mut child_stdout = child.stdout.take().unwrap();

    let reason = loop {
        tokio::select! {
            maybe_from_remote = in_rx.recv() => {
                let Some(payload) = maybe_from_remote else {
                    break "channel_closed".to_owned();
                };
                if payload.len() > MAX_NM_PAYLOAD_BYTES {
                    break "payload_too_large".to_owned();
                }
                let len = (payload.len() as u32).to_le_bytes();
                if child_stdin.write_all(&len).await.is_err()
                    || child_stdin.write_all(&payload).await.is_err()
                    || child_stdin.flush().await.is_err()
                {
                    break "host_stdin_closed".to_owned();
                }
            }
            res = read_child_nm_frame(&mut child_stdout) => {
                match res {
                    Ok(Some(payload)) => {
                        if ws_out_tx.send(BridgeMsg::NmData { channel_id, payload }).await.is_err() {
                            break "ws_closed".to_owned();
                        }
                    }
                    Ok(None) => {
                        let status = child.wait().await.ok();
                        #[cfg(unix)]
                        let sig = status.and_then(|s| std::os::unix::process::ExitStatusExt::signal(&s));
                        #[cfg(not(unix))]
                        let sig: Option<i32> = None;
                        if sig == Some(9) && host_name == APPLE_PASSWORDS_HOST {
                            break "apple_entitlement_required".to_owned();
                        }
                        break "host_eof".to_owned();
                    }
                    Err(err) => {
                        break format!("host_read_error: {err}");
                    }
                }
            }
        }
    };

    let _ = child.kill().await;
    let _ = ws_out_tx
        .send(BridgeMsg::NmClose { channel_id, reason })
        .await;
    info!(channel_id, host = %host_name, "closed local native messaging host");
}

async fn read_child_nm_frame<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut R,
) -> std::io::Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err),
    }
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 || len > MAX_NM_PAYLOAD_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("invalid child NM frame length {len}"),
        ));
    }
    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf).await?;
    Ok(Some(buf))
}

async fn run_virtual_webauthn_channel(
    channel_id: u32,
    caps: Caps,
    mut in_rx: mpsc::Receiver<Vec<u8>>,
    ws_out_tx: mpsc::Sender<BridgeMsg>,
    active_ceremony: Arc<Mutex<Option<ActiveCeremony>>>,
    local_auth: Arc<LocalTouchIdAuthenticator>,
) {
    let send_json = |ws_tx: &mpsc::Sender<BridgeMsg>, val: Value| {
        let payload = val.to_string().into_bytes();
        let tx = ws_tx.clone();
        async move {
            let _ = tx.send(BridgeMsg::NmData { channel_id, payload }).await;
        }
    };

    while let Some(raw) = in_rx.recv().await {
        let Ok(msg) = serde_json::from_slice::<Value>(&raw) else {
            continue;
        };
        let msg_type = msg.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match msg_type {
            "hello" => {
                send_json(
                    &ws_out_tx,
                    json!({
                        "type": "ready",
                        "webauthnReady": true,
                        "backend": caps.active_backend,
                        "hasAppleEntitlement": caps.has_apple_browser_entitlement,
                    }),
                )
                .await;
            }
            "isUvpaa" => {
                let request_id = msg.get("requestId").cloned().unwrap_or(Value::Null);
                let available = caps.apple_passkeys_available || caps.touch_id_available;
                send_json(
                    &ws_out_tx,
                    json!({
                        "type": "isUvpaaResult",
                        "requestId": request_id,
                        "isUvpaa": available,
                    }),
                )
                .await;
            }
            "cancel" => {
                let request_id = msg.get("requestId").cloned().unwrap_or(Value::Null);
                let guard = active_ceremony.lock().unwrap();
                if let Some(cur) = guard.as_ref() {
                    if cur.request_id == request_id {
                        cur.canceled.store(true, Ordering::SeqCst);
                    }
                }
            }
            "create" => {
                let request_id = msg.get("requestId").cloned().unwrap_or(Value::Null);
                let details = msg
                    .get("requestDetailsJson")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_owned();
                let canceled = Arc::new(AtomicBool::new(false));
                let busy = {
                    let mut guard = active_ceremony.lock().unwrap();
                    if guard.is_some() {
                        true
                    } else {
                        *guard = Some(ActiveCeremony {
                            request_id: request_id.clone(),
                            canceled: Arc::clone(&canceled),
                        });
                        false
                    }
                };
                if busy {
                    send_json(
                        &ws_out_tx,
                        json!({
                            "type": "createResult",
                            "requestId": request_id,
                            "error": {
                                "name": "NotAllowedError",
                                "message": "Another passkey prompt is already active",
                            }
                        }),
                    )
                    .await;
                    continue;
                }

                let ws_tx = ws_out_tx.clone();
                let ceremony_slot = Arc::clone(&active_ceremony);
                let auth = Arc::clone(&local_auth);
                let caps_c = caps.clone();
                tokio::task::spawn_blocking(move || {
                    let result = execute_create_ceremony(&details, &caps_c, &auth, &canceled);
                    {
                        let mut guard = ceremony_slot.lock().unwrap();
                        if guard.as_ref().is_some_and(|c| c.request_id == request_id) {
                            *guard = None;
                        }
                    }
                    let reply = match result {
                        Ok(resp_json) => json!({
                            "type": "createResult",
                            "requestId": request_id,
                            "responseJson": resp_json,
                        }),
                        Err(err) => json!({
                            "type": "createResult",
                            "requestId": request_id,
                            "error": err.to_json(),
                        }),
                    };
                    let _ = ws_tx.blocking_send(BridgeMsg::NmData {
                        channel_id,
                        payload: reply.to_string().into_bytes(),
                    });
                });
            }
            "get" => {
                let request_id = msg.get("requestId").cloned().unwrap_or(Value::Null);
                let details = msg
                    .get("requestDetailsJson")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_owned();
                let canceled = Arc::new(AtomicBool::new(false));
                let busy = {
                    let mut guard = active_ceremony.lock().unwrap();
                    if guard.is_some() {
                        true
                    } else {
                        *guard = Some(ActiveCeremony {
                            request_id: request_id.clone(),
                            canceled: Arc::clone(&canceled),
                        });
                        false
                    }
                };
                if busy {
                    send_json(
                        &ws_out_tx,
                        json!({
                            "type": "getResult",
                            "requestId": request_id,
                            "error": {
                                "name": "NotAllowedError",
                                "message": "Another passkey prompt is already active",
                            }
                        }),
                    )
                    .await;
                    continue;
                }

                let ws_tx = ws_out_tx.clone();
                let ceremony_slot = Arc::clone(&active_ceremony);
                let auth = Arc::clone(&local_auth);
                let caps_c = caps.clone();
                tokio::task::spawn_blocking(move || {
                    let result = execute_get_ceremony(&details, &caps_c, &auth, &canceled);
                    {
                        let mut guard = ceremony_slot.lock().unwrap();
                        if guard.as_ref().is_some_and(|c| c.request_id == request_id) {
                            *guard = None;
                        }
                    }
                    let reply = match result {
                        Ok(resp_json) => json!({
                            "type": "getResult",
                            "requestId": request_id,
                            "responseJson": resp_json,
                        }),
                        Err(err) => json!({
                            "type": "getResult",
                            "requestId": request_id,
                            "error": err.to_json(),
                        }),
                    };
                    let _ = ws_tx.blocking_send(BridgeMsg::NmData {
                        channel_id,
                        payload: reply.to_string().into_bytes(),
                    });
                });
            }
            _ => {}
        }
    }
}

fn verify_local_user(reason: &str, canceled: &Arc<AtomicBool>) -> Result<(), WebAuthnError> {
    #[cfg(target_os = "macos")]
    {
        crate::macos::apple_passkeys::authenticate_user_with_touch_id(reason, canceled)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (reason, canceled);
        Err(WebAuthnError::new(
            "NotSupportedError",
            "Local Touch ID verification requires macOS",
        ))
    }
}

/// Runs WebAuthn registration: prefers Apple Passkeys when entitled and available,
/// gracefully degrading to local Touch ID + P-256 fallback whenever unentitled or unsupported.
fn execute_create_ceremony(
    details_json: &str,
    caps: &Caps,
    local_auth: &LocalTouchIdAuthenticator,
    canceled: &Arc<AtomicBool>,
) -> Result<String, WebAuthnError> {
    let req = parse_create_request_json(details_json)?;

    #[cfg(target_os = "macos")]
    if caps.apple_passkeys_available {
        match crate::macos::apple_passkeys::perform_apple_passkeys_create(&req, canceled) {
            Ok(resp) => return Ok(resp.to_proxy_response_json()),
            Err(err) if err.should_fallback => {
                warn!(error = %err.message, "Apple Passkeys create unavailable; degrading to Touch ID fallback");
            }
            Err(err) => return Err(err),
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = caps;

    let resp = local_auth.create(&req, |reason| verify_local_user(reason, canceled))?;
    Ok(resp.to_proxy_response_json())
}

/// Runs WebAuthn assertion: prefers local Touch ID key if `allowCredentials` explicitly names
/// an existing fallback key, otherwise tries Apple Passkeys when entitled and gracefully degrades
/// to local Touch ID + P-256 fallback whenever unentitled or unsupported.
fn execute_get_ceremony(
    details_json: &str,
    caps: &Caps,
    local_auth: &LocalTouchIdAuthenticator,
    canceled: &Arc<AtomicBool>,
) -> Result<String, WebAuthnError> {
    let req = parse_get_request_json(details_json)?;

    let local_explicit_match = !req.allow_credential_ids.is_empty()
        && local_auth.has_credential_for(&req.rp_id, &req.allow_credential_ids);

    #[cfg(target_os = "macos")]
    if caps.apple_passkeys_available && !local_explicit_match {
        match crate::macos::apple_passkeys::perform_apple_passkeys_get(&req, canceled) {
            Ok(resp) => return Ok(resp.to_proxy_response_json()),
            Err(err) if err.should_fallback => {
                warn!(error = %err.message, "Apple Passkeys get unavailable; degrading to Touch ID fallback");
            }
            Err(err) => return Err(err),
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (caps, local_explicit_match);

    let resp = local_auth.get(&req, |reason| verify_local_user(reason, canceled))?;
    Ok(resp.to_proxy_response_json())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_bridge_ws_url_from_capability_base() {
        assert_eq!(
            bridge_ws_url_for_base("https://browsish.semistrict.com/i/abc123").as_deref(),
            Some("wss://browsish.semistrict.com/i/abc123/_browsish/bridge/ws")
        );
        assert_eq!(
            bridge_ws_url_for_base("ws://127.0.0.1:4749/bridge/ws").as_deref(),
            Some("ws://127.0.0.1:4749/bridge/ws")
        );
    }

    #[test]
    fn discovers_local_hosts_and_marks_apple_passwords_degraded_without_entitlement() {
        let hosts = discover_local_hosts(false);
        assert_eq!(hosts.len(), ALLOWLISTED_NATIVE_HOSTS.len());
        let apple = hosts
            .iter()
            .find(|(info, _)| info.name == APPLE_PASSWORDS_HOST)
            .unwrap();
        if apple.0.installed {
            assert_eq!(
                apple.0.status, "requires_entitlement",
                "Apple Passwords should gracefully report requires_entitlement when unentitled"
            );
        }
        // When entitled, installed Apple Passwords becomes ready immediately
        let hosts_entitled = discover_local_hosts(true);
        let apple_entitled = hosts_entitled
            .iter()
            .find(|(info, _)| info.name == APPLE_PASSWORDS_HOST)
            .unwrap();
        if apple_entitled.0.installed {
            assert_eq!(apple_entitled.0.status, "ready");
        }
    }

    #[test]
    fn validates_allowed_origins_strictly() {
        let manifest = LocalNativeManifest {
            name: "com.1password.1password".into(),
            description: "1Password".into(),
            path: "/bin/true".into(),
            allowed_origins: vec!["chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/".into()],
        };
        assert!(validate_host_origin(
            &manifest,
            "chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/"
        ));
        assert!(!validate_host_origin(
            &manifest,
            "chrome-extension://evil0000000000000000000000000000/"
        ));
        assert!(!validate_host_origin(&manifest, ""));
    }
}
