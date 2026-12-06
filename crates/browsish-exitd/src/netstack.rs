use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use bvs_proto::exit_tunnel::{ExitMsg, is_private_or_loopback_ip};
use smoltcp::iface::{Config, Interface, SocketHandle, SocketSet};
use smoltcp::phy::{Device, DeviceCapabilities, Medium, RxToken, TxToken};
use smoltcp::socket::tcp;
use smoltcp::time::Instant as SmolInstant;
use smoltcp::wire::{HardwareAddress, IpAddress, IpCidr, IpListenEndpoint};
use tokio::sync::mpsc;
use tracing::{debug, trace};

const TCP_BUF_SIZE: usize = 128 * 1024;
const UDP_FLOW_IDLE_TIMEOUT: Duration = Duration::from_secs(120);
const PENDING_SYN_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_PENDING_SYNS: usize = 512;

#[derive(Debug, Default)]
pub struct TunnelCounters {
    pub active_tcp: AtomicUsize,
    pub active_udp: AtomicUsize,
    pub bytes_up: AtomicU64,
    pub bytes_down: AtomicU64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct TcpTuple {
    src: SocketAddr,
    dst: SocketAddr,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct UdpFlowKey {
    src: SocketAddr,
}

struct UdpFlow {
    flow_id: u32,
    src: SocketAddr,
    /// When Chrome sends DNS (port 53) to a container-internal resolver IP
    /// (e.g. 127.0.0.11 or 169.254.x.x), we forward to 1.1.1.1:53 (or IPv6
    /// equivalent) and rewrite replies back to appear from `dns_rewrite_from`.
    dns_rewrite_from: Option<IpAddr>,
    last_active: Instant,
}

struct PendingTcpOpen {
    tuple: TcpTuple,
    syn_packet: Vec<u8>,
    created_at: Instant,
}

struct ActiveTcpStream {
    tuple: TcpTuple,
    handle: SocketHandle,
    downlink_buf: VecDeque<u8>,
    remote_fin: bool,
    local_fin_sent: bool,
}

/// Virtual IP-layer `smoltcp::phy::Device` backed by in-memory queues so the
/// packet engine is 100% platform-independent and directly unit-testable.
struct VirtualIpDevice {
    rx_queue: VecDeque<Vec<u8>>,
    tx_queue: VecDeque<Vec<u8>>,
    mtu: usize,
}

impl VirtualIpDevice {
    fn new(mtu: usize) -> Self {
        Self {
            rx_queue: VecDeque::new(),
            tx_queue: VecDeque::new(),
            mtu,
        }
    }
}

struct MemRxToken(Vec<u8>);
impl RxToken for MemRxToken {
    fn consume<R, F>(mut self, f: F) -> R
    where
        F: FnOnce(&[u8]) -> R,
    {
        let _ = &mut self.0;
        f(&self.0)
    }
}

struct MemTxToken<'a>(&'a mut VecDeque<Vec<u8>>);
impl<'a> TxToken for MemTxToken<'a> {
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
    type RxToken<'a> = MemRxToken;
    type TxToken<'a> = MemTxToken<'a>;

    fn receive(&mut self, _timestamp: SmolInstant) -> Option<(Self::RxToken<'_>, Self::TxToken<'_>)> {
        let pkt = self.rx_queue.pop_front()?;
        Some((MemRxToken(pkt), MemTxToken(&mut self.tx_queue)))
    }

    fn transmit(&mut self, _timestamp: SmolInstant) -> Option<Self::TxToken<'_>> {
        Some(MemTxToken(&mut self.tx_queue))
    }

    fn capabilities(&self) -> DeviceCapabilities {
        let mut caps = DeviceCapabilities::default();
        caps.medium = Medium::Ip;
        caps.max_transmission_unit = self.mtu;
        caps
    }
}

fn to_smol_ip(ip: IpAddr) -> IpAddress {
    match ip {
        IpAddr::V4(v4) => IpAddress::Ipv4(v4),
        IpAddr::V6(v6) => IpAddress::Ipv6(v6),
    }
}

pub struct NetstackEngine {
    device: VirtualIpDevice,
    iface: Interface,
    sockets: SocketSet<'static>,
    epoch: Instant,
    next_id: u32,
    pending_tcp: HashMap<u32, PendingTcpOpen>,
    pending_by_tuple: HashMap<TcpTuple, u32>,
    active_tcp: HashMap<u32, ActiveTcpStream>,
    active_by_tuple: HashMap<TcpTuple, u32>,
    udp_by_key: HashMap<UdpFlowKey, UdpFlow>,
    udp_by_id: HashMap<u32, UdpFlowKey>,
    counters: Arc<TunnelCounters>,
    outbound_msgs: VecDeque<ExitMsg>,
}

impl NetstackEngine {
    pub fn new(mtu: usize, counters: Arc<TunnelCounters>) -> Self {
        let mut device = VirtualIpDevice::new(mtu);
        let epoch = Instant::now();
        let config = Config::new(HardwareAddress::Ip);
        let mut iface = Interface::new(config, &mut device, SmolInstant::from_millis(0));
        iface.set_any_ip(true);
        iface.update_ip_addrs(|addrs| {
            let _ = addrs.push(IpCidr::new(IpAddress::v4(100, 64, 240, 1), 24));
            let _ = addrs.push(IpCidr::new(
                IpAddress::Ipv6(Ipv6Addr::new(0xfd7a, 0x115c, 0xb005, 0, 0, 0, 0, 1)),
                120,
            ));
        });
        let _ = iface
            .routes_mut()
            .add_default_ipv4_route(Ipv4Addr::new(100, 64, 240, 1));
        let _ = iface
            .routes_mut()
            .add_default_ipv6_route(Ipv6Addr::new(0xfd7a, 0x115c, 0xb005, 0, 0, 0, 0, 1));

        Self {
            device,
            iface,
            sockets: SocketSet::new(Vec::new()),
            epoch,
            next_id: 1,
            pending_tcp: HashMap::new(),
            pending_by_tuple: HashMap::new(),
            active_tcp: HashMap::new(),
            active_by_tuple: HashMap::new(),
            udp_by_key: HashMap::new(),
            udp_by_id: HashMap::new(),
            counters,
            outbound_msgs: VecDeque::new(),
        }
    }

    fn alloc_id(&mut self) -> u32 {
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        id
    }

    fn smol_now(&self) -> SmolInstant {
        SmolInstant::from_millis(self.epoch.elapsed().as_millis() as i64)
    }

    /// Feed a raw IPv4/IPv6 packet read from the Linux TUN device (`exit0`).
    pub fn on_tun_packet(&mut self, pkt: Vec<u8>) {
        let Some(parsed) = parse_ip_packet(&pkt) else {
            return;
        };
        match parsed {
            ParsedIp::Tcp {
                src,
                dst,
                syn,
                ack,
                ..
            } => {
                let tuple = TcpTuple { src, dst };
                if self.active_by_tuple.contains_key(&tuple) {
                    self.device.rx_queue.push_back(pkt);
                    self.poll_smoltcp();
                    return;
                }
                if self.pending_by_tuple.contains_key(&tuple) {
                    // Duplicate SYN retransmission while waiting for desktop TcpOpenOk.
                    return;
                }
                if syn && !ack {
                    if self.pending_tcp.len() >= MAX_PENDING_SYNS {
                        if let Some(rst) = build_tcp_rst(&pkt) {
                            self.device.tx_queue.push_back(rst);
                        }
                        return;
                    }
                    let stream_id = self.alloc_id();
                    let dial_dst = maybe_rewrite_dns_dst(dst);
                    trace!(stream_id, %src, %dst, %dial_dst, "TCP SYN intercepted");
                    self.pending_by_tuple.insert(tuple, stream_id);
                    self.pending_tcp.insert(
                        stream_id,
                        PendingTcpOpen {
                            tuple,
                            syn_packet: pkt,
                            created_at: Instant::now(),
                        },
                    );
                    self.outbound_msgs.push_back(ExitMsg::TcpOpen {
                        stream_id,
                        dst: dial_dst,
                    });
                } else {
                    // Unknown non-SYN packet for closed stream -> reply with RST so Chrome doesn't hang.
                    if let Some(rst) = build_tcp_rst(&pkt) {
                        self.device.tx_queue.push_back(rst);
                    }
                }
            }
            ParsedIp::Udp { src, dst, payload } => {
                let key = UdpFlowKey { src };
                let dial_dst = maybe_rewrite_dns_dst(dst);
                let dns_rewrite_from = if dial_dst.ip() != dst.ip() {
                    Some(dst.ip())
                } else {
                    None
                };
                let now = Instant::now();
                let flow_id = if let Some(flow) = self.udp_by_key.get_mut(&key) {
                    flow.last_active = now;
                    if dns_rewrite_from.is_some() {
                        flow.dns_rewrite_from = dns_rewrite_from;
                    }
                    flow.flow_id
                } else {
                    let id = self.alloc_id();
                    self.udp_by_id.insert(id, key);
                    self.udp_by_key.insert(
                        key,
                        UdpFlow {
                            flow_id: id,
                            src,
                            dns_rewrite_from,
                            last_active: now,
                        },
                    );
                    self.sync_counters();
                    id
                };
                self.counters
                    .bytes_up
                    .fetch_add(payload.len() as u64, Ordering::Relaxed);
                self.outbound_msgs.push_back(ExitMsg::UdpDatagram {
                    flow_id,
                    addr: dial_dst,
                    data: payload.to_vec(),
                });
            }
        }
    }

    /// Handle a message received over the exit-node WebSocket from the desktop app.
    pub fn on_ws_msg(&mut self, msg: ExitMsg) {
        match msg {
            ExitMsg::TcpOpenOk { stream_id } => {
                if let Some(pending) = self.pending_tcp.remove(&stream_id) {
                    self.pending_by_tuple.remove(&pending.tuple);
                    let mut sock = tcp::Socket::new(
                        tcp::SocketBuffer::new(vec![0u8; TCP_BUF_SIZE]),
                        tcp::SocketBuffer::new(vec![0u8; TCP_BUF_SIZE]),
                    );
                    sock.set_nagle_enabled(false);
                    let listen_ep = IpListenEndpoint {
                        addr: Some(to_smol_ip(pending.tuple.dst.ip())),
                        port: pending.tuple.dst.port(),
                    };
                    if let Err(err) = sock.listen(listen_ep) {
                        debug!(stream_id, ?err, "smoltcp listen failed");
                        if let Some(rst) = build_tcp_rst(&pending.syn_packet) {
                            self.device.tx_queue.push_back(rst);
                        }
                        self.outbound_msgs.push_back(ExitMsg::TcpRst {
                            stream_id,
                            code: 0,
                        });
                        return;
                    }
                    let handle = self.sockets.add(sock);
                    self.active_by_tuple.insert(pending.tuple, stream_id);
                    self.active_tcp.insert(
                        stream_id,
                        ActiveTcpStream {
                            tuple: pending.tuple,
                            handle,
                            downlink_buf: VecDeque::new(),
                            remote_fin: false,
                            local_fin_sent: false,
                        },
                    );
                    self.sync_counters();
                    // Immediately feed the saved SYN and poll so this listening socket binds
                    // exclusively to pending.tuple before any subsequent SYN arrives.
                    self.device.rx_queue.push_back(pending.syn_packet);
                    self.poll_smoltcp();
                }
            }
            ExitMsg::TcpData { stream_id, data } => {
                if let Some(stream) = self.active_tcp.get_mut(&stream_id) {
                    self.counters
                        .bytes_down
                        .fetch_add(data.len() as u64, Ordering::Relaxed);
                    stream.downlink_buf.extend(data);
                    self.poll_smoltcp();
                }
            }
            ExitMsg::TcpFin { stream_id } => {
                if let Some(stream) = self.active_tcp.get_mut(&stream_id) {
                    stream.remote_fin = true;
                    self.poll_smoltcp();
                }
            }
            ExitMsg::TcpRst { stream_id, .. } => {
                if let Some(pending) = self.pending_tcp.remove(&stream_id) {
                    self.pending_by_tuple.remove(&pending.tuple);
                    if let Some(rst) = build_tcp_rst(&pending.syn_packet) {
                        self.device.tx_queue.push_back(rst);
                    }
                } else if let Some(stream) = self.active_tcp.remove(&stream_id) {
                    self.active_by_tuple.remove(&stream.tuple);
                    let sock = self.sockets.get_mut::<tcp::Socket>(stream.handle);
                    sock.abort();
                    self.poll_smoltcp();
                    self.sockets.remove(stream.handle);
                    self.sync_counters();
                }
            }
            ExitMsg::UdpDatagram {
                flow_id,
                addr,
                data,
            } => {
                if let Some(key) = self.udp_by_id.get(&flow_id).copied() {
                    if let Some(flow) = self.udp_by_key.get_mut(&key) {
                        flow.last_active = Instant::now();
                        let src_addr = match (flow.dns_rewrite_from, flow.src) {
                            (Some(orig_dns_ip), _) if addr.port() == 53 => {
                                SocketAddr::new(orig_dns_ip, 53)
                            }
                            _ => addr,
                        };
                        self.counters
                            .bytes_down
                            .fetch_add(data.len() as u64, Ordering::Relaxed);
                        if let Some(pkt) = build_udp_packet(src_addr, flow.src, &data) {
                            self.device.tx_queue.push_back(pkt);
                        }
                    }
                }
            }
            ExitMsg::UdpClose { flow_id } => {
                if let Some(key) = self.udp_by_id.remove(&flow_id) {
                    self.udp_by_key.remove(&key);
                    self.sync_counters();
                }
            }
            _ => {}
        }
    }

    pub fn poll_timers(&mut self) {
        self.poll_smoltcp();

        let now = Instant::now();
        let expired_pending: Vec<u32> = self
            .pending_tcp
            .iter()
            .filter(|(_, p)| now.duration_since(p.created_at) > PENDING_SYN_TIMEOUT)
            .map(|(id, _)| *id)
            .collect();
        for id in expired_pending {
            if let Some(p) = self.pending_tcp.remove(&id) {
                self.pending_by_tuple.remove(&p.tuple);
                if let Some(rst) = build_tcp_rst(&p.syn_packet) {
                    self.device.tx_queue.push_back(rst);
                }
            }
        }

        let expired_udp: Vec<u32> = self
            .udp_by_key
            .values()
            .filter(|f| now.duration_since(f.last_active) > UDP_FLOW_IDLE_TIMEOUT)
            .map(|f| f.flow_id)
            .collect();
        for flow_id in expired_udp {
            if let Some(key) = self.udp_by_id.remove(&flow_id) {
                self.udp_by_key.remove(&key);
                self.outbound_msgs.push_back(ExitMsg::UdpClose { flow_id });
            }
        }
        self.sync_counters();
    }

    pub fn poll_delay(&mut self) -> Duration {
        let now = self.smol_now();
        self.iface
            .poll_delay(now, &self.sockets)
            .map(|d| Duration::from_millis(d.total_millis().max(1).min(50)))
            .unwrap_or(Duration::from_millis(50))
    }

    pub fn drain_tun_tx(&mut self) -> Vec<Vec<u8>> {
        self.device.tx_queue.drain(..).collect()
    }

    pub fn drain_ws_outbound(&mut self) -> Vec<ExitMsg> {
        self.outbound_msgs.drain(..).collect()
    }

    fn poll_smoltcp(&mut self) {
        let now = self.smol_now();
        let _ = self.iface.poll(now, &mut self.device, &mut self.sockets);

        let mut to_remove = Vec::new();
        let mut scratch = [0u8; 32 * 1024];

        for (&stream_id, stream) in &mut self.active_tcp {
            let sock = self.sockets.get_mut::<tcp::Socket>(stream.handle);

            // 1. Drain uplink (Chrome -> Desktop)
            while sock.can_recv() {
                match sock.recv_slice(&mut scratch) {
                    Ok(0) => break,
                    Ok(n) => {
                        self.counters
                            .bytes_up
                            .fetch_add(n as u64, Ordering::Relaxed);
                        self.outbound_msgs.push_back(ExitMsg::TcpData {
                            stream_id,
                            data: scratch[..n].to_vec(),
                        });
                    }
                    Err(_) => break,
                }
            }

            // 2. Push buffered downlink (Desktop -> Chrome)
            while sock.can_send() && !stream.downlink_buf.is_empty() {
                let (front, _) = stream.downlink_buf.as_slices();
                if front.is_empty() {
                    break;
                }
                match sock.send_slice(front) {
                    Ok(0) => break,
                    Ok(n) => {
                        stream.downlink_buf.drain(..n);
                    }
                    Err(_) => break,
                }
            }

            // 3. Propagate FIN in both directions
            if stream.remote_fin && stream.downlink_buf.is_empty() && sock.may_send() {
                sock.close();
            }

            let state = sock.state();
            if !stream.local_fin_sent
                && matches!(
                    state,
                    tcp::State::CloseWait
                        | tcp::State::LastAck
                        | tcp::State::Closing
                        | tcp::State::TimeWait
                        | tcp::State::Closed
                )
            {
                stream.local_fin_sent = true;
                self.outbound_msgs.push_back(ExitMsg::TcpFin { stream_id });
            }

            if state == tcp::State::Closed || state == tcp::State::TimeWait {
                to_remove.push(stream_id);
            }
        }

        // Poll once more to emit any outgoing ACK/FIN/data segments produced above.
        let now2 = self.smol_now();
        let _ = self.iface.poll(now2, &mut self.device, &mut self.sockets);

        if !to_remove.is_empty() {
            for id in to_remove {
                if let Some(stream) = self.active_tcp.remove(&id) {
                    self.active_by_tuple.remove(&stream.tuple);
                    self.sockets.remove(stream.handle);
                }
            }
            self.sync_counters();
        }
    }

    fn sync_counters(&self) {
        self.counters
            .active_tcp
            .store(self.active_tcp.len(), Ordering::Relaxed);
        self.counters
            .active_udp
            .store(self.udp_by_key.len(), Ordering::Relaxed);
    }
}

/// Drive `NetstackEngine` asynchronously between raw TUN packet channels and
/// WebSocket `ExitMsg` channels until either side closes or `cancel` fires.
pub async fn run_netstack_loop(
    mut tun_rx: mpsc::Receiver<Vec<u8>>,
    tun_tx: mpsc::Sender<Vec<u8>>,
    mut ws_rx: mpsc::Receiver<ExitMsg>,
    ws_tx: mpsc::Sender<ExitMsg>,
    counters: Arc<TunnelCounters>,
    mut cancel: tokio::sync::watch::Receiver<bool>,
) {
    let mut engine = NetstackEngine::new(1500, counters);

    loop {
        let delay = engine.poll_delay();
        let sleep = tokio::time::sleep(delay);
        tokio::pin!(sleep);

        tokio::select! {
            biased;
            _ = cancel.changed() => {
                if *cancel.borrow() {
                    break;
                }
            }
            maybe_ws = ws_rx.recv() => {
                let Some(msg) = maybe_ws else { break; };
                engine.on_ws_msg(msg);
            }
            maybe_pkt = tun_rx.recv() => {
                let Some(pkt) = maybe_pkt else { break; };
                engine.on_tun_packet(pkt);
            }
            _ = &mut sleep => {
                engine.poll_timers();
            }
        }

        for pkt in engine.drain_tun_tx() {
            if tun_tx.try_send(pkt).is_err() {
                // Drop backpressured packet cleanly (TCP/UDP handles retransmission).
            }
        }
        for msg in engine.drain_ws_outbound() {
            if ws_tx.send(msg).await.is_err() {
                return;
            }
        }
    }
}

fn maybe_rewrite_dns_dst(dst: SocketAddr) -> SocketAddr {
    if dst.port() == 53 && is_private_or_loopback_ip(dst.ip()) {
        match dst.ip() {
            IpAddr::V4(_) => SocketAddr::new(IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1)), 53),
            IpAddr::V6(_) => SocketAddr::new(
                IpAddr::V6(Ipv6Addr::new(0x2606, 0x4700, 0x4700, 0, 0, 0, 0, 0x1111)),
                53,
            ),
        }
    } else {
        dst
    }
}

enum ParsedIp<'a> {
    Tcp {
        src: SocketAddr,
        dst: SocketAddr,
        syn: bool,
        ack: bool,
        _payload_len: usize,
    },
    Udp {
        src: SocketAddr,
        dst: SocketAddr,
        payload: &'a [u8],
    },
}

fn parse_ip_packet(pkt: &[u8]) -> Option<ParsedIp<'_>> {
    if pkt.is_empty() {
        return None;
    }
    let version = pkt[0] >> 4;
    match version {
        4 => {
            if pkt.len() < 20 {
                return None;
            }
            let ihl = ((pkt[0] & 0x0f) as usize) * 4;
            if ihl < 20 || pkt.len() < ihl {
                return None;
            }
            let total_len = (u16::from_be_bytes([pkt[2], pkt[3]]) as usize).min(pkt.len());
            if total_len < ihl {
                return None;
            }
            let proto = pkt[9];
            let src_ip = IpAddr::V4(Ipv4Addr::new(pkt[12], pkt[13], pkt[14], pkt[15]));
            let dst_ip = IpAddr::V4(Ipv4Addr::new(pkt[16], pkt[17], pkt[18], pkt[19]));
            parse_l4(proto, src_ip, dst_ip, &pkt[ihl..total_len])
        }
        6 => {
            if pkt.len() < 40 {
                return None;
            }
            let payload_len = u16::from_be_bytes([pkt[4], pkt[5]]) as usize;
            let proto = pkt[6];
            let end = (40 + payload_len).min(pkt.len());
            let mut src_octets = [0u8; 16];
            let mut dst_octets = [0u8; 16];
            src_octets.copy_from_slice(&pkt[8..24]);
            dst_octets.copy_from_slice(&pkt[24..40]);
            let src_ip = IpAddr::V6(Ipv6Addr::from(src_octets));
            let dst_ip = IpAddr::V6(Ipv6Addr::from(dst_octets));
            parse_l4(proto, src_ip, dst_ip, &pkt[40..end])
        }
        _ => None,
    }
}

fn parse_l4<'a>(proto: u8, src_ip: IpAddr, dst_ip: IpAddr, l4: &'a [u8]) -> Option<ParsedIp<'a>> {
    match proto {
        6 => {
            if l4.len() < 20 {
                return None;
            }
            let src_port = u16::from_be_bytes([l4[0], l4[1]]);
            let dst_port = u16::from_be_bytes([l4[2], l4[3]]);
            let data_offset = ((l4[12] >> 4) as usize) * 4;
            if data_offset < 20 || l4.len() < data_offset {
                return None;
            }
            let flags = l4[13];
            let syn = (flags & 0x02) != 0;
            let ack = (flags & 0x10) != 0;
            Some(ParsedIp::Tcp {
                src: SocketAddr::new(src_ip, src_port),
                dst: SocketAddr::new(dst_ip, dst_port),
                syn,
                ack,
                _payload_len: l4.len() - data_offset,
            })
        }
        17 => {
            if l4.len() < 8 {
                return None;
            }
            let src_port = u16::from_be_bytes([l4[0], l4[1]]);
            let dst_port = u16::from_be_bytes([l4[2], l4[3]]);
            let udp_len = (u16::from_be_bytes([l4[4], l4[5]]) as usize).min(l4.len());
            if udp_len < 8 {
                return None;
            }
            Some(ParsedIp::Udp {
                src: SocketAddr::new(src_ip, src_port),
                dst: SocketAddr::new(dst_ip, dst_port),
                payload: &l4[8..udp_len],
            })
        }
        _ => None,
    }
}

fn internet_checksum(mut sum: u32, data: &[u8]) -> u16 {
    let mut chunks = data.chunks_exact(2);
    for c in &mut chunks {
        sum += u16::from_be_bytes([c[0], c[1]]) as u32;
    }
    if let Some(&rem) = chunks.remainder().first() {
        sum += (rem as u32) << 8;
    }
    while (sum >> 16) != 0 {
        sum = (sum & 0xffff) + (sum >> 16);
    }
    !(sum as u16)
}

fn pseudo_header_sum(src: IpAddr, dst: IpAddr, proto: u8, l4_len: u32) -> Option<u32> {
    let mut sum = 0u32;
    match (src, dst) {
        (IpAddr::V4(s), IpAddr::V4(d)) => {
            for b in [s.octets(), d.octets()] {
                sum += u16::from_be_bytes([b[0], b[1]]) as u32;
                sum += u16::from_be_bytes([b[2], b[3]]) as u32;
            }
            sum += proto as u32;
            sum += l4_len;
            Some(sum)
        }
        (IpAddr::V6(s), IpAddr::V6(d)) => {
            for seg in s.segments().into_iter().chain(d.segments()) {
                sum += seg as u32;
            }
            sum += (l4_len >> 16) + (l4_len & 0xffff);
            sum += proto as u32;
            Some(sum)
        }
        _ => None,
    }
}

/// Build an IPv4/IPv6 + UDP reply packet from `src` to `dst` carrying `payload`.
pub fn build_udp_packet(src: SocketAddr, dst: SocketAddr, payload: &[u8]) -> Option<Vec<u8>> {
    let udp_len = 8 + payload.len();
    if udp_len > u16::MAX as usize {
        return None;
    }
    let pseudo = pseudo_header_sum(src.ip(), dst.ip(), 17, udp_len as u32)?;
    let mut udp = Vec::with_capacity(udp_len);
    udp.extend_from_slice(&src.port().to_be_bytes());
    udp.extend_from_slice(&dst.port().to_be_bytes());
    udp.extend_from_slice(&(udp_len as u16).to_be_bytes());
    udp.extend_from_slice(&[0, 0]); // checksum placeholder
    udp.extend_from_slice(payload);
    let mut csum = internet_checksum(pseudo, &udp);
    if csum == 0 {
        csum = 0xffff;
    }
    udp[6..8].copy_from_slice(&csum.to_be_bytes());

    match (src.ip(), dst.ip()) {
        (IpAddr::V4(s), IpAddr::V4(d)) => {
            let total_len = 20 + udp_len;
            if total_len > u16::MAX as usize {
                return None;
            }
            let mut pkt = vec![0u8; total_len];
            pkt[0] = 0x45;
            pkt[2..4].copy_from_slice(&(total_len as u16).to_be_bytes());
            pkt[6] = 0x40; // DF
            pkt[8] = 64; // TTL
            pkt[9] = 17; // UDP
            pkt[12..16].copy_from_slice(&s.octets());
            pkt[16..20].copy_from_slice(&d.octets());
            let ip_csum = internet_checksum(0, &pkt[..20]);
            pkt[10..12].copy_from_slice(&ip_csum.to_be_bytes());
            pkt[20..].copy_from_slice(&udp);
            Some(pkt)
        }
        (IpAddr::V6(s), IpAddr::V6(d)) => {
            let mut pkt = vec![0u8; 40 + udp_len];
            pkt[0] = 0x60;
            pkt[4..6].copy_from_slice(&(udp_len as u16).to_be_bytes());
            pkt[6] = 17; // UDP
            pkt[7] = 64; // hop limit
            pkt[8..24].copy_from_slice(&s.octets());
            pkt[24..40].copy_from_slice(&d.octets());
            pkt[40..].copy_from_slice(&udp);
            Some(pkt)
        }
        _ => None,
    }
}

/// Synthesize a valid TCP RST-ACK reply for an incoming TCP packet (e.g. a refused SYN).
fn build_tcp_rst(orig_pkt: &[u8]) -> Option<Vec<u8>> {
    let version = orig_pkt.first()? >> 4;
    let (src_ip, dst_ip, l4) = match version {
        4 => {
            if orig_pkt.len() < 20 {
                return None;
            }
            let ihl = ((orig_pkt[0] & 0x0f) as usize) * 4;
            if ihl < 20 || orig_pkt.len() < ihl + 20 || orig_pkt[9] != 6 {
                return None;
            }
            let s = IpAddr::V4(Ipv4Addr::new(
                orig_pkt[12],
                orig_pkt[13],
                orig_pkt[14],
                orig_pkt[15],
            ));
            let d = IpAddr::V4(Ipv4Addr::new(
                orig_pkt[16],
                orig_pkt[17],
                orig_pkt[18],
                orig_pkt[19],
            ));
            (s, d, &orig_pkt[ihl..])
        }
        6 => {
            if orig_pkt.len() < 60 || orig_pkt[6] != 6 {
                return None;
            }
            let mut s = [0u8; 16];
            let mut d = [0u8; 16];
            s.copy_from_slice(&orig_pkt[8..24]);
            d.copy_from_slice(&orig_pkt[24..40]);
            (IpAddr::V6(s.into()), IpAddr::V6(d.into()), &orig_pkt[40..])
        }
        _ => return None,
    };

    let orig_src_port = u16::from_be_bytes([l4[0], l4[1]]);
    let orig_dst_port = u16::from_be_bytes([l4[2], l4[3]]);
    let orig_seq = u32::from_be_bytes([l4[4], l4[5], l4[6], l4[7]]);
    let orig_ack = u32::from_be_bytes([l4[8], l4[9], l4[10], l4[11]]);
    let orig_flags = l4[13];
    // Never RST an RST
    if (orig_flags & 0x04) != 0 {
        return None;
    }

    let (seq, ack, flags) = if (orig_flags & 0x10) != 0 {
        (orig_ack, 0u32, 0x04u8) // RST
    } else {
        let seg_len = if (orig_flags & 0x02) != 0 { 1 } else { 0 };
        (0u32, orig_seq.wrapping_add(seg_len), 0x14u8) // RST | ACK
    };

    // Reply goes from orig_dst -> orig_src
    let mut tcp = [0u8; 20];
    tcp[0..2].copy_from_slice(&orig_dst_port.to_be_bytes());
    tcp[2..4].copy_from_slice(&orig_src_port.to_be_bytes());
    tcp[4..8].copy_from_slice(&seq.to_be_bytes());
    tcp[8..12].copy_from_slice(&ack.to_be_bytes());
    tcp[12] = 0x50; // data offset 5 (20 bytes)
    tcp[13] = flags;
    let pseudo = pseudo_header_sum(dst_ip, src_ip, 6, 20)?;
    let csum = internet_checksum(pseudo, &tcp);
    tcp[16..18].copy_from_slice(&csum.to_be_bytes());

    match (dst_ip, src_ip) {
        (IpAddr::V4(s), IpAddr::V4(d)) => {
            let mut pkt = vec![0u8; 40];
            pkt[0] = 0x45;
            pkt[2..4].copy_from_slice(&40u16.to_be_bytes());
            pkt[6] = 0x40;
            pkt[8] = 64;
            pkt[9] = 6;
            pkt[12..16].copy_from_slice(&s.octets());
            pkt[16..20].copy_from_slice(&d.octets());
            let ip_csum = internet_checksum(0, &pkt[..20]);
            pkt[10..12].copy_from_slice(&ip_csum.to_be_bytes());
            pkt[20..].copy_from_slice(&tcp);
            Some(pkt)
        }
        (IpAddr::V6(s), IpAddr::V6(d)) => {
            let mut pkt = vec![0u8; 60];
            pkt[0] = 0x60;
            pkt[4..6].copy_from_slice(&20u16.to_be_bytes());
            pkt[6] = 6;
            pkt[7] = 64;
            pkt[8..24].copy_from_slice(&s.octets());
            pkt[24..40].copy_from_slice(&d.octets());
            pkt[40..].copy_from_slice(&tcp);
            Some(pkt)
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn udp_dns_rewrite_and_reply_packet() {
        let counters = Arc::new(TunnelCounters::default());
        let mut engine = NetstackEngine::new(1500, counters);

        let chrome_src: SocketAddr = "100.64.240.1:51234".parse().unwrap();
        let container_dns: SocketAddr = "127.0.0.11:53".parse().unwrap();
        let query = b"\x12\x34dns-query";
        let pkt = build_udp_packet(chrome_src, container_dns, query).unwrap();
        engine.on_tun_packet(pkt);

        let msgs = engine.drain_ws_outbound();
        assert_eq!(msgs.len(), 1);
        let flow_id = match &msgs[0] {
            ExitMsg::UdpDatagram {
                flow_id,
                addr,
                data,
            } => {
                assert_eq!(*addr, "1.1.1.1:53".parse().unwrap());
                assert_eq!(data, query);
                *flow_id
            }
            other => panic!("unexpected msg: {other:?}"),
        };

        // Desktop sends reply from 1.1.1.1:53 -> engine rewrites source back to 127.0.0.11:53!
        let reply_data = b"\x12\x34dns-answer".to_vec();
        engine.on_ws_msg(ExitMsg::UdpDatagram {
            flow_id,
            addr: "1.1.1.1:53".parse().unwrap(),
            data: reply_data.clone(),
        });
        let tx = engine.drain_tun_tx();
        assert_eq!(tx.len(), 1);
        match parse_ip_packet(&tx[0]).unwrap() {
            ParsedIp::Udp { src, dst, payload } => {
                assert_eq!(src, container_dns);
                assert_eq!(dst, chrome_src);
                assert_eq!(payload, reply_data.as_slice());
            }
            _ => panic!("expected UDP packet"),
        }
    }

    #[test]
    fn tcp_syn_handshake_and_refusal_rst() {
        let counters = Arc::new(TunnelCounters::default());
        let mut engine = NetstackEngine::new(1500, counters);

        // Build a synthetic IPv4 TCP SYN from Chrome -> 93.184.216.34:443
        let src = Ipv4Addr::new(100, 64, 240, 1);
        let dst = Ipv4Addr::new(93, 184, 216, 34);
        let mut tcp = [0u8; 20];
        tcp[0..2].copy_from_slice(&50000u16.to_be_bytes());
        tcp[2..4].copy_from_slice(&443u16.to_be_bytes());
        tcp[4..8].copy_from_slice(&1000u32.to_be_bytes());
        tcp[12] = 0x50;
        tcp[13] = 0x02; // SYN
        tcp[14..16].copy_from_slice(&65535u16.to_be_bytes());
        let pseudo = pseudo_header_sum(IpAddr::V4(src), IpAddr::V4(dst), 6, 20).unwrap();
        let csum = internet_checksum(pseudo, &tcp);
        tcp[16..18].copy_from_slice(&csum.to_be_bytes());

        let mut syn_pkt = vec![0u8; 40];
        syn_pkt[0] = 0x45;
        syn_pkt[2..4].copy_from_slice(&40u16.to_be_bytes());
        syn_pkt[8] = 64;
        syn_pkt[9] = 6;
        syn_pkt[12..16].copy_from_slice(&src.octets());
        syn_pkt[16..20].copy_from_slice(&dst.octets());
        let ip_csum = internet_checksum(0, &syn_pkt[..20]);
        syn_pkt[10..12].copy_from_slice(&ip_csum.to_be_bytes());
        syn_pkt[20..].copy_from_slice(&tcp);

        engine.on_tun_packet(syn_pkt.clone());
        let msgs = engine.drain_ws_outbound();
        assert_eq!(msgs.len(), 1);
        let stream_id = match &msgs[0] {
            ExitMsg::TcpOpen { stream_id, dst } => {
                assert_eq!(*dst, "93.184.216.34:443".parse().unwrap());
                *stream_id
            }
            other => panic!("unexpected {other:?}"),
        };
        // No SYN-ACK emitted yet before TcpOpenOk
        assert!(engine.drain_tun_tx().is_empty());

        // Case A: Desktop accepts -> smoltcp emits SYN-ACK!
        engine.on_ws_msg(ExitMsg::TcpOpenOk { stream_id });
        let tx = engine.drain_tun_tx();
        assert_eq!(tx.len(), 1);
        match parse_ip_packet(&tx[0]).unwrap() {
            ParsedIp::Tcp {
                src: s,
                dst: d,
                syn,
                ack,
                ..
            } => {
                assert_eq!(s, "93.184.216.34:443".parse().unwrap());
                assert_eq!(d, "100.64.240.1:50000".parse().unwrap());
                assert!(syn && ack, "expected SYN-ACK");
            }
            _ => panic!("expected TCP SYN-ACK"),
        }

        // Case B: Second SYN on another port gets refused -> engine synthesizes RST-ACK!
        let mut syn2 = syn_pkt;
        syn2[20..22].copy_from_slice(&50001u16.to_be_bytes());
        syn2[36..38].copy_from_slice(&[0, 0]);
        let csum2 = internet_checksum(pseudo, &syn2[20..]);
        syn2[36..38].copy_from_slice(&csum2.to_be_bytes());
        engine.on_tun_packet(syn2);
        let msgs2 = engine.drain_ws_outbound();
        let stream_id2 = match &msgs2[0] {
            ExitMsg::TcpOpen { stream_id, .. } => *stream_id,
            other => panic!("unexpected {other:?}"),
        };
        engine.on_ws_msg(ExitMsg::TcpRst {
            stream_id: stream_id2,
            code: 2,
        });
        let tx2 = engine.drain_tun_tx();
        assert_eq!(tx2.len(), 1);
        assert_eq!(tx2[0][20 + 13] & 0x04, 0x04, "expected RST flag");
    }
}
