use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use thiserror::Error;

pub const EXIT_TUNNEL_VERSION: u8 = 1;

pub const EXIT_MSG_HELLO: u8 = 0x01;
pub const EXIT_MSG_HELLO_ACK: u8 = 0x02;
pub const EXIT_MSG_PING: u8 = 0x03;
pub const EXIT_MSG_PONG: u8 = 0x04;

pub const EXIT_MSG_TCP_OPEN: u8 = 0x10;
pub const EXIT_MSG_TCP_OPEN_OK: u8 = 0x11;
pub const EXIT_MSG_TCP_DATA: u8 = 0x12;
pub const EXIT_MSG_TCP_FIN: u8 = 0x13;
pub const EXIT_MSG_TCP_RST: u8 = 0x14;

pub const EXIT_MSG_UDP_DATAGRAM: u8 = 0x20;
pub const EXIT_MSG_UDP_CLOSE: u8 = 0x21;

pub const RST_GENERIC: u8 = 0;
pub const RST_CONN_REFUSED: u8 = 1;
pub const RST_BLOCKED_LAN: u8 = 2;
pub const RST_TIMEOUT: u8 = 3;
pub const RST_UNREACHABLE: u8 = 4;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExitMsg {
    Hello {
        client_name: String,
        allow_lan: bool,
    },
    HelloAck {
        tun_ready: bool,
        daemon_version: String,
    },
    Ping {
        timestamp_ms: u64,
    },
    Pong {
        timestamp_ms: u64,
    },
    TcpOpen {
        stream_id: u32,
        dst: SocketAddr,
    },
    TcpOpenOk {
        stream_id: u32,
    },
    TcpData {
        stream_id: u32,
        data: Vec<u8>,
    },
    TcpFin {
        stream_id: u32,
    },
    TcpRst {
        stream_id: u32,
        code: u8,
    },
    UdpDatagram {
        flow_id: u32,
        addr: SocketAddr,
        data: Vec<u8>,
    },
    UdpClose {
        flow_id: u32,
    },
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ExitTunnelError {
    #[error("frame truncated")]
    Truncated,
    #[error("unsupported exit tunnel protocol version {0}")]
    UnsupportedVersion(u8),
    #[error("unknown exit tunnel message type 0x{0:02x}")]
    UnknownMsgType(u8),
    #[error("invalid address family {0}")]
    InvalidAddrFamily(u8),
    #[error("invalid UTF-8 string")]
    InvalidUtf8,
}

fn push_addr(out: &mut Vec<u8>, addr: SocketAddr) {
    match addr {
        SocketAddr::V4(v4) => {
            out.push(4);
            out.extend_from_slice(&v4.ip().octets());
            out.extend_from_slice(&v4.port().to_le_bytes());
        }
        SocketAddr::V6(v6) => {
            out.push(6);
            out.extend_from_slice(&v6.ip().octets());
            out.extend_from_slice(&v6.port().to_le_bytes());
        }
    }
}

fn read_addr(buf: &[u8]) -> Result<(SocketAddr, &[u8]), ExitTunnelError> {
    if buf.is_empty() {
        return Err(ExitTunnelError::Truncated);
    }
    match buf[0] {
        4 => {
            if buf.len() < 7 {
                return Err(ExitTunnelError::Truncated);
            }
            let ip = Ipv4Addr::new(buf[1], buf[2], buf[3], buf[4]);
            let port = u16::from_le_bytes([buf[5], buf[6]]);
            Ok((SocketAddr::new(IpAddr::V4(ip), port), &buf[7..]))
        }
        6 => {
            if buf.len() < 19 {
                return Err(ExitTunnelError::Truncated);
            }
            let mut octets = [0u8; 16];
            octets.copy_from_slice(&buf[1..17]);
            let ip = Ipv6Addr::from(octets);
            let port = u16::from_le_bytes([buf[17], buf[18]]);
            Ok((SocketAddr::new(IpAddr::V6(ip), port), &buf[19..]))
        }
        other => Err(ExitTunnelError::InvalidAddrFamily(other)),
    }
}

fn push_str(out: &mut Vec<u8>, s: &str) {
    let bytes = s.as_bytes();
    let len = bytes.len().min(u16::MAX as usize);
    out.extend_from_slice(&(len as u16).to_le_bytes());
    out.extend_from_slice(&bytes[..len]);
}

fn read_str(buf: &[u8]) -> Result<(String, &[u8]), ExitTunnelError> {
    if buf.len() < 2 {
        return Err(ExitTunnelError::Truncated);
    }
    let len = u16::from_le_bytes([buf[0], buf[1]]) as usize;
    if buf.len() < 2 + len {
        return Err(ExitTunnelError::Truncated);
    }
    let s = std::str::from_utf8(&buf[2..2 + len])
        .map_err(|_| ExitTunnelError::InvalidUtf8)?
        .to_owned();
    Ok((s, &buf[2 + len..]))
}

pub fn encode_exit_msg(msg: &ExitMsg) -> Vec<u8> {
    let mut out = Vec::with_capacity(64);
    out.push(EXIT_TUNNEL_VERSION);
    match msg {
        ExitMsg::Hello {
            client_name,
            allow_lan,
        } => {
            out.push(EXIT_MSG_HELLO);
            out.extend_from_slice(&0u32.to_le_bytes());
            out.push(u8::from(*allow_lan));
            push_str(&mut out, client_name);
        }
        ExitMsg::HelloAck {
            tun_ready,
            daemon_version,
        } => {
            out.push(EXIT_MSG_HELLO_ACK);
            out.extend_from_slice(&0u32.to_le_bytes());
            out.push(u8::from(*tun_ready));
            push_str(&mut out, daemon_version);
        }
        ExitMsg::Ping { timestamp_ms } => {
            out.push(EXIT_MSG_PING);
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&timestamp_ms.to_le_bytes());
        }
        ExitMsg::Pong { timestamp_ms } => {
            out.push(EXIT_MSG_PONG);
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&timestamp_ms.to_le_bytes());
        }
        ExitMsg::TcpOpen { stream_id, dst } => {
            out.push(EXIT_MSG_TCP_OPEN);
            out.extend_from_slice(&stream_id.to_le_bytes());
            push_addr(&mut out, *dst);
        }
        ExitMsg::TcpOpenOk { stream_id } => {
            out.push(EXIT_MSG_TCP_OPEN_OK);
            out.extend_from_slice(&stream_id.to_le_bytes());
        }
        ExitMsg::TcpData { stream_id, data } => {
            out.reserve(data.len());
            out.push(EXIT_MSG_TCP_DATA);
            out.extend_from_slice(&stream_id.to_le_bytes());
            out.extend_from_slice(data);
        }
        ExitMsg::TcpFin { stream_id } => {
            out.push(EXIT_MSG_TCP_FIN);
            out.extend_from_slice(&stream_id.to_le_bytes());
        }
        ExitMsg::TcpRst { stream_id, code } => {
            out.push(EXIT_MSG_TCP_RST);
            out.extend_from_slice(&stream_id.to_le_bytes());
            out.push(*code);
        }
        ExitMsg::UdpDatagram {
            flow_id,
            addr,
            data,
        } => {
            out.reserve(24 + data.len());
            out.push(EXIT_MSG_UDP_DATAGRAM);
            out.extend_from_slice(&flow_id.to_le_bytes());
            push_addr(&mut out, *addr);
            out.extend_from_slice(data);
        }
        ExitMsg::UdpClose { flow_id } => {
            out.push(EXIT_MSG_UDP_CLOSE);
            out.extend_from_slice(&flow_id.to_le_bytes());
        }
    }
    out
}

pub fn decode_exit_msg(buf: &[u8]) -> Result<ExitMsg, ExitTunnelError> {
    if buf.len() < 6 {
        return Err(ExitTunnelError::Truncated);
    }
    let version = buf[0];
    if version != EXIT_TUNNEL_VERSION {
        return Err(ExitTunnelError::UnsupportedVersion(version));
    }
    let msg_type = buf[1];
    let stream_id = u32::from_le_bytes([buf[2], buf[3], buf[4], buf[5]]);
    let body = &buf[6..];
    match msg_type {
        EXIT_MSG_HELLO => {
            if body.is_empty() {
                return Err(ExitTunnelError::Truncated);
            }
            let allow_lan = body[0] != 0;
            let (client_name, _) = read_str(&body[1..])?;
            Ok(ExitMsg::Hello {
                client_name,
                allow_lan,
            })
        }
        EXIT_MSG_HELLO_ACK => {
            if body.is_empty() {
                return Err(ExitTunnelError::Truncated);
            }
            let tun_ready = body[0] != 0;
            let (daemon_version, _) = read_str(&body[1..])?;
            Ok(ExitMsg::HelloAck {
                tun_ready,
                daemon_version,
            })
        }
        EXIT_MSG_PING => {
            if body.len() < 8 {
                return Err(ExitTunnelError::Truncated);
            }
            let timestamp_ms = u64::from_le_bytes(body[..8].try_into().unwrap());
            Ok(ExitMsg::Ping { timestamp_ms })
        }
        EXIT_MSG_PONG => {
            if body.len() < 8 {
                return Err(ExitTunnelError::Truncated);
            }
            let timestamp_ms = u64::from_le_bytes(body[..8].try_into().unwrap());
            Ok(ExitMsg::Pong { timestamp_ms })
        }
        EXIT_MSG_TCP_OPEN => {
            let (dst, _) = read_addr(body)?;
            Ok(ExitMsg::TcpOpen { stream_id, dst })
        }
        EXIT_MSG_TCP_OPEN_OK => Ok(ExitMsg::TcpOpenOk { stream_id }),
        EXIT_MSG_TCP_DATA => Ok(ExitMsg::TcpData {
            stream_id,
            data: body.to_vec(),
        }),
        EXIT_MSG_TCP_FIN => Ok(ExitMsg::TcpFin { stream_id }),
        EXIT_MSG_TCP_RST => {
            let code = body.first().copied().unwrap_or(RST_GENERIC);
            Ok(ExitMsg::TcpRst { stream_id, code })
        }
        EXIT_MSG_UDP_DATAGRAM => {
            let (addr, rest) = read_addr(body)?;
            Ok(ExitMsg::UdpDatagram {
                flow_id: stream_id,
                addr,
                data: rest.to_vec(),
            })
        }
        EXIT_MSG_UDP_CLOSE => Ok(ExitMsg::UdpClose { flow_id: stream_id }),
        other => Err(ExitTunnelError::UnknownMsgType(other)),
    }
}

/// Returns true if `ip` is a loopback, private/RFC1918, link-local, CGNAT,
/// unspecified, multicast, or broadcast address that should be blocked by
/// default unless the user explicitly enables local-network access.
pub fn is_private_or_loopback_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_private_or_loopback_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_private_or_loopback_v4(mapped);
            }
            let segs = v6.segments();
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                // Unique local fc00::/7
                || (segs[0] & 0xfe00) == 0xfc00
                // Link-local fe80::/10
                || (segs[0] & 0xffc0) == 0xfe80
        }
    }
}

fn is_private_or_loopback_v4(v4: Ipv4Addr) -> bool {
    let [a, b, _, _] = v4.octets();
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_unspecified()
        || v4.is_broadcast()
        || v4.is_multicast()
        // 0.0.0.0/8 ("this host on this network")
        || a == 0
        // 100.64.0.0/10 (CGNAT / Tailscale / container shared address space)
        || (a == 100 && (64..=127).contains(&b))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_all_exit_messages() {
        let cases = vec![
            ExitMsg::Hello {
                client_name: "MacBook-Pro.local".into(),
                allow_lan: false,
            },
            ExitMsg::HelloAck {
                tun_ready: true,
                daemon_version: "0.1.2".into(),
            },
            ExitMsg::Ping {
                timestamp_ms: 1_700_000_000_123,
            },
            ExitMsg::Pong {
                timestamp_ms: 1_700_000_000_123,
            },
            ExitMsg::TcpOpen {
                stream_id: 42,
                dst: "1.1.1.1:443".parse().unwrap(),
            },
            ExitMsg::TcpOpen {
                stream_id: 43,
                dst: "[2606:4700:4700::1111]:443".parse().unwrap(),
            },
            ExitMsg::TcpOpenOk { stream_id: 42 },
            ExitMsg::TcpData {
                stream_id: 42,
                data: b"GET / HTTP/1.1\r\n\r\n".to_vec(),
            },
            ExitMsg::TcpFin { stream_id: 42 },
            ExitMsg::TcpRst {
                stream_id: 42,
                code: RST_BLOCKED_LAN,
            },
            ExitMsg::UdpDatagram {
                flow_id: 7,
                addr: "8.8.8.8:53".parse().unwrap(),
                data: vec![0xaa, 0xbb, 0xcc],
            },
            ExitMsg::UdpDatagram {
                flow_id: 8,
                addr: "[2001:4860:4860::8888]:443".parse().unwrap(),
                data: vec![1, 2, 3, 4],
            },
            ExitMsg::UdpClose { flow_id: 7 },
        ];
        for msg in cases {
            let encoded = encode_exit_msg(&msg);
            let decoded = decode_exit_msg(&encoded).expect("decode failed");
            assert_eq!(decoded, msg);
        }
    }

    #[test]
    fn private_and_loopback_ip_classification() {
        for blocked in [
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.5",
            "192.168.1.10",
            "169.254.169.254",
            "100.64.240.1",
            "0.0.0.0",
            "::1",
            "::",
            "fe80::1",
            "fc00::1",
            "fd7a:115c:b005::1",
            "::ffff:127.0.0.1",
            "::ffff:192.168.1.1",
        ] {
            let ip: IpAddr = blocked.parse().unwrap();
            assert!(is_private_or_loopback_ip(ip), "expected {blocked} blocked");
        }
        for public in [
            "1.1.1.1",
            "8.8.8.8",
            "142.250.190.46",
            "2606:4700:4700::1111",
            "2001:4860:4860::8888",
        ] {
            let ip: IpAddr = public.parse().unwrap();
            assert!(!is_private_or_loopback_ip(ip), "expected {public} allowed");
        }
    }
}
