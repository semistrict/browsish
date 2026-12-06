use thiserror::Error;

pub const BRIDGE_PROTOCOL_VERSION: u8 = 1;

pub const BRIDGE_MSG_HELLO: u8 = 0x01;
pub const BRIDGE_MSG_HELLO_ACK: u8 = 0x02;
pub const BRIDGE_MSG_PING: u8 = 0x03;
pub const BRIDGE_MSG_PONG: u8 = 0x04;
pub const BRIDGE_MSG_NM_OPEN: u8 = 0x10;
pub const BRIDGE_MSG_NM_OPEN_OK: u8 = 0x11;
pub const BRIDGE_MSG_NM_DATA: u8 = 0x12;
pub const BRIDGE_MSG_NM_CLOSE: u8 = 0x13;

/// Chrome Native Messaging hard limit for host->extension is 1 MiB; allow up to 2 MiB on wire.
pub const MAX_NM_PAYLOAD_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BridgeMsg {
    Hello {
        client_name: String,
        available_hosts: Vec<String>,
        webauthn_ready: bool,
    },
    HelloAck {
        daemon_version: String,
    },
    Ping {
        timestamp_ms: u64,
    },
    Pong {
        timestamp_ms: u64,
    },
    NmOpen {
        channel_id: u32,
        host_name: String,
        origin: String,
    },
    NmOpenOk {
        channel_id: u32,
    },
    NmData {
        channel_id: u32,
        payload: Vec<u8>,
    },
    NmClose {
        channel_id: u32,
        reason: String,
    },
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum BridgeError {
    #[error("bridge frame truncated")]
    Truncated,
    #[error("unsupported bridge protocol version {0}")]
    UnsupportedVersion(u8),
    #[error("unknown bridge message type 0x{0:02x}")]
    UnknownMsgType(u8),
    #[error("invalid UTF-8 string")]
    InvalidUtf8,
    #[error("native messaging payload exceeds limit ({0} bytes)")]
    PayloadTooLarge(usize),
}

fn push_str(out: &mut Vec<u8>, s: &str) {
    let bytes = s.as_bytes();
    let len = bytes.len().min(u16::MAX as usize);
    out.extend_from_slice(&(len as u16).to_le_bytes());
    out.extend_from_slice(&bytes[..len]);
}

fn read_str(buf: &[u8]) -> Result<(String, &[u8]), BridgeError> {
    if buf.len() < 2 {
        return Err(BridgeError::Truncated);
    }
    let len = u16::from_le_bytes([buf[0], buf[1]]) as usize;
    if buf.len() < 2 + len {
        return Err(BridgeError::Truncated);
    }
    let s = std::str::from_utf8(&buf[2..2 + len])
        .map_err(|_| BridgeError::InvalidUtf8)?
        .to_owned();
    Ok((s, &buf[2 + len..]))
}

pub fn encode_bridge_msg(msg: &BridgeMsg) -> Vec<u8> {
    let mut out = Vec::with_capacity(64);
    out.push(BRIDGE_PROTOCOL_VERSION);
    match msg {
        BridgeMsg::Hello {
            client_name,
            available_hosts,
            webauthn_ready,
        } => {
            out.push(BRIDGE_MSG_HELLO);
            out.extend_from_slice(&0u32.to_le_bytes());
            out.push(u8::from(*webauthn_ready));
            push_str(&mut out, client_name);
            let count = available_hosts.len().min(u16::MAX as usize) as u16;
            out.extend_from_slice(&count.to_le_bytes());
            for h in available_hosts.iter().take(count as usize) {
                push_str(&mut out, h);
            }
        }
        BridgeMsg::HelloAck { daemon_version } => {
            out.push(BRIDGE_MSG_HELLO_ACK);
            out.extend_from_slice(&0u32.to_le_bytes());
            push_str(&mut out, daemon_version);
        }
        BridgeMsg::Ping { timestamp_ms } => {
            out.push(BRIDGE_MSG_PING);
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&timestamp_ms.to_le_bytes());
        }
        BridgeMsg::Pong { timestamp_ms } => {
            out.push(BRIDGE_MSG_PONG);
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&timestamp_ms.to_le_bytes());
        }
        BridgeMsg::NmOpen {
            channel_id,
            host_name,
            origin,
        } => {
            out.push(BRIDGE_MSG_NM_OPEN);
            out.extend_from_slice(&channel_id.to_le_bytes());
            push_str(&mut out, host_name);
            push_str(&mut out, origin);
        }
        BridgeMsg::NmOpenOk { channel_id } => {
            out.push(BRIDGE_MSG_NM_OPEN_OK);
            out.extend_from_slice(&channel_id.to_le_bytes());
        }
        BridgeMsg::NmData {
            channel_id,
            payload,
        } => {
            out.reserve(payload.len());
            out.push(BRIDGE_MSG_NM_DATA);
            out.extend_from_slice(&channel_id.to_le_bytes());
            out.extend_from_slice(payload);
        }
        BridgeMsg::NmClose { channel_id, reason } => {
            out.push(BRIDGE_MSG_NM_CLOSE);
            out.extend_from_slice(&channel_id.to_le_bytes());
            push_str(&mut out, reason);
        }
    }
    out
}

pub fn decode_bridge_msg(buf: &[u8]) -> Result<BridgeMsg, BridgeError> {
    if buf.len() < 6 {
        return Err(BridgeError::Truncated);
    }
    if buf[0] != BRIDGE_PROTOCOL_VERSION {
        return Err(BridgeError::UnsupportedVersion(buf[0]));
    }
    let msg_type = buf[1];
    let channel_id = u32::from_le_bytes([buf[2], buf[3], buf[4], buf[5]]);
    let body = &buf[6..];
    match msg_type {
        BRIDGE_MSG_HELLO => {
            if body.is_empty() {
                return Err(BridgeError::Truncated);
            }
            let webauthn_ready = body[0] != 0;
            let (client_name, rest) = read_str(&body[1..])?;
            if rest.len() < 2 {
                return Err(BridgeError::Truncated);
            }
            let count = u16::from_le_bytes([rest[0], rest[1]]) as usize;
            let mut rest = &rest[2..];
            let mut available_hosts = Vec::with_capacity(count.min(64));
            for _ in 0..count {
                let (h, next) = read_str(rest)?;
                available_hosts.push(h);
                rest = next;
            }
            Ok(BridgeMsg::Hello {
                client_name,
                available_hosts,
                webauthn_ready,
            })
        }
        BRIDGE_MSG_HELLO_ACK => {
            let (daemon_version, _) = read_str(body)?;
            Ok(BridgeMsg::HelloAck { daemon_version })
        }
        BRIDGE_MSG_PING => {
            if body.len() < 8 {
                return Err(BridgeError::Truncated);
            }
            Ok(BridgeMsg::Ping {
                timestamp_ms: u64::from_le_bytes(body[..8].try_into().unwrap()),
            })
        }
        BRIDGE_MSG_PONG => {
            if body.len() < 8 {
                return Err(BridgeError::Truncated);
            }
            Ok(BridgeMsg::Pong {
                timestamp_ms: u64::from_le_bytes(body[..8].try_into().unwrap()),
            })
        }
        BRIDGE_MSG_NM_OPEN => {
            let (host_name, rest) = read_str(body)?;
            let (origin, _) = read_str(rest)?;
            Ok(BridgeMsg::NmOpen {
                channel_id,
                host_name,
                origin,
            })
        }
        BRIDGE_MSG_NM_OPEN_OK => Ok(BridgeMsg::NmOpenOk { channel_id }),
        BRIDGE_MSG_NM_DATA => {
            if body.len() > MAX_NM_PAYLOAD_BYTES {
                return Err(BridgeError::PayloadTooLarge(body.len()));
            }
            Ok(BridgeMsg::NmData {
                channel_id,
                payload: body.to_vec(),
            })
        }
        BRIDGE_MSG_NM_CLOSE => {
            let (reason, _) = if body.is_empty() {
                (String::new(), body)
            } else {
                read_str(body)?
            };
            Ok(BridgeMsg::NmClose { channel_id, reason })
        }
        other => Err(BridgeError::UnknownMsgType(other)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_all_bridge_messages() {
        let cases = vec![
            BridgeMsg::Hello {
                client_name: "MacBook-Pro".into(),
                available_hosts: vec![
                    "com.1password.1password".into(),
                    "com.semistrict.browsish.webauthn".into(),
                ],
                webauthn_ready: true,
            },
            BridgeMsg::HelloAck {
                daemon_version: "0.3.0".into(),
            },
            BridgeMsg::Ping { timestamp_ms: 42 },
            BridgeMsg::Pong { timestamp_ms: 42 },
            BridgeMsg::NmOpen {
                channel_id: 7,
                host_name: "com.1password.1password".into(),
                origin: "chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/".into(),
            },
            BridgeMsg::NmOpenOk { channel_id: 7 },
            BridgeMsg::NmData {
                channel_id: 7,
                payload: br#"{"type":"ping"}"#.to_vec(),
            },
            BridgeMsg::NmClose {
                channel_id: 7,
                reason: "eof".into(),
            },
        ];
        for msg in cases {
            let enc = encode_bridge_msg(&msg);
            let dec = decode_bridge_msg(&enc).unwrap();
            assert_eq!(dec, msg);
        }
    }
}
