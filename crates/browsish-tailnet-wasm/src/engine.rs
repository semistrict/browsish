//! Sans-IO Tailscale exit-node client + userspace TCP/UDP/DNS/TLS/HTTP/1.1 engine.
//!
//! All network I/O (`cloudflare:sockets` TLS connections to `controlplane.tailscale.com:443`
//! and the selected DERP relay `:443`) lives in the JS host driver. This module owns:
//! - ts2021 Noise IK + HTTP/2 registration and streaming network map (`tailnet::controlconn`)
//! - DERP framing (`tailnet::derp::DerpSession`)
//! - WireGuard Noise IKpsk2 tunnels (`tailnet::wireguard::Tunn`)
//! - Userspace IPv4 + TCP + UDP stack (`smoltcp`)
//! - DNS A-record resolution through the exit node (`crate::dns`)
//! - Pure-Rust TLS 1.2/1.3 (`rustls` + `rustls-rustcrypto` + `webpki-roots`)
//! - HTTP/1.1 client (`crate::http1`)

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use rustls::client::UnbufferedClientConnection;
use rustls::pki_types::{ServerName, UnixTime};
use rustls::time_provider::TimeProvider;
use rustls::unbuffered::{ConnectionState, EncodeError, EncryptError, UnbufferedStatus};
use rustls::{ClientConfig, RootCertStore};
use serde::{Deserialize, Serialize};
use smoltcp::iface::{Config as IfaceConfig, Interface, SocketHandle, SocketSet};
use smoltcp::phy::{Device, DeviceCapabilities, Medium, RxToken, TxToken};
use smoltcp::socket::tcp;
use smoltcp::socket::udp;
use smoltcp::time::Instant as SmolInstant;
use smoltcp::wire::{HardwareAddress, IpAddress, IpCidr, IpEndpoint, Ipv4Address};
use tailnet::controlconn::ControlConn;
use tailnet::derp::{DerpSession, Event as DerpEvent};
use tailnet::h2::Body as H2Body;
use tailnet::keys::{
    fmt_disco_pub, fmt_node_pub, parse_prefixed, KeyPair, MACHINE_PUB_PREFIX,
};
use tailnet::time::{Instant as TsInstant, WallClock};
use tailnet::types::{
    DerpMap, Hostinfo, MapRequest, MapResponse, NetInfo, Node, RegisterRequest,
    RegisterResponse, RegisterResponseAuth, CAPABILITY_VERSION, ZERO_TIME,
};
use tailnet::wireguard::{
    consume_initiation, message_type, Tunn, MSG_INITIATION, MSG_RESPONSE, MSG_TRANSPORT,
};

use crate::dns::{decode_a_response, encode_a_query};
use crate::http1::{serialize_request, ParsedResponse, ResponseParser};

const TAILSCALE_MTU: usize = 1280;
const DNS_UPSTREAM_PRIMARY: Ipv4Addr = Ipv4Addr::new(1, 1, 1, 1);
const DNS_UPSTREAM_SECONDARY: Ipv4Addr = Ipv4Addr::new(8, 8, 8, 8);
const DNS_RETRY_MS: u64 = 1500;
const DNS_TIMEOUT_MS: u64 = 7000;
const REQ_DEFAULT_TIMEOUT_MS: u64 = 25_000;
const TCP_BUF_SIZE: usize = 65_536;
const DERP_KEEPALIVE_MS: u64 = 25_000;

/// Clock shared with `rustls` certificate verification so we never call `SystemTime::now()`
/// (which panics on `wasm32-unknown-unknown`).
#[derive(Debug)]
struct SharedTimeProvider {
    now_ms: Arc<AtomicU64>,
}

impl TimeProvider for SharedTimeProvider {
    fn current_time(&self) -> Option<UnixTime> {
        let ms = self.now_ms.load(Ordering::Relaxed);
        if ms == 0 {
            return None;
        }
        Some(UnixTime::since_unix_epoch(Duration::from_millis(ms)))
    }
}

/// Virtual IP-layer device bridging `smoltcp` and WireGuard.
struct VirtualIpDevice {
    rx: VecDeque<Vec<u8>>,
    tx: VecDeque<Vec<u8>>,
}

impl VirtualIpDevice {
    fn new() -> Self {
        Self {
            rx: VecDeque::new(),
            tx: VecDeque::new(),
        }
    }
}

struct VecRxToken(Vec<u8>);

impl RxToken for VecRxToken {
    fn consume<R, F>(self, f: F) -> R
    where
        F: FnOnce(&[u8]) -> R,
    {
        f(&self.0)
    }
}

struct VecTxToken<'a>(&'a mut VecDeque<Vec<u8>>);

impl<'a> TxToken for VecTxToken<'a> {
    fn consume<R, F>(self, len: usize, f: F) -> R
    where
        F: FnOnce(&mut [u8]) -> R,
    {
        let mut buf = vec![0u8; len];
        let res = f(&mut buf);
        self.0.push_back(buf);
        res
    }
}

impl Device for VirtualIpDevice {
    type RxToken<'a> = VecRxToken;
    type TxToken<'a> = VecTxToken<'a>;

    fn receive(&mut self, _timestamp: SmolInstant) -> Option<(Self::RxToken<'_>, Self::TxToken<'_>)> {
        let pkt = self.rx.pop_front()?;
        Some((VecRxToken(pkt), VecTxToken(&mut self.tx)))
    }

    fn transmit(&mut self, _timestamp: SmolInstant) -> Option<Self::TxToken<'_>> {
        Some(VecTxToken(&mut self.tx))
    }

    fn capabilities(&self) -> DeviceCapabilities {
        let mut caps = DeviceCapabilities::default();
        caps.medium = Medium::Ip;
        caps.max_transmission_unit = TAILSCALE_MTU;
        caps
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ControlStage {
    Idle,
    Handshake,
    Registering(u32),
    Mapping(u32),
    Error(String),
}

#[derive(Debug, Clone)]
struct PeerInfo {
    id: i64,
    name: String,
    key: [u8; 32],
    addresses: Vec<Ipv4Addr>,
    is_exit_node: bool,
    home_derp: i32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineInitConfig {
    #[serde(default)]
    pub machine_key_hex: String,
    #[serde(default)]
    pub node_key_hex: String,
    #[serde(default)]
    pub disco_key_hex: String,
    pub hostname: String,
    pub auth_key: String,
    pub control_pub_mkey: String,
    #[serde(default)]
    pub exit_node: String,
    #[serde(default)]
    pub registered: bool,
    #[serde(default)]
    pub now_ms: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportedKeys {
    pub machine_key_hex: String,
    pub node_key_hex: String,
    pub disco_key_hex: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DerpTarget {
    pub region_id: i32,
    pub host: String,
    pub port: u16,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExitNodeInfo {
    pub id: String,
    pub host_name: String,
    pub dns_name: String,
    pub ip: String,
    pub online: bool,
    pub active: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineStatus {
    pub stage: String,
    pub self_ip: Option<String>,
    pub domain: String,
    pub derp_region: i32,
    pub derp_host: Option<String>,
    pub derp_ready: bool,
    pub tailnet_ready: bool,
    pub exit_node_name: Option<String>,
    pub exit_node_ip: Option<String>,
    pub wg_ready: bool,
    pub peers_count: usize,
    pub available_exit_nodes: Vec<ExitNodeInfo>,
    pub active_requests: usize,
    pub last_error: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpRequestInput {
    pub url: String,
    pub method: String,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpResponseMeta {
    pub id: u32,
    pub ok: bool,
    pub status: u16,
    pub status_text: String,
    pub headers: Vec<(String, String)>,
    pub error: Option<String>,
}

struct CompletedResponse {
    meta: HttpResponseMeta,
    body: Vec<u8>,
}

struct PendingDns {
    tx_id: u16,
    host: String,
    started_ms: u64,
    last_sent_ms: u64,
    attempts: u8,
}

enum HttpPhase {
    ResolvingDns,
    ConnectingTcp,
    Running,
}

struct ActiveHttpRequest {
    id: u32,
    host: String,
    port: u16,
    is_https: bool,
    raw_request: Vec<u8>,
    request_offset: usize,
    target_ip: Option<Ipv4Addr>,
    phase: HttpPhase,
    socket: Option<SocketHandle>,
    tls: Option<UnbufferedClientConnection>,
    tls_in_buf: Vec<u8>,
    tls_out_buf: Vec<u8>,
    parser: ResponseParser,
    started_ms: u64,
    timeout_ms: u64,
}

pub struct TailnetEngine {
    machine_key: KeyPair,
    node_key: KeyPair,
    disco_key: KeyPair,
    hostname: String,
    auth_key: String,
    control_pub: [u8; 32],
    desired_exit_node: String,
    registered: bool,

    now_ms: Arc<AtomicU64>,
    tls_config: Arc<ClientConfig>,

    // Control plane
    control: Option<ControlConn>,
    control_stage: ControlStage,
    register_body: Vec<u8>,
    map_buf: Vec<u8>,
    lite_streams: Vec<u32>,

    // Tailnet state
    self_ip: Option<Ipv4Addr>,
    domain: String,
    derp_map: DerpMap,
    peers: BTreeMap<i64, PeerInfo>,
    peers_by_key: HashMap<[u8; 32], i64>,
    selected_exit_node_key: Option<[u8; 32]>,

    // DERP & WireGuard
    derp: Option<DerpSession>,
    derp_region: i32,
    derp_host: Option<String>,
    derp_port: u16,
    derp_last_ping_ms: u64,
    tunnels: HashMap<[u8; 32], Tunn>,

    // Userspace IP stack
    device: VirtualIpDevice,
    iface: Option<Interface>,
    sockets: SocketSet<'static>,
    dns_socket: Option<SocketHandle>,
    next_ephemeral_port: u16,

    // DNS cache & pending queries
    dns_cache: HashMap<String, (Ipv4Addr, u64)>,
    pending_dns: HashMap<u16, PendingDns>,
    next_dns_tx: u16,

    // Active & completed HTTP requests
    next_req_id: u32,
    requests: HashMap<u32, ActiveHttpRequest>,
    completed: VecDeque<CompletedResponse>,
    completed_by_id: HashMap<u32, CompletedResponse>,

    last_error: Option<String>,
}

impl TailnetEngine {
    pub fn new(cfg: EngineInitConfig) -> Result<Self, String> {
        let control_pub = parse_prefixed(MACHINE_PUB_PREFIX, cfg.control_pub_mkey.trim())
            .ok_or_else(|| "invalid control_pub_mkey (expected mkey:...)".to_string())?;
        let machine_key = if cfg.machine_key_hex.is_empty() {
            KeyPair::generate()
        } else {
            KeyPair::from_secret_hex(&cfg.machine_key_hex).unwrap_or_else(KeyPair::generate)
        };
        let node_key = if cfg.node_key_hex.is_empty() {
            KeyPair::generate()
        } else {
            KeyPair::from_secret_hex(&cfg.node_key_hex).unwrap_or_else(KeyPair::generate)
        };
        let disco_key = if cfg.disco_key_hex.is_empty() {
            KeyPair::generate()
        } else {
            KeyPair::from_secret_hex(&cfg.disco_key_hex).unwrap_or_else(KeyPair::generate)
        };

        let now_ms = Arc::new(AtomicU64::new(cfg.now_ms));
        let mut roots = RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let provider = Arc::new(rustls_rustcrypto::provider());
        let time_provider = Arc::new(SharedTimeProvider {
            now_ms: now_ms.clone(),
        });
        let mut tls_cfg = ClientConfig::builder_with_details(provider, time_provider)
            .with_safe_default_protocol_versions()
            .map_err(|e| format!("rustls versions: {e}"))?
            .with_root_certificates(roots)
            .with_no_client_auth();
        tls_cfg.alpn_protocols = vec![b"http/1.1".to_vec()];

        Ok(Self {
            machine_key,
            node_key,
            disco_key,
            hostname: cfg.hostname,
            auth_key: cfg.auth_key,
            control_pub,
            desired_exit_node: cfg.exit_node.trim().to_string(),
            registered: cfg.registered,
            now_ms,
            tls_config: Arc::new(tls_cfg),
            control: None,
            control_stage: ControlStage::Idle,
            register_body: Vec::new(),
            map_buf: Vec::new(),
            lite_streams: Vec::new(),
            self_ip: None,
            domain: String::new(),
            derp_map: DerpMap::default(),
            peers: BTreeMap::new(),
            peers_by_key: HashMap::new(),
            selected_exit_node_key: None,
            derp: None,
            derp_region: 0,
            derp_host: None,
            derp_port: 443,
            derp_last_ping_ms: 0,
            tunnels: HashMap::new(),
            device: VirtualIpDevice::new(),
            iface: None,
            sockets: SocketSet::new(vec![]),
            dns_socket: None,
            next_ephemeral_port: 49152,
            dns_cache: HashMap::new(),
            pending_dns: HashMap::new(),
            next_dns_tx: 0x2000,
            next_req_id: 1,
            requests: HashMap::new(),
            completed: VecDeque::new(),
            completed_by_id: HashMap::new(),
            last_error: None,
        })
    }

    pub fn export_keys(&self) -> ExportedKeys {
        ExportedKeys {
            machine_key_hex: self.machine_key.secret_hex(),
            node_key_hex: self.node_key.secret_hex(),
            disco_key_hex: self.disco_key.secret_hex(),
        }
    }

    pub fn set_exit_node(&mut self, exit_node: &str) {
        self.desired_exit_node = exit_node.trim().to_string();
        self.recompute_exit_node();
    }

    pub fn start_control(&mut self, authority: &str) {
        let cc = ControlConn::new(
            authority,
            self.machine_key.secret(),
            &self.control_pub,
            CAPABILITY_VERSION,
        );
        self.control = Some(cc);
        self.control_stage = ControlStage::Handshake;
        self.register_body.clear();
        self.map_buf.clear();
        self.lite_streams.clear();
        self.last_error = None;
    }

    pub fn take_control_output(&mut self) -> Vec<u8> {
        self.control
            .as_mut()
            .map(ControlConn::take_output)
            .unwrap_or_default()
    }

    pub fn feed_control(&mut self, data: &[u8]) -> Result<(), String> {
        if let Some(cc) = self.control.as_mut() {
            cc.feed(data).map_err(|e| {
                let msg = format!("control feed: {e}");
                self.last_error = Some(msg.clone());
                self.control_stage = ControlStage::Error(msg.clone());
                msg
            })?;
        }
        self.drive_control()
    }

    fn drive_control(&mut self) -> Result<(), String> {
        loop {
            let stage = self.control_stage.clone();
            match stage {
                ControlStage::Idle | ControlStage::Error(_) => return Ok(()),
                ControlStage::Handshake => {
                    let ready = self.control.as_ref().is_some_and(ControlConn::is_ready);
                    if !ready {
                        return Ok(());
                    }
                    if self.registered {
                        self.open_map_stream()?;
                        return Ok(());
                    }
                    let req = RegisterRequest {
                        version: CAPABILITY_VERSION,
                        node_key: fmt_node_pub(self.node_key.public()),
                        old_node_key: fmt_node_pub(&[0u8; 32]),
                        auth: Some(RegisterResponseAuth {
                            auth_key: self.auth_key.clone(),
                        }),
                        expiry: ZERO_TIME.to_string(),
                        followup: String::new(),
                        hostinfo: self.build_hostinfo(),
                        ephemeral: false,
                    };
                    let body = serde_json::to_vec(&req)
                        .map_err(|e| format!("encode register req: {e}"))?;
                    let cc = self.control.as_mut().ok_or("control missing")?;
                    let id = cc
                        .request(
                            "POST",
                            "/machine/register",
                            &[("content-type", "application/json")],
                            &body,
                        )
                        .map_err(|e| format!("register request: {e}"))?;
                    self.register_body.clear();
                    self.control_stage = ControlStage::Registering(id);
                    return Ok(());
                }
                ControlStage::Registering(id) => {
                    let cc = self.control.as_mut().ok_or("control missing")?;
                    let status = cc.status(id).map_err(|e| format!("register status: {e}"))?;
                    let Some(status) = status else {
                        return Ok(());
                    };
                    let mut ended = false;
                    loop {
                        match cc.take_body(id).map_err(|e| format!("register body: {e}"))? {
                            H2Body::Data(chunk) => self.register_body.extend_from_slice(&chunk),
                            H2Body::Pending => break,
                            H2Body::End => {
                                ended = true;
                                break;
                            }
                        }
                    }
                    if !ended {
                        return Ok(());
                    }
                    cc.forget_stream(id);
                    if status != 200 {
                        let snippet = String::from_utf8_lossy(
                            &self.register_body[..self.register_body.len().min(300)],
                        );
                        let err = format!("register HTTP {status}: {snippet}");
                        self.last_error = Some(err.clone());
                        self.control_stage = ControlStage::Error(err.clone());
                        return Err(err);
                    }
                    let resp: RegisterResponse = serde_json::from_slice(&self.register_body)
                        .map_err(|e| format!("register json: {e}"))?;
                    if !resp.error.is_empty() {
                        let err = format!("register error: {}", resp.error);
                        self.last_error = Some(err.clone());
                        self.control_stage = ControlStage::Error(err.clone());
                        return Err(err);
                    }
                    if !resp.machine_authorized {
                        let err = if !resp.auth_url.is_empty() {
                            format!("tailscale auth key rejected or needs approval: {}", resp.auth_url)
                        } else {
                            "tailscale node not authorized".to_string()
                        };
                        self.last_error = Some(err.clone());
                        self.control_stage = ControlStage::Error(err.clone());
                        return Err(err);
                    }

                    // Authorized: open streaming /machine/map.
                    self.registered = true;
                    self.open_map_stream()?;
                    return Ok(());
                }
                ControlStage::Mapping(map_id) => {
                    // Drain any completed lite-update streams first.
                    if !self.lite_streams.is_empty() {
                        let cc = self.control.as_mut().ok_or("control missing")?;
                        let mut keep = Vec::new();
                        for sid in self.lite_streams.drain(..) {
                            let done = matches!(cc.take_body(sid), Ok(H2Body::End) | Err(_));
                            if done {
                                cc.forget_stream(sid);
                            } else {
                                keep.push(sid);
                            }
                        }
                        self.lite_streams = keep;
                    }

                    let cc = self.control.as_mut().ok_or("control missing")?;
                    let status = cc.status(map_id).map_err(|e| format!("map status: {e}"))?;
                    let Some(status) = status else {
                        return Ok(());
                    };
                    if status != 200 {
                        cc.forget_stream(map_id);
                        if (status == 401 || status == 403) && self.registered {
                            // Previously registered node key was revoked/expired; re-register.
                            self.registered = false;
                            self.control_stage = ControlStage::Handshake;
                            continue;
                        }
                        let err = format!("map stream HTTP {status}");
                        self.last_error = Some(err.clone());
                        self.control_stage = ControlStage::Error(err.clone());
                        return Err(err);
                    }
                    let mut got_bytes = false;
                    loop {
                        match cc.take_body(map_id).map_err(|e| format!("map body: {e}"))? {
                            H2Body::Data(chunk) => {
                                self.map_buf.extend_from_slice(&chunk);
                                got_bytes = true;
                            }
                            H2Body::Pending => break,
                            H2Body::End => {
                                cc.forget_stream(map_id);
                                self.control_stage = ControlStage::Error("map stream ended".into());
                                break;
                            }
                        }
                    }
                    if got_bytes {
                        self.drain_map_messages()?;
                    }
                    return Ok(());
                }
            }
        }
    }

    fn open_map_stream(&mut self) -> Result<(), String> {
        let map_req = MapRequest {
            version: CAPABILITY_VERSION,
            compress: String::new(),
            keep_alive: true,
            node_key: fmt_node_pub(self.node_key.public()),
            disco_key: fmt_disco_pub(self.disco_key.public()),
            stream: true,
            hostinfo: self.build_hostinfo(),
            endpoints: Vec::new(),
            omit_peers: false,
            read_only: false,
        };
        let body = serde_json::to_vec(&map_req).map_err(|e| format!("encode map req: {e}"))?;
        let cc = self.control.as_mut().ok_or("control missing")?;
        let map_id = cc
            .request(
                "POST",
                "/machine/map",
                &[("content-type", "application/json")],
                &body,
            )
            .map_err(|e| format!("map request: {e}"))?;
        self.map_buf.clear();
        self.control_stage = ControlStage::Mapping(map_id);
        Ok(())
    }

    fn drain_map_messages(&mut self) -> Result<(), String> {
        loop {
            if self.map_buf.len() < 4 {
                return Ok(());
            }
            let len = u32::from_le_bytes([
                self.map_buf[0],
                self.map_buf[1],
                self.map_buf[2],
                self.map_buf[3],
            ]) as usize;
            if len > 16 * 1024 * 1024 {
                return Err(format!("map frame too large: {len}"));
            }
            if self.map_buf.len() < 4 + len {
                return Ok(());
            }
            let json_bytes = self.map_buf[4..4 + len].to_vec();
            self.map_buf.drain(..4 + len);
            let resp: MapResponse = serde_json::from_slice(&json_bytes)
                .map_err(|e| format!("parse MapResponse: {e}"))?;
            self.apply_map_response(resp);
        }
    }

    fn apply_map_response(&mut self, resp: MapResponse) {
        if !resp.domain.is_empty() {
            self.domain = resp.domain;
        }
        if let Some(dm) = resp.derp_map {
            for (rid, region) in dm.regions {
                self.derp_map.regions.insert(rid, region);
            }
        }
        if let Some(self_node) = resp.node {
            if let Some(v4) = self_node.addresses.iter().find_map(|(ip, _)| match ip {
                IpAddr::V4(v4) => Some(*v4),
                _ => None,
            }) {
                let changed = self.self_ip != Some(v4);
                self.self_ip = Some(v4);
                if changed {
                    self.init_smoltcp_iface(v4);
                }
            }
        }
        if let Some(full) = resp.peers {
            self.peers.clear();
            self.peers_by_key.clear();
            for p in full {
                self.upsert_peer(*p);
            }
        }
        if let Some(changed) = resp.peers_changed {
            for p in changed {
                self.upsert_peer(*p);
            }
        }
        if let Some(removed) = resp.peers_removed {
            for id in removed {
                if let Some(old) = self.peers.remove(&id) {
                    self.peers_by_key.remove(&old.key);
                }
            }
        }
        if let Some(patches) = resp.peers_changed_patch {
            for patch in patches {
                if let Some(peer) = self.peers.get_mut(&patch.node_id) {
                    if patch.derp_region != 0 {
                        peer.home_derp = patch.derp_region;
                    }
                }
            }
        }
        self.recompute_exit_node();
    }

    fn upsert_peer(&mut self, n: Node) {
        let Some(key) = n.key else {
            return;
        };
        let addresses: Vec<Ipv4Addr> = n
            .addresses
            .iter()
            .filter_map(|(ip, _)| match ip {
                IpAddr::V4(v4) => Some(*v4),
                _ => None,
            })
            .collect();
        let is_exit_node = n
            .allowed_ips
            .iter()
            .any(|(ip, prefix)| *prefix == 0 && matches!(ip, IpAddr::V4(v4) if *v4 == Ipv4Addr::UNSPECIFIED));
        let home_derp = n.home_derp_region().unwrap_or(0);
        let id = n.id;
        let info = PeerInfo {
            id,
            name: n.name,
            key,
            addresses,
            is_exit_node,
            home_derp,
        };
        self.peers_by_key.insert(key, id);
        self.peers.insert(id, info);
    }

    fn recompute_exit_node(&mut self) {
        let target = self.desired_exit_node.trim();
        if target.is_empty() {
            self.selected_exit_node_key = None;
            return;
        }
        let target_lower = target.trim_end_matches('.').to_ascii_lowercase();
        let target_ip = target.parse::<Ipv4Addr>().ok();

        let mut matched: Option<&PeerInfo> = None;
        for peer in self.peers.values() {
            if !peer.is_exit_node {
                continue;
            }
            if let Some(ip) = target_ip {
                if peer.addresses.contains(&ip) {
                    matched = Some(peer);
                    break;
                }
            }
            if peer.id.to_string() == target {
                matched = Some(peer);
                break;
            }
            let pname = peer.name.trim_end_matches('.').to_ascii_lowercase();
            let pshort = pname.split('.').next().unwrap_or("");
            if pname == target_lower || pshort == target_lower {
                matched = Some(peer);
                break;
            }
        }
        // Fallback: if the user passed an IP or name of a peer that wasn't flagged in AllowedIPs
        // yet (or is a direct tailnet peer), check all peers.
        if matched.is_none() {
            for peer in self.peers.values() {
                if let Some(ip) = target_ip {
                    if peer.addresses.contains(&ip) {
                        matched = Some(peer);
                        break;
                    }
                }
                let pname = peer.name.trim_end_matches('.').to_ascii_lowercase();
                let pshort = pname.split('.').next().unwrap_or("");
                if pname == target_lower || pshort == target_lower {
                    matched = Some(peer);
                    break;
                }
            }
        }
        self.selected_exit_node_key = matched.map(|p| p.key);
        if let Some(key) = self.selected_exit_node_key {
            self.tunnels
                .entry(key)
                .or_insert_with(|| Tunn::new(self.node_key.clone(), key));
        }
    }

    /// Returns the preferred DERP relay to connect to (the selected exit node's home DERP,
    /// or the first non-avoided region with a relay node).
    pub fn desired_derp_target(&self) -> Option<DerpTarget> {
        let mut preferred_region = 0i32;
        if let Some(exit_key) = self.selected_exit_node_key {
            if let Some(pid) = self.peers_by_key.get(&exit_key) {
                if let Some(p) = self.peers.get(pid) {
                    if p.home_derp != 0 {
                        preferred_region = p.home_derp;
                    }
                }
            }
        }
        if preferred_region != 0 {
            if let Some(t) = self.derp_target_for_region(preferred_region) {
                return Some(t);
            }
        }
        for (&rid, region) in &self.derp_map.regions {
            if region.avoid {
                continue;
            }
            if let Some(t) = self.derp_target_for_region(rid) {
                return Some(t);
            }
        }
        None
    }

    fn derp_target_for_region(&self, region_id: i32) -> Option<DerpTarget> {
        let region = self.derp_map.regions.get(&region_id)?;
        let node = region.nodes.iter().find(|n| !n.stun_only)?;
        let port = if node.derp_port > 0 {
            node.derp_port as u16
        } else {
            443
        };
        Some(DerpTarget {
            region_id,
            host: node.host_name.clone(),
            port,
        })
    }

    /// Starts a new DERP session to `(region_id, host, port)` and notifies controlplane of our
    /// `PreferredDERP` so the exit node knows where to send reply packets.
    pub fn start_derp(&mut self, region_id: i32, host: &str, port: u16, now_ms: u64) {
        self.now_ms.store(now_ms, Ordering::Relaxed);
        let sess = DerpSession::new(host, &self.node_key);
        self.derp = Some(sess);
        self.derp_region = region_id;
        self.derp_host = Some(host.to_string());
        self.derp_port = port;
        self.derp_last_ping_ms = now_ms;
        self.send_preferred_derp_update();
    }

    fn send_preferred_derp_update(&mut self) {
        if self.derp_region == 0 {
            return;
        }
        if !matches!(self.control_stage, ControlStage::Mapping(_)) {
            return;
        }
        let req = MapRequest {
            version: CAPABILITY_VERSION,
            compress: String::new(),
            keep_alive: false,
            node_key: fmt_node_pub(self.node_key.public()),
            disco_key: fmt_disco_pub(self.disco_key.public()),
            stream: false,
            hostinfo: self.build_hostinfo(),
            endpoints: Vec::new(),
            omit_peers: true,
            read_only: false,
        };
        let Ok(body) = serde_json::to_vec(&req) else {
            return;
        };
        if let Some(cc) = self.control.as_mut() {
            if let Ok(sid) = cc.request(
                "POST",
                "/machine/map",
                &[("content-type", "application/json")],
                &body,
            ) {
                self.lite_streams.push(sid);
            }
        }
    }

    pub fn take_derp_output(&mut self) -> Vec<u8> {
        self.derp
            .as_mut()
            .map(DerpSession::take_output)
            .unwrap_or_default()
    }

    pub fn feed_derp(&mut self, data: &[u8], now_ms: u64) -> Result<(), String> {
        self.now_ms.store(now_ms, Ordering::Relaxed);
        let Some(derp) = self.derp.as_mut() else {
            return Ok(());
        };
        let was_ready = derp.is_ready();
        derp.feed(data).map_err(|e| {
            let msg = format!("derp feed: {e}");
            self.last_error = Some(msg.clone());
            msg
        })?;
        let mut events = Vec::new();
        while let Some(ev) = derp.poll_event().map_err(|e| format!("derp poll: {e}"))? {
            events.push(ev);
        }
        let now_ready = derp.is_ready();

        // As soon as DERP finishes handshake, mark as our preferred relay and initiate WireGuard
        // handshake with the exit node.
        if !was_ready && now_ready {
            if let Some(derp) = self.derp.as_mut() {
                derp.note_preferred(true);
            }
            if let Some(exit_key) = self.selected_exit_node_key {
                self.ensure_wg_initiation(exit_key, now_ms);
            }
        }

        for ev in events {
            match ev {
                DerpEvent::Packet { src, data } => {
                    self.handle_derp_packet(src, &data, now_ms);
                }
                DerpEvent::PeerGone(_) | DerpEvent::Health(_) | DerpEvent::Restarting | DerpEvent::Pong(_) => {}
            }
        }
        Ok(())
    }

    fn handle_derp_packet(&mut self, src: [u8; 32], pkt: &[u8], now_ms: u64) {
        let Some(kind) = message_type(pkt) else {
            return;
        };
        let ts_now = TsInstant::from_millis(now_ms);
        match kind {
            MSG_INITIATION => {
                if let Ok(ci) = consume_initiation(&self.node_key, pkt) {
                    let tunn = self
                        .tunnels
                        .entry(ci.peer_public)
                        .or_insert_with(|| Tunn::new(self.node_key.clone(), ci.peer_public));
                    if let Ok(reply) = tunn.accept_initiation(ci, ts_now) {
                        if let Some(derp) = self.derp.as_mut() {
                            let _ = derp.send_packet(&src, &reply);
                        }
                    }
                }
            }
            MSG_RESPONSE => {
                if let Some(tunn) = self.tunnels.get_mut(&src) {
                    if let Ok(queued) = tunn.consume_response(pkt, ts_now) {
                        if let Some(derp) = self.derp.as_mut() {
                            for out_pkt in queued {
                                let _ = derp.send_packet(&src, &out_pkt);
                            }
                        }
                    }
                }
            }
            MSG_TRANSPORT => {
                if let Some(tunn) = self.tunnels.get_mut(&src) {
                    if let Ok(Some(ip_pkt)) = tunn.consume_transport(pkt, ts_now) {
                        self.device.rx.push_back(ip_pkt);
                    }
                }
            }
            _ => {}
        }
    }

    fn ensure_wg_initiation(&mut self, peer_key: [u8; 32], now_ms: u64) {
        let ts_now = TsInstant::from_millis(now_ms);
        let wall = WallClock::default();
        let tunn = self
            .tunnels
            .entry(peer_key)
            .or_insert_with(|| Tunn::new(self.node_key.clone(), peer_key));
        if let Some(init_pkt) = tunn.initiate_if_needed(ts_now, wall) {
            if let Some(derp) = self.derp.as_mut() {
                let _ = derp.send_packet(&peer_key, &init_pkt);
            }
        }
    }

    fn init_smoltcp_iface(&mut self, self_ip: Ipv4Addr) {
        let now_ms = self.now_ms.load(Ordering::Relaxed);
        let cfg = IfaceConfig::new(HardwareAddress::Ip);
        let mut iface = Interface::new(cfg, &mut self.device, SmolInstant::from_millis(now_ms as i64));
        iface.update_ip_addrs(|addrs| {
            addrs
                .push(IpCidr::new(
                    IpAddress::Ipv4(Ipv4Address::from(self_ip)),
                    32,
                ))
                .ok();
        });
        // Virtual gateway for Medium::Ip; all non-local IPv4 packets emit via VirtualIpDevice::tx.
        let _ = iface
            .routes_mut()
            .add_default_ipv4_route(Ipv4Address::new(100, 64, 0, 1));
        self.iface = Some(iface);

        // Allocate shared UDP socket for DNS queries through the exit node.
        if self.dns_socket.is_none() {
            let rx_buf = udp::PacketBuffer::new(
                vec![udp::PacketMetadata::EMPTY; 32],
                vec![0u8; 16_384],
            );
            let tx_buf = udp::PacketBuffer::new(
                vec![udp::PacketMetadata::EMPTY; 32],
                vec![0u8; 8_192],
            );
            let mut sock = udp::Socket::new(rx_buf, tx_buf);
            let _ = sock.bind(53_053);
            let handle = self.sockets.add(sock);
            self.dns_socket = Some(handle);
        }
    }

    fn build_hostinfo(&self) -> Hostinfo {
        let net_info = if self.derp_region != 0 {
            Some(NetInfo {
                preferred_derp: self.derp_region,
                working_udp: Some(false),
                working_ipv6: Some(false),
                link_type: "wired".to_string(),
                derp_latency: BTreeMap::new(),
            })
        } else {
            None
        };
        Hostinfo {
            ipn_version: "1.80.0-browsish-do".to_string(),
            os: "linux".to_string(),
            os_version: "workerd".to_string(),
            distro: "browsish-do".to_string(),
            device_model: "cloudflare-do".to_string(),
            hostname: self.hostname.clone(),
            go_arch: "wasm".to_string(),
            machine: "wasm32".to_string(),
            userspace: true,
            net_info,
        }
    }

    fn route_peer_for_ip(&self, dst: Ipv4Addr) -> Option<[u8; 32]> {
        for peer in self.peers.values() {
            if peer.addresses.contains(&dst) {
                return Some(peer.key);
            }
        }
        self.selected_exit_node_key
    }

    fn resolve_peer_magicdns(&self, host: &str) -> Option<Ipv4Addr> {
        let h = host.trim_end_matches('.').to_ascii_lowercase();
        for peer in self.peers.values() {
            let pname = peer.name.trim_end_matches('.').to_ascii_lowercase();
            let pshort = pname.split('.').next().unwrap_or("");
            if pname == h || (!pshort.is_empty() && pshort == h) {
                if let Some(&ip) = peer.addresses.first() {
                    return Some(ip);
                }
            }
        }
        None
    }

    /// True once registered, assigned a tailnet IPv4, and connected to a DERP relay.
    pub fn is_tailnet_ready(&self) -> bool {
        let derp_ready = self.derp.as_ref().is_some_and(DerpSession::is_ready);
        self.self_ip.is_some() && derp_ready
    }

    /// True once connected to the tailnet AND the selected exit node's WireGuard session is up.
    pub fn is_tunnel_ready(&self) -> bool {
        let wg_ready = self
            .selected_exit_node_key
            .and_then(|k| self.tunnels.get(&k))
            .is_some_and(Tunn::has_session);
        self.is_tailnet_ready() && wg_ready
    }

    /// True if `host` belongs to this tailnet (CGNAT 100.64.0.0/10, known MagicDNS peer,
    /// `*.ts.net`, or `*.<domain>`).
    pub fn can_route_host(&self, host: &str) -> bool {
        let h = host.trim_end_matches('.').to_ascii_lowercase();
        if let Ok(ip) = h.parse::<Ipv4Addr>() {
            let [a, b, _, _] = ip.octets();
            return a == 100 && (64..=127).contains(&b);
        }
        if h.ends_with(".ts.net") {
            return true;
        }
        if !self.domain.is_empty() {
            let dom = self.domain.trim_end_matches('.').to_ascii_lowercase();
            if h == dom || h.ends_with(&format!(".{dom}")) {
                return true;
            }
        }
        self.resolve_peer_magicdns(&h).is_some()
    }

    /// Enqueues a new HTTP/HTTPS request routed over the Tailscale tunnel.
    pub fn start_request(
        &mut self,
        input: HttpRequestInput,
        body: &[u8],
        now_ms: u64,
    ) -> Result<u32, String> {
        self.now_ms.store(now_ms, Ordering::Relaxed);
        let (is_https, host, port, path_and_query, host_header) = parse_http_url(&input.url)?;
        let method = input.method.to_ascii_uppercase();
        let is_head = method == "HEAD";
        let raw_request = serialize_request(&method, &path_and_query, &host_header, &input.headers, body);

        let id = self.next_req_id;
        self.next_req_id = self.next_req_id.wrapping_add(1).max(1);

        // Immediate IP resolution if IPv4 literal, MagicDNS peer, or cached.
        let resolved_ip = host
            .parse::<Ipv4Addr>()
            .ok()
            .or_else(|| self.resolve_peer_magicdns(&host))
            .or_else(|| {
                self.dns_cache
                    .get(&host.to_ascii_lowercase())
                    .and_then(|&(ip, exp)| (now_ms < exp).then_some(ip))
            });

        let phase = if resolved_ip.is_some() {
            HttpPhase::ConnectingTcp
        } else {
            self.enqueue_dns_query(&host, now_ms);
            HttpPhase::ResolvingDns
        };

        self.requests.insert(
            id,
            ActiveHttpRequest {
                id,
                host,
                port,
                is_https,
                raw_request,
                request_offset: 0,
                target_ip: resolved_ip,
                phase,
                socket: None,
                tls: None,
                tls_in_buf: Vec::new(),
                tls_out_buf: Vec::new(),
                parser: ResponseParser::new(is_head),
                started_ms: now_ms,
                timeout_ms: input.timeout_ms.unwrap_or(REQ_DEFAULT_TIMEOUT_MS),
            },
        );
        Ok(id)
    }

    pub fn cancel_request(&mut self, id: u32) {
        if let Some(req) = self.requests.remove(&id) {
            if let Some(handle) = req.socket {
                self.sockets.remove(handle);
            }
        }
        self.completed_by_id.remove(&id);
    }

    fn enqueue_dns_query(&mut self, host: &str, now_ms: u64) {
        let lower = host.to_ascii_lowercase();
        if self.pending_dns.values().any(|q| q.host == lower) {
            return;
        }
        let tx_id = self.next_dns_tx;
        self.next_dns_tx = self.next_dns_tx.wrapping_add(1).max(1);
        self.pending_dns.insert(
            tx_id,
            PendingDns {
                tx_id,
                host: lower,
                started_ms: now_ms,
                last_sent_ms: 0,
                attempts: 0,
            },
        );
    }

    fn alloc_ephemeral_port(&mut self) -> u16 {
        let p = self.next_ephemeral_port;
        self.next_ephemeral_port = if p >= 64_999 { 49_152 } else { p + 1 };
        p
    }

    /// Advances WireGuard timers, DERP keepalives, `smoltcp` TCP/UDP sockets, DNS queries,
    /// TLS sessions, and HTTP/1.1 requests.
    pub fn tick(&mut self, now_ms: u64) {
        self.now_ms.store(now_ms, Ordering::Relaxed);
        let ts_now = TsInstant::from_millis(now_ms);
        let wall = WallClock::default();

        // 1. DERP keepalive ping
        if let Some(derp) = self.derp.as_mut() {
            if derp.is_ready() && now_ms.saturating_sub(self.derp_last_ping_ms) >= DERP_KEEPALIVE_MS
            {
                derp.ping(now_ms.to_le_bytes());
                self.derp_last_ping_ms = now_ms;
            }
        }

        // 2. WireGuard timers + initiation
        if let Some(exit_key) = self.selected_exit_node_key {
            if self.derp.as_ref().is_some_and(DerpSession::is_ready) {
                self.ensure_wg_initiation(exit_key, now_ms);
            }
        }
        if self.derp.as_ref().is_some_and(DerpSession::is_ready) {
            let mut outgoing_wg: Vec<([u8; 32], Vec<u8>)> = Vec::new();
            for (&peer_key, tunn) in &mut self.tunnels {
                for pkt in tunn.tick(ts_now, wall) {
                    outgoing_wg.push((peer_key, pkt));
                }
            }
            if let Some(derp) = self.derp.as_mut() {
                for (peer_key, pkt) in outgoing_wg {
                    let _ = derp.send_packet(&peer_key, &pkt);
                }
            }
        }

        // 3. Poll smoltcp ingress first so RX packets deliver to DNS & TCP sockets.
        if let Some(iface) = self.iface.as_mut() {
            iface.poll(
                SmolInstant::from_millis(now_ms as i64),
                &mut self.device,
                &mut self.sockets,
            );
        }

        // 4. Drive DNS UDP socket (RX answers + TX retries)
        self.drive_dns(now_ms);

        // 5. Drive all active HTTP/HTTPS requests
        self.drive_http_requests(now_ms);

        // 6. Poll smoltcp egress so newly written TCP/UDP segments turn into IPv4 packets.
        if let Some(iface) = self.iface.as_mut() {
            iface.poll(
                SmolInstant::from_millis(now_ms as i64),
                &mut self.device,
                &mut self.sockets,
            );
        }

        // 7. Encapsulate every emitted IPv4 packet via WireGuard -> DERP.
        self.flush_tx_to_wireguard(now_ms);
    }

    fn drive_dns(&mut self, now_ms: u64) {
        let Some(dns_handle) = self.dns_socket else {
            return;
        };
        let sock = self.sockets.get_mut::<udp::Socket>(dns_handle);

        // Receive DNS responses
        let mut failed_dns: Vec<(String, u8)> = Vec::new();
        while sock.can_recv() {
            if let Ok((pkt, _meta)) = sock.recv() {
                if let Some((tx_id, maybe_ans, rcode)) = decode_a_response(pkt) {
                    if let Some(pending) = self.pending_dns.remove(&tx_id) {
                        if let Some(ans) = maybe_ans {
                            let exp = now_ms.saturating_add((ans.ttl_secs as u64) * 1000);
                            self.dns_cache.insert(pending.host.clone(), (ans.ip, exp));
                        } else if rcode != 0 {
                            failed_dns.push((pending.host, rcode));
                        }
                    }
                }
            }
        }
        for (host, rcode) in failed_dns {
            let failed_ids: Vec<u32> = self
                .requests
                .values()
                .filter(|r| {
                    matches!(r.phase, HttpPhase::ResolvingDns)
                        && r.host.eq_ignore_ascii_case(&host)
                })
                .map(|r| r.id)
                .collect();
            for fid in failed_ids {
                self.fail_request(fid, format!("DNS lookup failed for {host} (rcode={rcode})"));
            }
        }

        // Send / retry pending DNS queries once tunnel is ready
        if !self.is_tunnel_ready() {
            return;
        }
        let mut timed_out_hosts = Vec::new();
        let sock = self.sockets.get_mut::<udp::Socket>(dns_handle);
        self.pending_dns.retain(|_, q| {
            if now_ms.saturating_sub(q.started_ms) >= DNS_TIMEOUT_MS {
                timed_out_hosts.push(q.host.clone());
                return false;
            }
            if q.attempts == 0 || now_ms.saturating_sub(q.last_sent_ms) >= DNS_RETRY_MS {
                if sock.can_send() {
                    if let Some(pkt) = encode_a_query(q.tx_id, &q.host) {
                        let server = if q.attempts % 2 == 0 {
                            DNS_UPSTREAM_PRIMARY
                        } else {
                            DNS_UPSTREAM_SECONDARY
                        };
                        let ep = IpEndpoint::new(IpAddress::Ipv4(Ipv4Address::from(server)), 53);
                        if sock.send_slice(&pkt, ep).is_ok() {
                            q.last_sent_ms = now_ms;
                            q.attempts += 1;
                        }
                    }
                }
            }
            true
        });

        for host in timed_out_hosts {
            let failed_ids: Vec<u32> = self
                .requests
                .values()
                .filter(|r| {
                    matches!(r.phase, HttpPhase::ResolvingDns)
                        && r.host.eq_ignore_ascii_case(&host)
                })
                .map(|r| r.id)
                .collect();
            for fid in failed_ids {
                self.fail_request(fid, format!("DNS timeout for {host}"));
            }
        }
    }

    fn drive_http_requests(&mut self, now_ms: u64) {
        let ids: Vec<u32> = self.requests.keys().copied().collect();
        for id in ids {
            let Some(mut req) = self.requests.remove(&id) else {
                continue;
            };

            if now_ms.saturating_sub(req.started_ms) >= req.timeout_ms {
                if let Some(h) = req.socket {
                    self.sockets.remove(h);
                }
                self.push_error_response(id, format!("tailscale request timeout after {}ms", req.timeout_ms));
                continue;
            }

            // Phase 1: waiting for DNS
            if matches!(req.phase, HttpPhase::ResolvingDns) {
                let lower = req.host.to_ascii_lowercase();
                if let Some(ip) = self
                    .resolve_peer_magicdns(&req.host)
                    .or_else(|| self.dns_cache.get(&lower).map(|&(ip, _)| ip))
                {
                    req.target_ip = Some(ip);
                    req.phase = HttpPhase::ConnectingTcp;
                } else {
                    self.requests.insert(id, req);
                    continue;
                }
            }

            // Phase 2: open smoltcp TCP socket once target peer's WireGuard session is ready
            if matches!(req.phase, HttpPhase::ConnectingTcp) {
                if !self.is_tailnet_ready() || self.iface.is_none() {
                    self.requests.insert(id, req);
                    continue;
                }
                let Some(ip) = req.target_ip else {
                    self.push_error_response(id, "missing target IP".into());
                    continue;
                };
                let Some(peer_key) = self.route_peer_for_ip(ip) else {
                    self.push_error_response(
                        id,
                        format!("no tailscale route for {ip} (select an exit node)"),
                    );
                    continue;
                };
                let peer_wg_ready = self
                    .tunnels
                    .get(&peer_key)
                    .is_some_and(Tunn::has_session);
                if !peer_wg_ready {
                    self.ensure_wg_initiation(peer_key, now_ms);
                    self.requests.insert(id, req);
                    continue;
                }
                if req.is_https {
                    let sni = match ServerName::try_from(req.host.clone()) {
                        Ok(s) => s,
                        Err(e) => {
                            self.push_error_response(id, format!("invalid TLS SNI {}: {e}", req.host));
                            continue;
                        }
                    };
                    match UnbufferedClientConnection::new(self.tls_config.clone(), sni) {
                        Ok(conn) => req.tls = Some(conn),
                        Err(e) => {
                            self.push_error_response(id, format!("rustls init: {e}"));
                            continue;
                        }
                    }
                }
                let rx_buf = tcp::SocketBuffer::new(vec![0u8; TCP_BUF_SIZE]);
                let tx_buf = tcp::SocketBuffer::new(vec![0u8; TCP_BUF_SIZE]);
                let mut sock = tcp::Socket::new(rx_buf, tx_buf);
                sock.set_timeout(Some(smoltcp::time::Duration::from_secs(20)));
                let local_port = self.alloc_ephemeral_port();
                let remote = IpEndpoint::new(IpAddress::Ipv4(Ipv4Address::from(ip)), req.port);
                let cx = self.iface.as_mut().unwrap().context();
                if let Err(e) = sock.connect(cx, remote, local_port) {
                    self.push_error_response(id, format!("tcp connect: {e:?}"));
                    continue;
                }
                let handle = self.sockets.add(sock);
                req.socket = Some(handle);
                req.phase = HttpPhase::Running;
            }

            // Phase 3: pump TCP <-> (optional rustls) <-> HTTP/1.1 parser
            let Some(handle) = req.socket else {
                self.push_error_response(id, "missing TCP socket".into());
                continue;
            };
            let mut fatal_err: Option<String> = None;
            {
                let sock = self.sockets.get_mut::<tcp::Socket>(handle);
                if let Some(tls) = req.tls.as_mut() {
                    // 1) Read ciphertext from TCP into tls_in_buf
                    while sock.can_recv() {
                        let mut tmp = [0u8; 16_384];
                        match sock.recv_slice(&mut tmp) {
                            Ok(0) => break,
                            Ok(n) => req.tls_in_buf.extend_from_slice(&tmp[..n]),
                            Err(_) => break,
                        }
                    }

                    // 2) Step rustls unbuffered sans-IO state machine
                    loop {
                        let UnbufferedStatus { discard, state } =
                            tls.process_tls_records(&mut req.tls_in_buf);
                        let state = match state {
                            Ok(s) => s,
                            Err(e) => {
                                if discard > 0 {
                                    req.tls_in_buf.drain(..discard);
                                }
                                fatal_err = Some(format!("tls error: {e}"));
                                break;
                            }
                        };
                        let mut made_progress = discard > 0;
                        match state {
                            ConnectionState::ReadTraffic(mut rt) => {
                                while let Some(res) = rt.next_record() {
                                    match res {
                                        Ok(rec) => {
                                            req.parser.feed(rec.payload);
                                            made_progress = true;
                                        }
                                        Err(e) => {
                                            fatal_err = Some(format!("tls traffic: {e}"));
                                            break;
                                        }
                                    }
                                }
                            }
                            ConnectionState::EncodeTlsData(mut enc) => {
                                let mut buf = vec![0u8; 18_432];
                                match enc.encode(&mut buf) {
                                    Ok(n) => {
                                        req.tls_out_buf.extend_from_slice(&buf[..n]);
                                        made_progress = true;
                                    }
                                    Err(EncodeError::InsufficientSize(is)) => {
                                        let mut big = vec![0u8; is.required_size];
                                        match enc.encode(&mut big) {
                                            Ok(n) => {
                                                req.tls_out_buf.extend_from_slice(&big[..n]);
                                                made_progress = true;
                                            }
                                            Err(e) => {
                                                fatal_err = Some(format!("tls encode: {e}"));
                                            }
                                        }
                                    }
                                    Err(e) => {
                                        fatal_err = Some(format!("tls encode: {e}"));
                                    }
                                }
                            }
                            ConnectionState::TransmitTlsData(tx) => {
                                tx.done();
                                made_progress = true;
                            }
                            ConnectionState::WriteTraffic(mut wt) => {
                                if req.request_offset < req.raw_request.len() {
                                    let chunk = &req.raw_request[req.request_offset..];
                                    let send_len = chunk.len().min(16_384);
                                    let mut buf = vec![0u8; send_len + 256];
                                    match wt.encrypt(&chunk[..send_len], &mut buf) {
                                        Ok(n) => {
                                            req.tls_out_buf.extend_from_slice(&buf[..n]);
                                            req.request_offset += send_len;
                                            made_progress = true;
                                        }
                                        Err(EncryptError::InsufficientSize(is)) => {
                                            let mut big = vec![0u8; is.required_size];
                                            match wt.encrypt(&chunk[..send_len], &mut big) {
                                                Ok(n) => {
                                                    req.tls_out_buf.extend_from_slice(&big[..n]);
                                                    req.request_offset += send_len;
                                                    made_progress = true;
                                                }
                                                Err(e) => {
                                                    fatal_err = Some(format!("tls encrypt: {e}"));
                                                }
                                            }
                                        }
                                        Err(e) => {
                                            fatal_err = Some(format!("tls encrypt: {e}"));
                                        }
                                    }
                                }
                            }
                            ConnectionState::Closed => {
                                req.parser.finish_eof();
                            }
                            ConnectionState::BlockedHandshake | _ => {}
                        }
                        if discard > 0 {
                            req.tls_in_buf.drain(..discard);
                        }
                        if !made_progress || fatal_err.is_some() {
                            break;
                        }
                    }

                    // 3) Flush encrypted TLS records -> TCP
                    if fatal_err.is_none() && !req.tls_out_buf.is_empty() && sock.can_send() {
                        if let Ok(sent) = sock.send_slice(&req.tls_out_buf) {
                            req.tls_out_buf.drain(..sent);
                        }
                    }
                } else {
                    // Plain HTTP over TCP
                    if req.request_offset < req.raw_request.len() && sock.can_send() {
                        if let Ok(n) = sock.send_slice(&req.raw_request[req.request_offset..]) {
                            req.request_offset += n;
                        }
                    }
                    while sock.can_recv() {
                        let mut tmp = [0u8; 16_384];
                        match sock.recv_slice(&mut tmp) {
                            Ok(0) => break,
                            Ok(n) => req.parser.feed(&tmp[..n]),
                            Err(_) => break,
                        }
                    }
                }

                // Check socket close / EOF
                if fatal_err.is_none()
                    && !req.parser.is_done()
                    && matches!(
                        sock.state(),
                        tcp::State::CloseWait
                            | tcp::State::Closed
                            | tcp::State::TimeWait
                            | tcp::State::LastAck
                    )
                    && !sock.can_recv()
                {
                    req.parser.finish_eof();
                }
            }

            if let Some(err) = fatal_err.or_else(|| req.parser.error().map(str::to_string)) {
                self.sockets.remove(handle);
                self.push_error_response(id, err);
                continue;
            }
            if req.parser.is_done() {
                self.sockets.remove(handle);
                if let Some(parsed) = req.parser.take_response() {
                    self.push_ok_response(id, parsed);
                } else {
                    self.push_error_response(id, "HTTP parser finished without response".into());
                }
                continue;
            }
            self.requests.insert(id, req);
        }
    }

    fn flush_tx_to_wireguard(&mut self, now_ms: u64) {
        let ts_now = TsInstant::from_millis(now_ms);
        let wall = WallClock::default();
        while let Some(ip_pkt) = self.device.tx.pop_front() {
            if ip_pkt.len() < 20 || (ip_pkt[0] >> 4) != 4 {
                continue;
            }
            let dst = Ipv4Addr::new(ip_pkt[16], ip_pkt[17], ip_pkt[18], ip_pkt[19]);
            let Some(peer_key) = self.route_peer_for_ip(dst) else {
                continue;
            };
            let tunn = self
                .tunnels
                .entry(peer_key)
                .or_insert_with(|| Tunn::new(self.node_key.clone(), peer_key));
            let wg_pkts = tunn.encapsulate(&ip_pkt, ts_now, wall);
            if let Some(derp) = self.derp.as_mut() {
                if derp.is_ready() {
                    for wg in wg_pkts {
                        let _ = derp.send_packet(&peer_key, &wg);
                    }
                }
            }
        }
    }

    fn fail_request(&mut self, id: u32, err: String) {
        if let Some(req) = self.requests.remove(&id) {
            if let Some(h) = req.socket {
                self.sockets.remove(h);
            }
        }
        self.push_error_response(id, err);
    }

    fn push_ok_response(&mut self, id: u32, resp: ParsedResponse) {
        let item = CompletedResponse {
            meta: HttpResponseMeta {
                id,
                ok: true,
                status: resp.status,
                status_text: resp.status_text,
                headers: resp.headers,
                error: None,
            },
            body: resp.body,
        };
        self.completed.push_back(item);
    }

    fn push_error_response(&mut self, id: u32, error: String) {
        let item = CompletedResponse {
            meta: HttpResponseMeta {
                id,
                ok: false,
                status: 0,
                status_text: String::new(),
                headers: Vec::new(),
                error: Some(error),
            },
            body: Vec::new(),
        };
        self.completed.push_back(item);
    }

    pub fn poll_completed_meta(&mut self) -> Option<HttpResponseMeta> {
        let item = self.completed.pop_front()?;
        let id = item.meta.id;
        let meta = HttpResponseMeta {
            id: item.meta.id,
            ok: item.meta.ok,
            status: item.meta.status,
            status_text: item.meta.status_text.clone(),
            headers: item.meta.headers.clone(),
            error: item.meta.error.clone(),
        };
        self.completed_by_id.insert(id, item);
        Some(meta)
    }

    pub fn take_completed_body(&mut self, id: u32) -> Vec<u8> {
        self.completed_by_id
            .remove(&id)
            .map(|c| c.body)
            .unwrap_or_default()
    }

    pub fn status(&self) -> EngineStatus {
        let stage = match &self.control_stage {
            ControlStage::Idle => "idle".to_string(),
            ControlStage::Handshake => "control_handshake".to_string(),
            ControlStage::Registering(_) => "registering".to_string(),
            ControlStage::Mapping(_) => "mapped".to_string(),
            ControlStage::Error(e) => format!("error: {e}"),
        };
        let exit_peer = self
            .selected_exit_node_key
            .and_then(|k| self.peers_by_key.get(&k))
            .and_then(|id| self.peers.get(id));
        let wg_ready = self
            .selected_exit_node_key
            .and_then(|k| self.tunnels.get(&k))
            .is_some_and(Tunn::has_session);
        let available_exit_nodes: Vec<ExitNodeInfo> = self
            .peers
            .values()
            .filter(|p| p.is_exit_node)
            .map(|p| {
                let dns_name = p.name.trim_end_matches('.').to_string();
                let host_name = dns_name
                    .split('.')
                    .next()
                    .unwrap_or(&dns_name)
                    .to_string();
                let ip = p
                    .addresses
                    .first()
                    .map(|ip| ip.to_string())
                    .unwrap_or_default();
                ExitNodeInfo {
                    id: p.id.to_string(),
                    host_name,
                    dns_name,
                    ip,
                    online: p.home_derp != 0,
                    active: self.selected_exit_node_key == Some(p.key),
                }
            })
            .collect();
        EngineStatus {
            stage,
            self_ip: self.self_ip.map(|ip| ip.to_string()),
            domain: self.domain.clone(),
            derp_region: self.derp_region,
            derp_host: self.derp_host.clone(),
            derp_ready: self.derp.as_ref().is_some_and(DerpSession::is_ready),
            tailnet_ready: self.is_tailnet_ready(),
            exit_node_name: exit_peer.map(|p| p.name.clone()),
            exit_node_ip: exit_peer
                .and_then(|p| p.addresses.first())
                .map(|ip| ip.to_string()),
            wg_ready,
            peers_count: self.peers.len(),
            available_exit_nodes,
            active_requests: self.requests.len(),
            last_error: self.last_error.clone(),
        }
    }
}

/// Parses an `http://` or `https://` URL into `(is_https, host, port, path_and_query, host_header)`.
fn parse_http_url(url: &str) -> Result<(bool, String, u16, String, String), String> {
    let (is_https, rest) = if let Some(r) = url.strip_prefix("https://") {
        (true, r)
    } else if let Some(r) = url.strip_prefix("http://") {
        (false, r)
    } else {
        return Err(format!("unsupported URL scheme: {url}"));
    };
    let (authority, path_raw) = match rest.find(|c| c == '/' || c == '?' || c == '#') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    // Strip fragment from path
    let path_no_frag = path_raw.split('#').next().unwrap_or("/");
    let path_and_query = if path_no_frag.is_empty() {
        "/".to_string()
    } else if path_no_frag.starts_with('?') {
        format!("/{path_no_frag}")
    } else {
        path_no_frag.to_string()
    };

    // Strip optional userinfo@
    let hostport = authority.rsplit('@').next().unwrap_or(authority);
    let default_port = if is_https { 443 } else { 80 };
    let (host, port) = if let Some((h, p)) = hostport.rsplit_once(':') {
        if !h.contains(']') {
            let port = p
                .parse::<u16>()
                .map_err(|_| format!("invalid port in URL: {url}"))?;
            (h.to_string(), port)
        } else {
            (hostport.to_string(), default_port)
        }
    } else {
        (hostport.to_string(), default_port)
    };
    if host.is_empty() {
        return Err(format!("empty host in URL: {url}"));
    }
    let host_header = if port == default_port {
        host.clone()
    } else {
        format!("{host}:{port}")
    };
    Ok((is_https, host, port, path_and_query, host_header))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_urls_cleanly() {
        let (https, host, port, pq, hh) =
            parse_http_url("https://news.ycombinator.com/news?p=2#top").unwrap();
        assert!(https);
        assert_eq!(host, "news.ycombinator.com");
        assert_eq!(port, 443);
        assert_eq!(pq, "/news?p=2");
        assert_eq!(hh, "news.ycombinator.com");

        let (https, host, port, pq, hh) = parse_http_url("http://100.64.1.2:8080").unwrap();
        assert!(!https);
        assert_eq!(host, "100.64.1.2");
        assert_eq!(port, 8080);
        assert_eq!(pq, "/");
        assert_eq!(hh, "100.64.1.2:8080");
    }
}
