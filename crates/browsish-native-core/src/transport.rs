use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use bvs_proto::{
    ClientMessage, ImageEncoding, MSG_DEFINE_DISPLAY_LIST, PatchBases, ServerMessage, TabInfo,
    decode_server_envelope, decode_server_message, encode_client_message,
};
use futures_util::{SinkExt, StreamExt};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

use crate::cloud::{
    CloudApiError, CloudInstance, build_http_client, create_instance, discover_cloud_auth,
    get_browser, list_instances, now_unix_secs, open_system_browser, refresh_session,
    sign_in_interactive,
};
use crate::config::{RemoteEndpoint, StoredCloudSession};
use crate::extensions::{
    ExtensionRecord, SurfaceSlot, click_extension_action, close_extension_popup, fetch_extensions,
    reload_extension, run_surface_stream, set_extension_enabled, toggle_extension_side_panel,
};
use crate::favicon::fetch_favicon_bytes;

pub const WS_CLOSE_SELF_NESTED: u16 = 4009;
/// The browser was put to sleep for lack of use (deploy/cloudflare/src/idle_policy.ts):
/// reconnecting would wake it, so the transport waits for a deliberate `connect`.
pub const WS_CLOSE_ASLEEP: u16 = 4011;
/// The tab a tab link showed has closed (crates/browsish-server/src/tab_link.rs).
pub const WS_CLOSE_TAB_CLOSED: u16 = 4012;
/// Another device already holds an active session for this user; prompt to take over or share.
pub const WS_CLOSE_SESSION_CONFLICT: u16 = 4013;
/// Another device took over this user's session; stay closed until the user acts.
pub const WS_CLOSE_SESSION_TAKEN_OVER: u16 = 4014;

/// How long a refused connection waits for the web view's page to renew access that ran out.
const ACCESS_RENEWAL_WAIT: Duration = Duration::from_secs(15);
/// How long one refused for want of any access waits for the web view's cookies: those a page
/// load just set can arrive after its view connects.
const ACCESS_ARRIVAL_WAIT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectionState {
    Disconnected,
    Discovering(String),
    Authenticating(String),
    LoadingInstances(String),
    WakingInstance { name: String, host: String },
    Connecting { name: String, host: String },
    WaitingForFirstFrame { name: String, host: String },
    Connected { name: String, host: String },
    Reconnecting { name: String, reason: String },
    /// The browser fell asleep for lack of use; nothing reconnects until the next `connect`.
    Asleep { name: String },
    /// Another device holds an active session; wait for user choice (take over or share).
    SessionConflict { name: String, reason: String },
    /// Another device took over this session; wait for user choice.
    SessionTakenOver { name: String, reason: String },
    /// The server closed the connection for good, with this close code.
    ClosedForGood { code: u16, reason: String },
    /// The connection could not be made, and nothing retries it until the next `connect`.
    Error(String),
}

impl ConnectionState {
    pub fn is_busy(&self) -> bool {
        matches!(
            self,
            Self::Discovering(_)
                | Self::Authenticating(_)
                | Self::LoadingInstances(_)
                | Self::WakingInstance { .. }
                | Self::Connecting { .. }
                | Self::WaitingForFirstFrame { .. }
                | Self::Reconnecting { .. }
        )
    }
}

#[derive(Debug)]
pub enum TransportEvent {
    State(ConnectionState),
    /// Emitted right after browser OAuth finishes so the desktop app can bring itself to the front.
    BringToFront,
    CloudReady {
        session: StoredCloudSession,
        instances: Vec<CloudInstance>,
        active_slug: String,
    },
    CloudInstanceTabs {
        slug: String,
        tabs: Vec<TabInfo>,
    },
    FaviconLoaded {
        url: String,
        bytes: Vec<u8>,
    },
    ExtensionsLoaded(Vec<ExtensionRecord>),
    SurfaceMessage {
        slot: SurfaceSlot,
        tab_id: u32,
        msg: ServerMessage,
        wire_bytes: usize,
    },
    SurfaceClosed {
        slot: SurfaceSlot,
        tab_id: u32,
    },
    Message {
        msg: ServerMessage,
        raw_frame: Arc<[u8]>,
        wire_bytes: usize,
    },
    /// Zstd-decompressed `MSG_DEFINE_DISPLAY_LIST` payload streamed zero-copy into Skia
    /// without materializing intermediate `Vec<PaintOp>` / `String` heap trees.
    RawDisplayList {
        display_list_id: u64,
        payload: Arc<[u8]>,
        raw_frame: Arc<[u8]>,
        /// The frame of the whole display list, if `raw_frame` is a patch.
        restored_frame: Option<Arc<[u8]>>,
        wire_bytes: usize,
    },
    /// Encoded PNG/JPEG/WebP image decoded off the UI thread into Metal-native BGRA8888 Premul.
    DecodedImage {
        image_id: u64,
        width: u32,
        height: u32,
        declared_w: u32,
        declared_h: u32,
        bgra_premul: Vec<u8>,
        raw_frame: Arc<[u8]>,
        wire_bytes: usize,
    },
}

#[derive(Debug)]
pub enum TransportCmd {
    Connect {
        endpoint: RemoteEndpoint,
        display_name: Option<String>,
        is_sleeping: bool,
        initial_url: Option<String>,
        initial_tab_id: Option<u32>,
        stored_session: Option<StoredCloudSession>,
        preferred_instance_slug: Option<String>,
    },
    CreateCloudInstance {
        session: StoredCloudSession,
        label: Option<String>,
    },
    FetchFavicon(String),
    RefreshExtensions,
    ClickExtensionAction {
        extension_id: String,
        tab_id: u32,
    },
    ToggleExtensionSidePanel {
        extension_id: String,
        tab_id: u32,
    },
    CloseExtensionPopup,
    ReloadExtension {
        extension_id: String,
    },
    SetExtensionEnabled {
        extension_id: String,
        enabled: bool,
    },
    OpenSurface {
        slot: SurfaceSlot,
        tab_id: u32,
        viewport: (f32, f32, f32),
    },
    CloseSurface {
        slot: SurfaceSlot,
    },
    SendSurface {
        slot: SurfaceSlot,
        msg: ClientMessage,
    },
    Disconnect,
    Send(ClientMessage),
    UpdateViewport {
        w: f32,
        h: f32,
        dpr: f32,
    },
}

pub struct TransportHandle {
    cmd_tx: mpsc::UnboundedSender<TransportCmd>,
}

impl TransportHandle {
    pub fn spawn(
        initial_viewport: (f32, f32, f32),
        wake_flag: Arc<AtomicBool>,
        on_wake: Arc<dyn Fn() + Send + Sync>,
    ) -> (Self, std::sync::mpsc::Receiver<TransportEvent>) {
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let (ev_tx, ev_rx) = std::sync::mpsc::channel();

        std::thread::Builder::new()
            .name("browsish-transport".into())
            .spawn(move || {
                let rt = tokio::runtime::Builder::new_multi_thread()
                    .worker_threads(2)
                    .enable_all()
                    .build()
                    .expect("failed to build tokio runtime");
                rt.block_on(transport_loop(
                    cmd_rx,
                    ev_tx,
                    wake_flag,
                    on_wake,
                    initial_viewport,
                ));
            })
            .expect("failed to spawn transport thread");

        (Self { cmd_tx }, ev_rx)
    }

    pub fn connect(
        &self,
        endpoint: RemoteEndpoint,
        display_name: Option<String>,
        is_sleeping: bool,
        initial_url: Option<String>,
        initial_tab_id: Option<u32>,
        stored_session: Option<StoredCloudSession>,
        preferred_instance_slug: Option<String>,
    ) {
        let _ = self.cmd_tx.send(TransportCmd::Connect {
            endpoint,
            display_name,
            is_sleeping,
            initial_url,
            initial_tab_id,
            stored_session,
            preferred_instance_slug,
        });
    }

    pub fn fetch_favicon(&self, url: String) {
        let _ = self.cmd_tx.send(TransportCmd::FetchFavicon(url));
    }

    pub fn refresh_extensions(&self) {
        let _ = self.cmd_tx.send(TransportCmd::RefreshExtensions);
    }

    pub fn click_extension_action(&self, extension_id: String, tab_id: u32) {
        let _ = self.cmd_tx.send(TransportCmd::ClickExtensionAction {
            extension_id,
            tab_id,
        });
    }

    pub fn toggle_extension_side_panel(&self, extension_id: String, tab_id: u32) {
        let _ = self.cmd_tx.send(TransportCmd::ToggleExtensionSidePanel {
            extension_id,
            tab_id,
        });
    }

    pub fn close_extension_popup(&self) {
        let _ = self.cmd_tx.send(TransportCmd::CloseExtensionPopup);
    }

    pub fn reload_extension(&self, extension_id: String) {
        let _ = self.cmd_tx.send(TransportCmd::ReloadExtension { extension_id });
    }

    pub fn set_extension_enabled(&self, extension_id: String, enabled: bool) {
        let _ = self
            .cmd_tx
            .send(TransportCmd::SetExtensionEnabled { extension_id, enabled });
    }

    pub fn open_surface(&self, slot: SurfaceSlot, tab_id: u32, viewport: (f32, f32, f32)) {
        let _ = self
            .cmd_tx
            .send(TransportCmd::OpenSurface { slot, tab_id, viewport });
    }

    pub fn close_surface(&self, slot: SurfaceSlot) {
        let _ = self.cmd_tx.send(TransportCmd::CloseSurface { slot });
    }

    pub fn send_surface(&self, slot: SurfaceSlot, msg: ClientMessage) {
        let _ = self.cmd_tx.send(TransportCmd::SendSurface { slot, msg });
    }

    pub fn create_cloud_instance(&self, session: StoredCloudSession, label: Option<String>) {
        let _ = self
            .cmd_tx
            .send(TransportCmd::CreateCloudInstance { session, label });
    }

    pub fn disconnect(&self) {
        let _ = self.cmd_tx.send(TransportCmd::Disconnect);
    }

    pub fn send(&self, msg: ClientMessage) {
        let _ = self.cmd_tx.send(TransportCmd::Send(msg));
    }

    pub fn update_viewport(&self, w: f32, h: f32, dpr: f32) {
        let _ = self.cmd_tx.send(TransportCmd::UpdateViewport { w, h, dpr });
    }
}

#[derive(Clone)]
struct Emitter {
    ev_tx: std::sync::mpsc::Sender<TransportEvent>,
    wake_flag: Arc<AtomicBool>,
    on_wake: Arc<dyn Fn() + Send + Sync>,
}

impl Emitter {
    fn emit(&self, event: TransportEvent) {
        if self.ev_tx.send(event).is_ok() {
            // Coalesce main-thread wakeups so bursts of BVS frames don't flood GCD.
            if !self.wake_flag.swap(true, Ordering::AcqRel) {
                (self.on_wake)();
            }
        }
    }
}

#[derive(Clone)]
struct PendingTarget {
    endpoint: RemoteEndpoint,
    display_name: String,
    stored_session: Option<StoredCloudSession>,
    preferred_instance_slug: Option<String>,
    needs_cloud_resolve: bool,
    instance_is_sleeping: bool,
}

async fn resolve_cloud_target(
    http: &reqwest::Client,
    pending: &PendingTarget,
    emitter: &Emitter,
) -> Result<(RemoteEndpoint, String, bool), String> {
    if !pending.needs_cloud_resolve || !pending.endpoint.should_probe_cloud_auth() {
        return Ok((
            pending.endpoint.clone(),
            pending.display_name.clone(),
            pending.instance_is_sleeping,
        ));
    }

    let origin = &pending.endpoint.origin;
    let host = pending.endpoint.display_host.clone();
    let t0 = Instant::now();
    emitter.emit(TransportEvent::State(ConnectionState::Discovering(
        host.clone(),
    )));

    let Some(discovery) = discover_cloud_auth(http, origin).await? else {
        tracing::info!(%host, ms = t0.elapsed().as_millis(), "direct browsish-server (no OAuth)");
        return Ok((pending.endpoint.clone(), host, false));
    };

    // 1. Try existing stored session (refreshing proactively if near expiry or on 401).
    let mut active_session: Option<StoredCloudSession> = None;
    let mut browser_status = None;

    if let Some(mut sess) = pending.stored_session.clone() {
        emitter.emit(TransportEvent::State(ConnectionState::LoadingInstances(
            host.clone(),
        )));
        if sess.expires_at_unix <= now_unix_secs().saturating_add(60) {
            if let Ok(refreshed) = refresh_session(http, &sess).await {
                sess = refreshed;
            }
        }
        match get_browser(http, origin, &sess.access_token, false).await {
            Ok(status) => {
                active_session = Some(sess);
                browser_status = Some(status);
            }
            Err(CloudApiError::Unauthorized) => {
                if let Ok(refreshed) = refresh_session(http, &sess).await {
                    if let Ok(status) = get_browser(http, origin, &refreshed.access_token, false).await {
                        active_session = Some(refreshed);
                        browser_status = Some(status);
                    }
                }
            }
            Err(CloudApiError::Other(err)) => return Err(err),
        }
    }

    // 2. If not authenticated yet, launch Bouncer OAuth PKCE in the system browser.
    let mut session = match active_session {
        Some(s) => s,
        None => {
            emitter.emit(TransportEvent::State(ConnectionState::Authenticating(
                host.clone(),
            )));
            let t_auth = Instant::now();
            let sess = sign_in_interactive(http, origin, &discovery, open_system_browser).await?;
            tracing::info!(%host, ms = t_auth.elapsed().as_millis(), "Bouncer OAuth sign-in complete");
            emitter.emit(TransportEvent::BringToFront);
            emitter.emit(TransportEvent::State(ConnectionState::LoadingInstances(
                host.clone(),
            )));
            sess
        }
    };

    let t_list = Instant::now();
    let status = match browser_status {
        Some(s) => s,
        None => get_browser(http, origin, &session.access_token, false)
            .await
            .map_err(|e| format!("failed to fetch cloud browser: {e}"))?,
    };
    let chosen = status.browser;
    tracing::info!(
        %host,
        instance_id = %chosen.instance_id,
        ms = t_list.elapsed().as_millis(),
        "fetched cloud browser"
    );

    let display_name = if chosen.label.trim().is_empty() {
        "Browser".to_owned()
    } else {
        chosen.label.clone()
    };
    let is_sleeping = !chosen.running;
    session.last_instance_slug = Some(chosen.slug.clone());

    emitter.emit(TransportEvent::CloudReady {
        session,
        instances: vec![chosen.clone()],
        active_slug: chosen.slug.clone(),
    });

    let ep = RemoteEndpoint::parse(&chosen.read_write_url)?;
    Ok((ep, display_name, is_sleeping))
}

#[allow(clippy::too_many_arguments)]
fn handle_aux_cmd(
    cmd: TransportCmd,
    http: &reqwest::Client,
    active_endpoint: Option<&RemoteEndpoint>,
    surfaces: &mut HashMap<SurfaceSlot, mpsc::UnboundedSender<ClientMessage>>,
    emitter: &Emitter,
) -> Option<TransportCmd> {
    match cmd {
        TransportCmd::FetchFavicon(url) => {
            let http_c = http.clone();
            let em_c = emitter.clone();
            tokio::spawn(async move {
                if let Some(bytes) = fetch_favicon_bytes(&http_c, &url).await {
                    em_c.emit(TransportEvent::FaviconLoaded { url, bytes });
                }
            });
            None
        }
        TransportCmd::RefreshExtensions => {
            if let Some(ep) = active_endpoint.cloned() {
                let http_c = http.clone();
                let em_c = emitter.clone();
                tokio::spawn(async move {
                    if let Ok(exts) = fetch_extensions(&http_c, &ep).await {
                        em_c.emit(TransportEvent::ExtensionsLoaded(exts));
                    }
                });
            }
            None
        }
        TransportCmd::ClickExtensionAction {
            extension_id,
            tab_id,
        } => {
            if let Some(ep) = active_endpoint.cloned() {
                let http_c = http.clone();
                let em_c = emitter.clone();
                tokio::spawn(async move {
                    if let Err(err) =
                        click_extension_action(&http_c, &ep, &extension_id, tab_id).await
                    {
                        tracing::warn!(%extension_id, %err, "extension action click failed");
                    }
                    if let Ok(exts) = fetch_extensions(&http_c, &ep).await {
                        em_c.emit(TransportEvent::ExtensionsLoaded(exts));
                    }
                });
            }
            None
        }
        TransportCmd::ToggleExtensionSidePanel {
            extension_id,
            tab_id,
        } => {
            if let Some(ep) = active_endpoint.cloned() {
                let http_c = http.clone();
                tokio::spawn(async move {
                    if let Err(err) =
                        toggle_extension_side_panel(&http_c, &ep, &extension_id, tab_id).await
                    {
                        tracing::warn!(%extension_id, %err, "toggle extension side panel failed");
                    }
                });
            }
            None
        }
        TransportCmd::CloseExtensionPopup => {
            if let Some(ep) = active_endpoint.cloned() {
                let http_c = http.clone();
                tokio::spawn(async move {
                    let _ = close_extension_popup(&http_c, &ep).await;
                });
            }
            None
        }
        TransportCmd::ReloadExtension { extension_id } => {
            if let Some(ep) = active_endpoint.cloned() {
                let http_c = http.clone();
                let em_c = emitter.clone();
                tokio::spawn(async move {
                    let _ = reload_extension(&http_c, &ep, &extension_id).await;
                    if let Ok(exts) = fetch_extensions(&http_c, &ep).await {
                        em_c.emit(TransportEvent::ExtensionsLoaded(exts));
                    }
                });
            }
            None
        }
        TransportCmd::SetExtensionEnabled {
            extension_id,
            enabled,
        } => {
            if let Some(ep) = active_endpoint.cloned() {
                let http_c = http.clone();
                let em_c = emitter.clone();
                tokio::spawn(async move {
                    let _ = set_extension_enabled(&http_c, &ep, &extension_id, enabled).await;
                    if let Ok(exts) = fetch_extensions(&http_c, &ep).await {
                        em_c.emit(TransportEvent::ExtensionsLoaded(exts));
                    }
                });
            }
            None
        }
        TransportCmd::OpenSurface {
            slot,
            tab_id,
            viewport,
        } => {
            surfaces.remove(&slot);
            if let Some(ep) = active_endpoint.cloned() {
                let (tx, rx) = mpsc::unbounded_channel();
                surfaces.insert(slot, tx);
                let ev_tx = emitter.ev_tx.clone();
                let wake_flag = Arc::clone(&emitter.wake_flag);
                let on_wake = Arc::clone(&emitter.on_wake);
                tokio::spawn(async move {
                    run_surface_stream(slot, tab_id, ep, viewport, rx, ev_tx, wake_flag, on_wake)
                        .await;
                });
            }
            None
        }
        TransportCmd::CloseSurface { slot } => {
            surfaces.remove(&slot);
            None
        }
        TransportCmd::SendSurface { slot, msg } => {
            if let Some(tx) = surfaces.get(&slot) {
                let _ = tx.send(msg);
            }
            None
        }
        other => Some(other),
    }
}

async fn transport_loop(
    mut cmd_rx: mpsc::UnboundedReceiver<TransportCmd>,
    ev_tx: std::sync::mpsc::Sender<TransportEvent>,
    wake_flag: Arc<AtomicBool>,
    on_wake: Arc<dyn Fn() + Send + Sync>,
    initial_viewport: (f32, f32, f32),
) {
    let emitter = Emitter {
        ev_tx,
        wake_flag,
        on_wake,
    };
    let http = build_http_client();
    let mut viewport = initial_viewport;
    let mut target: Option<PendingTarget> = None;
    let mut pending_initial_url: Option<String> = None;
    let mut pending_initial_tab_id: Option<u32> = None;
    let mut backoff_ms: u64 = 500;
    let mut surfaces: HashMap<SurfaceSlot, mpsc::UnboundedSender<ClientMessage>> = HashMap::new();

    loop {
        let Some(pending) = target.take() else {
            let Some(raw_cmd) = cmd_rx.recv().await else {
                return;
            };
            let Some(cmd) = handle_aux_cmd(raw_cmd, &http, None, &mut surfaces, &emitter) else {
                continue;
            };
            match cmd {
                TransportCmd::Connect {
                    endpoint,
                    display_name,
                    is_sleeping,
                    initial_url,
                    initial_tab_id,
                    stored_session,
                    preferred_instance_slug,
                } => {
                    surfaces.clear();
                    let display_name =
                        display_name.unwrap_or_else(|| endpoint.display_host.clone());
                    target = Some(PendingTarget {
                        endpoint,
                        display_name,
                        stored_session,
                        preferred_instance_slug,
                        needs_cloud_resolve: true,
                        instance_is_sleeping: is_sleeping,
                    });
                    pending_initial_url = initial_url;
                    pending_initial_tab_id = initial_tab_id;
                    backoff_ms = 500;
                }
                TransportCmd::CreateCloudInstance { mut session, label } => {
                    surfaces.clear();
                    let name = label
                        .clone()
                        .unwrap_or_else(|| "new browser".to_owned());
                    emitter.emit(TransportEvent::State(ConnectionState::WakingInstance {
                        name,
                        host: session.origin.clone(),
                    }));
                    if session.expires_at_unix <= now_unix_secs().saturating_add(60) {
                        if let Ok(refreshed) = refresh_session(&http, &session).await {
                            session = refreshed;
                        }
                    }
                    match create_instance(
                        &http,
                        &session.origin,
                        &session.access_token,
                        label.as_deref(),
                        true,
                    )
                    .await
                    {
                        Ok(created) => {
                            let instances =
                                list_instances(&http, &session.origin, &session.access_token)
                                    .await
                                    .map(|l| l.instances)
                                    .unwrap_or_else(|_| vec![created.clone()]);
                            let display_name = if created.label.trim().is_empty() {
                                created.slug.clone()
                            } else {
                                created.label.clone()
                            };
                            session.last_instance_slug = Some(created.slug.clone());
                            emitter.emit(TransportEvent::CloudReady {
                                session: session.clone(),
                                instances,
                                active_slug: created.slug.clone(),
                            });
                            if let Ok(ep) = RemoteEndpoint::parse(&created.read_write_url) {
                                target = Some(PendingTarget {
                                    endpoint: ep,
                                    display_name,
                                    stored_session: Some(session),
                                    preferred_instance_slug: Some(created.slug),
                                    needs_cloud_resolve: false,
                                    instance_is_sleeping: !created.running,
                                });
                            }
                        }
                        Err(err) => {
                            emitter.emit(TransportEvent::State(ConnectionState::Error(format!(
                                "Could not create cloud browser: {err}"
                            ))));
                        }
                    }
                }
                TransportCmd::UpdateViewport { w, h, dpr } => {
                    viewport = (w.max(1.0), h.max(1.0), dpr.max(1.0));
                }
                TransportCmd::Disconnect | TransportCmd::Send(_) => {}
                _ => {}
            }
            continue;
        };

        // Run cloud auth / instance discovery while ignoring benign input/viewport events so
        // moving the mouse or resizing the window NEVER cancels sign-in or discovery!
        let resolved = {
            let resolve_fut = resolve_cloud_target(&http, &pending, &emitter);
            tokio::pin!(resolve_fut);
            let mut outcome = None;
            loop {
                tokio::select! {
                    res = &mut resolve_fut => {
                        outcome = Some(res);
                        break;
                    }
                    cmd = cmd_rx.recv() => {
                        let Some(raw_cmd) = cmd else {
                            return;
                        };
                        let Some(cmd) = handle_aux_cmd(raw_cmd, &http, None, &mut surfaces, &emitter) else {
                            continue;
                        };
                        match cmd {
                            TransportCmd::UpdateViewport { w, h, dpr } => {
                                viewport = (w.max(1.0), h.max(1.0), dpr.max(1.0));
                            }
                            TransportCmd::Send(_) => {}
                            TransportCmd::Connect {
                                endpoint: next,
                                display_name,
                                is_sleeping,
                                initial_url,
                                initial_tab_id,
                                stored_session,
                                preferred_instance_slug,
                            } => {
                                surfaces.clear();
                                let display_name =
                                    display_name.unwrap_or_else(|| next.display_host.clone());
                                target = Some(PendingTarget {
                                    endpoint: next,
                                    display_name,
                                    stored_session,
                                    preferred_instance_slug,
                                    needs_cloud_resolve: true,
                                    instance_is_sleeping: is_sleeping,
                                });
                                pending_initial_url = initial_url;
                                pending_initial_tab_id = initial_tab_id;
                                backoff_ms = 500;
                                break;
                            }
                            TransportCmd::Disconnect => {
                                surfaces.clear();
                                emitter.emit(TransportEvent::State(ConnectionState::Disconnected));
                                break;
                            }
                            _ => {}
                        }
                    }
                }
            }
            outcome
        };

        let Some(resolved) = resolved else {
            continue;
        };

        let (resolved_endpoint, display_name, is_sleeping) = match resolved {
            Ok(v) => v,
            Err(err) => {
                emitter.emit(TransportEvent::State(ConnectionState::Error(err)));
                continue;
            }
        };

        let active_target = PendingTarget {
            endpoint: resolved_endpoint.clone(),
            display_name: display_name.clone(),
            stored_session: pending.stored_session,
            preferred_instance_slug: pending.preferred_instance_slug,
            needs_cloud_resolve: false,
            instance_is_sleeping: false,
        };

        if is_sleeping {
            emitter.emit(TransportEvent::State(ConnectionState::WakingInstance {
                name: display_name.clone(),
                host: resolved_endpoint.display_host.clone(),
            }));
        } else {
            emitter.emit(TransportEvent::State(ConnectionState::Connecting {
                name: display_name.clone(),
                host: resolved_endpoint.display_host.clone(),
            }));
        }

        crate::link_access::mirrored().await;
        let access_sent = crate::link_access::access_for(&resolved_endpoint.ws_url);
        let req = match build_ws_request(&resolved_endpoint) {
            Ok(r) => r,
            Err(err) => {
                emitter.emit(TransportEvent::State(ConnectionState::Error(err)));
                continue;
            }
        };

        let mut ws_cfg = WebSocketConfig::default();
        ws_cfg.max_message_size = Some(64 * 1024 * 1024);
        ws_cfg.max_frame_size = Some(64 * 1024 * 1024);

        // Pin connect_fut inside a loop so pointer/scroll/resize events NEVER abort an
        // in-flight TLS/WebSocket handshake or Cloudflare container cold boot!
        // Cap handshake + cold boot at 35s so a stalled TCP socket never wedges forever.
        let t_ws = Instant::now();
        let ws_result = {
            let connect_fut = tokio::time::timeout(
                Duration::from_secs(35),
                tokio_tungstenite::connect_async_with_config(req, Some(ws_cfg), false),
            );
            tokio::pin!(connect_fut);
            let mut outcome = None;
            loop {
                tokio::select! {
                    res = &mut connect_fut => {
                        outcome = Some(res);
                        break;
                    }
                    cmd = cmd_rx.recv() => {
                        let Some(raw_cmd) = cmd else {
                            return;
                        };
                        let Some(cmd) = handle_aux_cmd(raw_cmd, &http, Some(&resolved_endpoint), &mut surfaces, &emitter) else {
                            continue;
                        };
                        match cmd {
                            TransportCmd::UpdateViewport { w, h, dpr } => {
                                viewport = (w.max(1.0), h.max(1.0), dpr.max(1.0));
                            }
                            TransportCmd::Send(_) => {}
                            TransportCmd::Connect {
                                endpoint: next,
                                display_name,
                                is_sleeping,
                                initial_url,
                                initial_tab_id,
                                stored_session,
                                preferred_instance_slug,
                            } => {
                                surfaces.clear();
                                let name =
                                    display_name.unwrap_or_else(|| next.display_host.clone());
                                target = Some(PendingTarget {
                                    endpoint: next,
                                    display_name: name,
                                    stored_session,
                                    preferred_instance_slug,
                                    needs_cloud_resolve: true,
                                    instance_is_sleeping: is_sleeping,
                                });
                                pending_initial_url = initial_url;
                                pending_initial_tab_id = initial_tab_id;
                                backoff_ms = 500;
                                break;
                            }
                            TransportCmd::CreateCloudInstance { session, label } => {
                                surfaces.clear();
                                if let Ok(created) = create_instance(&http, &session.origin, &session.access_token, label.as_deref(), true).await {
                                    if let Ok(ep) = RemoteEndpoint::parse(&created.read_write_url) {
                                        let name = if created.label.trim().is_empty() { created.slug.clone() } else { created.label.clone() };
                                        target = Some(PendingTarget {
                                            endpoint: ep,
                                            display_name: name,
                                            stored_session: Some(session),
                                            preferred_instance_slug: Some(created.slug),
                                            needs_cloud_resolve: false,
                                            instance_is_sleeping: !created.running,
                                        });
                                    }
                                }
                                break;
                            }
                            TransportCmd::Disconnect => {
                                surfaces.clear();
                                emitter.emit(TransportEvent::State(ConnectionState::Disconnected));
                                break;
                            }
                            _ => {}
                        }
                    }
                }
            }
            outcome
        };

        let Some(ws_result) = ws_result else {
            continue;
        };

        let ws_stream = match ws_result {
            Ok(Ok((stream, _resp))) => {
                tracing::info!(
                    name = %display_name,
                    ms = t_ws.elapsed().as_millis(),
                    "WebSocket connected"
                );
                stream
            }
            Ok(Err(err)) => {
                let refused = matches!(
                    &err,
                    WsError::Http(resp) if resp.status().as_u16() == 401 || resp.status().as_u16() == 403
                );
                tracing::warn!(%err, "could not connect");
                emitter.emit(TransportEvent::State(ConnectionState::Reconnecting {
                    name: display_name.clone(),
                    reason: format!("{err}"),
                }));
                if refused {
                    let limit = if access_sent.is_some() {
                        ACCESS_RENEWAL_WAIT
                    } else {
                        ACCESS_ARRIVAL_WAIT
                    };
                    let url = &resolved_endpoint.ws_url;
                    if !crate::link_access::renewed(url, access_sent.as_ref(), limit).await {
                        emitter.emit(TransportEvent::State(ConnectionState::Error(
                            "This browser did not accept your sign-in. Reload to sign in again."
                                .to_owned(),
                        )));
                        continue;
                    }
                }
                target = Some(active_target);
                if !wait_or_handle_cmd(
                    &mut cmd_rx,
                    &mut target,
                    &mut pending_initial_url,
                    &mut pending_initial_tab_id,
                    &mut viewport,
                    &mut backoff_ms,
                    &emitter,
                )
                .await
                {
                    return;
                }
                continue;
            }
            Err(_elapsed) => {
                emitter.emit(TransportEvent::State(ConnectionState::Reconnecting {
                    name: display_name.clone(),
                    reason: "connection timed out (35s)".to_owned(),
                }));
                target = Some(active_target);
                if !wait_or_handle_cmd(
                    &mut cmd_rx,
                    &mut target,
                    &mut pending_initial_url,
                    &mut pending_initial_tab_id,
                    &mut viewport,
                    &mut backoff_ms,
                    &emitter,
                )
                .await
                {
                    return;
                }
                continue;
            }
        };

        backoff_ms = 500;
        let (mut sink, mut stream) = ws_stream.split();

        let hello = ClientMessage::ClientHello {
            viewport_w: viewport.0,
            viewport_h: viewport.1,
            dpr: viewport.2,
            #[cfg(target_os = "ios")]
            client_name: "Browsish-ios".to_owned(),
            #[cfg(not(target_os = "ios"))]
            client_name: "Browsish-macos".to_owned(),
        };
        if let Err(err) = sink
            .send(Message::Binary(encode_client_message(&hello).into()))
            .await
        {
            emitter.emit(TransportEvent::State(ConnectionState::Reconnecting {
                name: display_name.clone(),
                reason: format!("hello failed: {err}"),
            }));
            target = Some(active_target);
            continue;
        }

        let supported_codecs = crate::video::supported_codec_mask();
        if supported_codecs != 0 {
            let feedback = ClientMessage::MediaFeedback {
                last_mile_kbps: 25_000,
                supported_codecs,
                request_keyframe_surface_id: 0,
            };
            let _ = sink
                .send(Message::Binary(encode_client_message(&feedback).into()))
                .await;
        }

        if let Some(tab_id) = pending_initial_tab_id.take() {
            let sel = ClientMessage::TabSelect { tab_id };
            let _ = sink
                .send(Message::Binary(encode_client_message(&sel).into()))
                .await;
        }
        if let Some(url) = pending_initial_url.take() {
            let nav = ClientMessage::Navigate { url };
            let _ = sink
                .send(Message::Binary(encode_client_message(&nav).into()))
                .await;
        }

        emitter.emit(TransportEvent::State(
            ConnectionState::WaitingForFirstFrame {
                name: display_name.clone(),
                host: resolved_endpoint.display_host.clone(),
            },
        ));

        // Fetch installed Chrome extensions for this browser in the background.
        {
            let http_c = http.clone();
            let ep_c = resolved_endpoint.clone();
            let em_c = emitter.clone();
            tokio::spawn(async move {
                if let Ok(exts) = fetch_extensions(&http_c, &ep_c).await {
                    em_c.emit(TransportEvent::ExtensionsLoaded(exts));
                }
            });
        }

        let mut patch_bases = PatchBases::default();
        let mut got_first_scene = false;
        let mut closed_for_good = None;
        let mut asleep = false;
        let mut session_conflict: Option<String> = None;
        let mut session_taken_over: Option<String> = None;
        let mut disconnect_reason = String::new();
        let mut switched_target = false;
        let image_decode_sem = Arc::new(tokio::sync::Semaphore::new(4));
        let image_decode_gen: Arc<Mutex<HashMap<u64, u64>>> = Arc::new(Mutex::new(HashMap::new()));
        let mut next_image_gen: u64 = 1;
        let first_frame_deadline = tokio::time::sleep(Duration::from_secs(15));
        tokio::pin!(first_frame_deadline);
        let mut keepalive = tokio::time::interval(Duration::from_secs(20));
        keepalive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        keepalive.tick().await; // consume immediate initial tick

        loop {
            tokio::select! {
                _ = &mut first_frame_deadline, if !got_first_scene => {
                    disconnect_reason = "timed out waiting for first vector frame".to_owned();
                    let _ = tokio::time::timeout(Duration::from_millis(400), sink.send(Message::Close(None))).await;
                    break;
                }
                _ = keepalive.tick() => {
                    if let Err(err) = tokio::time::timeout(
                        Duration::from_secs(5),
                        sink.send(Message::Ping(Vec::new().into())),
                    )
                    .await
                    .unwrap_or_else(|_| Err(WsError::Io(std::io::Error::new(std::io::ErrorKind::TimedOut, "ping timeout"))))
                    {
                        disconnect_reason = format!("keepalive failed: {err}");
                        break;
                    }
                }
                incoming = stream.next() => {
                    match incoming {
                        Some(Ok(Message::Binary(data))) => {
                            let wire_bytes = data.len();
                            let raw_frame: Arc<[u8]> = Arc::from(data.as_ref());
                            let restored_frame: Option<Arc<[u8]>> = match patch_bases.restore(&data) {
                                Ok(whole) => whole.map(Arc::from),
                                Err(err) => {
                                    disconnect_reason = format!("lost track of the page: {err}");
                                    break;
                                }
                            };
                            let data: &[u8] = restored_frame.as_deref().unwrap_or(&data);
                            if let Ok((MSG_DEFINE_DISPLAY_LIST, payload)) =
                                decode_server_envelope(data)
                            {
                                if payload.len() >= 8 {
                                    let display_list_id = u64::from_le_bytes([
                                        payload[0], payload[1], payload[2], payload[3],
                                        payload[4], payload[5], payload[6], payload[7],
                                    ]);
                                    emitter.emit(TransportEvent::RawDisplayList {
                                        display_list_id,
                                        payload: Arc::from(payload.into_owned().into_boxed_slice()),
                                        raw_frame,
                                        restored_frame,
                                        wire_bytes,
                                    });
                                    continue;
                                }
                            }
                            match decode_server_message(data) {
                                Ok(msg) => {
                                    if !got_first_scene && matches!(msg, ServerMessage::SceneFrame { .. }) {
                                        got_first_scene = true;
                                        tracing::info!(
                                            name = %display_name,
                                            ms = t_ws.elapsed().as_millis(),
                                            "first SceneFrame received"
                                        );
                                        emitter.emit(TransportEvent::State(ConnectionState::Connected {
                                            name: display_name.clone(),
                                            host: resolved_endpoint.display_host.clone(),
                                        }));
                                    }
                                    match msg {
                                        ServerMessage::DefineImage {
                                            image_id,
                                            encoding,
                                            width,
                                            height,
                                            data,
                                        } if encoding != ImageEncoding::Rgba8888 => {
                                            let generation = next_image_gen;
                                            next_image_gen = next_image_gen.wrapping_add(1);
                                            if let Ok(mut map) = image_decode_gen.lock() {
                                                map.insert(image_id, generation);
                                            }
                                            let sem = Arc::clone(&image_decode_sem);
                                            let gen_map = Arc::clone(&image_decode_gen);
                                            let em = emitter.clone();
                                            tokio::spawn(async move {
                                                let Ok(_permit) = sem.acquire_owned().await else {
                                                    return;
                                                };
                                                // Skip decode if already evicted or superseded while queued.
                                                if gen_map
                                                    .lock()
                                                    .ok()
                                                    .is_none_or(|m| m.get(&image_id).copied() != Some(generation))
                                                {
                                                    return;
                                                }
                                                let decoded = tokio::task::spawn_blocking(move || {
                                                    let res = decode_image_to_bgra_premul(&data);
                                                    (res, data)
                                                })
                                                .await;
                                                let Ok((res, raw_data)) = decoded else {
                                                    return;
                                                };
                                                if gen_map
                                                    .lock()
                                                    .ok()
                                                    .is_none_or(|m| m.get(&image_id).copied() != Some(generation))
                                                {
                                                    return;
                                                }
                                                if let Some((w, h, bgra_premul)) = res {
                                                    em.emit(TransportEvent::DecodedImage {
                                                        image_id,
                                                        width: w,
                                                        height: h,
                                                        declared_w: width,
                                                        declared_h: height,
                                                        bgra_premul,
                                                        raw_frame,
                                                        wire_bytes,
                                                    });
                                                } else {
                                                    em.emit(TransportEvent::Message {
                                                        msg: ServerMessage::DefineImage {
                                                            image_id,
                                                            encoding,
                                                            width,
                                                            height,
                                                            data: raw_data,
                                                        },
                                                        raw_frame,
                                                        wire_bytes,
                                                    });
                                                }
                                            });
                                        }
                                        ServerMessage::EvictResources {
                                            fonts,
                                            images,
                                            display_lists,
                                        } => {
                                            if !images.is_empty() {
                                                if let Ok(mut map) = image_decode_gen.lock() {
                                                    for &id in &images {
                                                        map.remove(&id);
                                                    }
                                                }
                                            }
                                            emitter.emit(TransportEvent::Message {
                                                msg: ServerMessage::EvictResources {
                                                    fonts,
                                                    images,
                                                    display_lists,
                                                },
                                                raw_frame,
                                                wire_bytes,
                                            });
                                        }
                                        other => {
                                            emitter.emit(TransportEvent::Message {
                                                msg: other,
                                                raw_frame,
                                                wire_bytes,
                                            });
                                        }
                                    }
                                }
                                Err(err) => tracing::warn!(%err, wire_bytes, "failed to decode BVS frame"),
                            }
                        }
                        Some(Ok(Message::Ping(payload))) => {
                            let _ = sink.send(Message::Pong(payload)).await;
                        }
                        Some(Ok(Message::Close(frame))) => {
                            if let Some(cf) = frame {
                                if u16::from(cf.code) == WS_CLOSE_SELF_NESTED {
                                    closed_for_good = Some(WS_CLOSE_SELF_NESTED);
                                    disconnect_reason = "Blocked: self-nested browsish session".to_owned();
                                } else if u16::from(cf.code) == WS_CLOSE_TAB_CLOSED {
                                    closed_for_good = Some(WS_CLOSE_TAB_CLOSED);
                                    disconnect_reason = "This tab has closed".to_owned();
                                } else if u16::from(cf.code) == WS_CLOSE_ASLEEP {
                                    asleep = true;
                                    disconnect_reason = "browser asleep".to_owned();
                                } else if u16::from(cf.code) == WS_CLOSE_SESSION_CONFLICT {
                                    session_conflict = Some(cf.reason.to_string());
                                    disconnect_reason = "session active on another device".to_owned();
                                } else if u16::from(cf.code) == WS_CLOSE_SESSION_TAKEN_OVER {
                                    session_taken_over = Some(cf.reason.to_string());
                                    disconnect_reason = "session taken over by another device".to_owned();
                                } else {
                                    disconnect_reason = format!("closed ({}): {}", cf.code, cf.reason);
                                }
                            } else {
                                disconnect_reason = "connection closed".to_owned();
                            }
                            break;
                        }
                        Some(Ok(_)) => {}
                        Some(Err(err)) => {
                            disconnect_reason = format!("{err}");
                            break;
                        }
                        None => {
                            disconnect_reason = "stream ended".to_owned();
                            break;
                        }
                    }
                }
                cmd = cmd_rx.recv() => {
                    let Some(raw_cmd) = cmd else {
                        surfaces.clear();
                        let _ = sink.send(Message::Close(None)).await;
                        return;
                    };
                    let Some(cmd) = handle_aux_cmd(raw_cmd, &http, Some(&resolved_endpoint), &mut surfaces, &emitter) else {
                        continue;
                    };
                    match cmd {
                        TransportCmd::Send(msg) => {
                            let bytes = encode_client_message(&msg);
                            if let Err(err) = sink.send(Message::Binary(bytes.into())).await {
                                disconnect_reason = format!("send failed: {err}");
                                break;
                            }
                        }
                        TransportCmd::UpdateViewport { w, h, dpr } => {
                            viewport = (w.max(1.0), h.max(1.0), dpr.max(1.0));
                            let resize = ClientMessage::ViewportResize {
                                viewport_w: viewport.0,
                                viewport_h: viewport.1,
                                dpr: viewport.2,
                            };
                            let bytes = encode_client_message(&resize);
                            if let Err(err) = sink.send(Message::Binary(bytes.into())).await {
                                disconnect_reason = format!("resize send failed: {err}");
                                break;
                            }
                        }
                        TransportCmd::Connect {
                            endpoint: next,
                            display_name,
                            is_sleeping,
                            initial_url,
                            initial_tab_id,
                            stored_session,
                            preferred_instance_slug,
                        } => {
                            surfaces.clear();
                            let _ = tokio::time::timeout(
                                Duration::from_millis(400),
                                sink.send(Message::Close(None)),
                            )
                            .await;
                            let name =
                                display_name.unwrap_or_else(|| next.display_host.clone());
                            target = Some(PendingTarget {
                                endpoint: next,
                                display_name: name,
                                stored_session,
                                preferred_instance_slug,
                                needs_cloud_resolve: true,
                                instance_is_sleeping: is_sleeping,
                            });
                            pending_initial_url = initial_url;
                            pending_initial_tab_id = initial_tab_id;
                            backoff_ms = 500;
                            switched_target = true;
                            break;
                        }
                        TransportCmd::CreateCloudInstance { mut session, label } => {
                            surfaces.clear();
                            let _ = tokio::time::timeout(
                                Duration::from_millis(400),
                                sink.send(Message::Close(None)),
                            )
                            .await;
                            let name = label.clone().unwrap_or_else(|| "new browser".to_owned());
                            emitter.emit(TransportEvent::State(ConnectionState::WakingInstance {
                                name,
                                host: session.origin.clone(),
                            }));
                            if session.expires_at_unix <= now_unix_secs().saturating_add(60) {
                                if let Ok(refreshed) = refresh_session(&http, &session).await {
                                    session = refreshed;
                                }
                            }
                            match create_instance(&http, &session.origin, &session.access_token, label.as_deref(), true).await {
                                Ok(created) => {
                                    let instances = list_instances(&http, &session.origin, &session.access_token)
                                        .await
                                        .map(|l| l.instances)
                                        .unwrap_or_else(|_| vec![created.clone()]);
                                    let cname = if created.label.trim().is_empty() { created.slug.clone() } else { created.label.clone() };
                                    session.last_instance_slug = Some(created.slug.clone());
                                    emitter.emit(TransportEvent::CloudReady {
                                        session: session.clone(),
                                        instances,
                                        active_slug: created.slug.clone(),
                                    });
                                    if let Ok(ep) = RemoteEndpoint::parse(&created.read_write_url) {
                                        target = Some(PendingTarget {
                                            endpoint: ep,
                                            display_name: cname,
                                            stored_session: Some(session),
                                            preferred_instance_slug: Some(created.slug),
                                            needs_cloud_resolve: false,
                                            instance_is_sleeping: !created.running,
                                        });
                                    }
                                }
                                Err(err) => {
                                    emitter.emit(TransportEvent::State(ConnectionState::Error(format!(
                                        "Could not create cloud browser: {err}"
                                    ))));
                                }
                            }
                            switched_target = true;
                            break;
                        }
                        TransportCmd::Disconnect => {
                            surfaces.clear();
                            let _ = sink.send(Message::Close(None)).await;
                            switched_target = true;
                            emitter.emit(TransportEvent::State(ConnectionState::Disconnected));
                            break;
                        }
                        _ => {}
                    }
                }
            }
        }

        if let Ok(mut map) = image_decode_gen.lock() {
            map.clear();
        }
        if switched_target {
            continue;
        }
        if let Some(code) = closed_for_good {
            emitter.emit(TransportEvent::State(ConnectionState::ClosedForGood {
                code,
                reason: disconnect_reason,
            }));
            continue;
        }
        if asleep {
            surfaces.clear();
            emitter.emit(TransportEvent::State(ConnectionState::Asleep {
                name: display_name.clone(),
            }));
            continue;
        }
        if let Some(reason) = session_conflict {
            surfaces.clear();
            emitter.emit(TransportEvent::State(ConnectionState::SessionConflict {
                name: display_name.clone(),
                reason,
            }));
            continue;
        }
        if let Some(reason) = session_taken_over {
            surfaces.clear();
            emitter.emit(TransportEvent::State(ConnectionState::SessionTakenOver {
                name: display_name.clone(),
                reason,
            }));
            continue;
        }
        emitter.emit(TransportEvent::State(ConnectionState::Reconnecting {
            name: display_name.clone(),
            reason: disconnect_reason,
        }));
        target = Some(active_target);
        if !wait_or_handle_cmd(
            &mut cmd_rx,
            &mut target,
            &mut pending_initial_url,
            &mut pending_initial_tab_id,
            &mut viewport,
            &mut backoff_ms,
            &emitter,
        )
        .await
        {
            return;
        }
    }
}

async fn wait_or_handle_cmd(
    cmd_rx: &mut mpsc::UnboundedReceiver<TransportCmd>,
    target: &mut Option<PendingTarget>,
    pending_initial_url: &mut Option<String>,
    pending_initial_tab_id: &mut Option<u32>,
    viewport: &mut (f32, f32, f32),
    backoff_ms: &mut u64,
    emitter: &Emitter,
) -> bool {
    let delay = Duration::from_millis(*backoff_ms);
    *backoff_ms = (*backoff_ms * 2).min(5000);
    let sleep = tokio::time::sleep(delay);
    tokio::pin!(sleep);
    loop {
        tokio::select! {
            _ = &mut sleep => return true,
            cmd = cmd_rx.recv() => {
                match cmd {
                    Some(TransportCmd::Connect {
                        endpoint,
                        display_name,
                        is_sleeping,
                        initial_url,
                        initial_tab_id,
                        stored_session,
                        preferred_instance_slug,
                    }) => {
                        let name =
                            display_name.unwrap_or_else(|| endpoint.display_host.clone());
                        *target = Some(PendingTarget {
                            endpoint,
                            display_name: name,
                            stored_session,
                            preferred_instance_slug,
                            needs_cloud_resolve: true,
                            instance_is_sleeping: is_sleeping,
                        });
                        *pending_initial_url = initial_url;
                        *pending_initial_tab_id = initial_tab_id;
                        *backoff_ms = 500;
                        return true;
                    }
                    Some(TransportCmd::Disconnect) => {
                        *target = None;
                        emitter.emit(TransportEvent::State(ConnectionState::Disconnected));
                        return true;
                    }
                    Some(TransportCmd::UpdateViewport { w, h, dpr }) => {
                        *viewport = (w.max(1.0), h.max(1.0), dpr.max(1.0));
                    }
                    _ => {}
                }
            }
        }
    }
}

fn build_ws_request(
    endpoint: &RemoteEndpoint,
) -> Result<tokio_tungstenite::tungstenite::http::Request<()>, String> {
    let mut ws_url = url::Url::parse(&endpoint.ws_url)
        .map_err(|e| format!("invalid websocket URL: {e}"))?;
    // Changed display lists may come as patches (see `bvs_proto::patch`).
    ws_url.query_pairs_mut().append_pair("patches", "1");
    let mut req = ws_url
        .as_str()
        .into_client_request()
        .map_err(|e| format!("invalid websocket URL: {e}"))?;
    if let Ok(val) = HeaderValue::from_str(&endpoint.origin) {
        req.headers_mut().insert("Origin", val);
    }
    req.headers_mut().insert(
        "User-Agent",
        #[cfg(target_os = "ios")]
        HeaderValue::from_static("browsish-ios/0.1 (iOS)"),
        #[cfg(not(target_os = "ios"))]
        HeaderValue::from_static("browsish-desktop/0.1 (macOS)"),
    );
    crate::link_access::attach_to(&mut req);
    Ok(req)
}

/// Decodes a compressed PNG/JPEG/WebP image off the UI thread into Metal-native
/// `BGRA8888` premultiplied pixels so the main thread never stalls on image decode
/// or pixel format swizzling when uploading to GPU tiles.
fn decode_image_to_bgra_premul(data: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    use skia_safe::image::CachingHint;
    use skia_safe::{AlphaType, ColorSpace, ColorType, Data, Image, ImageInfo};

    let img = Image::from_encoded(Data::new_copy(data))?;
    let w = img.width();
    let h = img.height();
    if w <= 0 || h <= 0 {
        return None;
    }
    let row_bytes = (w as usize).checked_mul(4)?;
    let total_bytes = row_bytes.checked_mul(h as usize)?;
    // Cap single raster decode to 64 MiB to keep mobile memory bounded.
    if total_bytes > 64 * 1024 * 1024 {
        return None;
    }
    let info = ImageInfo::new(
        (w, h),
        ColorType::BGRA8888,
        AlphaType::Premul,
        Some(ColorSpace::new_srgb()),
    );
    let mut pixels = vec![0u8; total_bytes];
    if !img.read_pixels(&info, &mut pixels, row_bytes, (0, 0), CachingHint::Disallow) {
        return None;
    }
    Some((w as u32, h as u32, pixels))
}
