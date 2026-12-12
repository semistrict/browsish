//! Minimal RFC 1035 DNS A-record query encoder and response parser.

use std::net::Ipv4Addr;

pub struct DnsAnswer {
    pub ip: Ipv4Addr,
    pub ttl_secs: u32,
}

/// Encodes a standard recursive DNS `A` query for `host`.
pub fn encode_a_query(tx_id: u16, host: &str) -> Option<Vec<u8>> {
    let host = host.trim_end_matches('.');
    if host.is_empty() || host.len() > 253 {
        return None;
    }
    let mut out = Vec::with_capacity(12 + host.len() + 6);
    out.extend_from_slice(&tx_id.to_be_bytes());
    out.extend_from_slice(&0x0100u16.to_be_bytes()); // standard query, RD=1
    out.extend_from_slice(&1u16.to_be_bytes()); // QDCOUNT=1
    out.extend_from_slice(&0u16.to_be_bytes()); // ANCOUNT=0
    out.extend_from_slice(&0u16.to_be_bytes()); // NSCOUNT=0
    out.extend_from_slice(&0u16.to_be_bytes()); // ARCOUNT=0
    for label in host.split('.') {
        if label.is_empty() || label.len() > 63 {
            return None;
        }
        out.push(label.len() as u8);
        out.extend_from_slice(label.as_bytes());
    }
    out.push(0); // root label
    out.extend_from_slice(&1u16.to_be_bytes()); // QTYPE = A
    out.extend_from_slice(&1u16.to_be_bytes()); // QCLASS = IN
    Some(out)
}

fn skip_name(pkt: &[u8], mut off: usize) -> Option<usize> {
    let mut jumps = 0;
    loop {
        let b = *pkt.get(off)?;
        if b == 0 {
            return Some(off + 1);
        }
        if (b & 0xc0) == 0xc0 {
            // Compression pointer (2 bytes).
            if off + 1 >= pkt.len() {
                return None;
            }
            return Some(off + 2);
        }
        if (b & 0xc0) != 0 {
            return None;
        }
        off += 1 + (b as usize);
        if off > pkt.len() {
            return None;
        }
        jumps += 1;
        if jumps > 128 {
            return None;
        }
    }
}

/// Parses a DNS response packet, returning `(tx_id, first_ipv4_answer_or_none, rcode)`.
pub fn decode_a_response(pkt: &[u8]) -> Option<(u16, Option<DnsAnswer>, u8)> {
    if pkt.len() < 12 {
        return None;
    }
    let tx_id = u16::from_be_bytes([pkt[0], pkt[1]]);
    let flags = u16::from_be_bytes([pkt[2], pkt[3]]);
    if (flags & 0x8000) == 0 {
        return None; // not a response
    }
    let rcode = (flags & 0x000f) as u8;
    let qdcount = u16::from_be_bytes([pkt[4], pkt[5]]) as usize;
    let ancount = u16::from_be_bytes([pkt[6], pkt[7]]) as usize;

    let mut off = 12usize;
    for _ in 0..qdcount {
        off = skip_name(pkt, off)?;
        off = off.checked_add(4)?; // QTYPE + QCLASS
        if off > pkt.len() {
            return None;
        }
    }

    for _ in 0..ancount {
        off = skip_name(pkt, off)?;
        if off + 10 > pkt.len() {
            return None;
        }
        let rtype = u16::from_be_bytes([pkt[off], pkt[off + 1]]);
        let rclass = u16::from_be_bytes([pkt[off + 2], pkt[off + 3]]);
        let ttl = u32::from_be_bytes([pkt[off + 4], pkt[off + 5], pkt[off + 6], pkt[off + 7]]);
        let rdlen = u16::from_be_bytes([pkt[off + 8], pkt[off + 9]]) as usize;
        off += 10;
        if off + rdlen > pkt.len() {
            return None;
        }
        if rtype == 1 && rclass == 1 && rdlen == 4 {
            let ip = Ipv4Addr::new(pkt[off], pkt[off + 1], pkt[off + 2], pkt[off + 3]);
            return Some((
                tx_id,
                Some(DnsAnswer {
                    ip,
                    ttl_secs: ttl.clamp(15, 600),
                }),
                rcode,
            ));
        }
        off += rdlen;
    }
    Some((tx_id, None, rcode))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_a_query_and_parse_response() {
        let q = encode_a_query(0x1234, "news.ycombinator.com").unwrap();
        assert_eq!(&q[0..2], &[0x12, 0x34]);

        // Construct a matching response with a compressed pointer answer -> 209.216.230.207.
        let mut resp = q.clone();
        resp[2] = 0x81;
        resp[3] = 0x80;
        resp[7] = 1; // ANCOUNT=1
        resp.extend_from_slice(&[
            0xc0, 0x0c, // pointer to QNAME at offset 12
            0x00, 0x01, // TYPE A
            0x00, 0x01, // CLASS IN
            0x00, 0x00, 0x00, 0x3c, // TTL 60
            0x00, 0x04, // RDLEN 4
            209, 216, 230, 207,
        ]);

        let (id, ans, rcode) = decode_a_response(&resp).unwrap();
        assert_eq!(id, 0x1234);
        assert_eq!(rcode, 0);
        let ans = ans.unwrap();
        assert_eq!(ans.ip, Ipv4Addr::new(209, 216, 230, 207));
        assert_eq!(ans.ttl_secs, 60);
    }
}
