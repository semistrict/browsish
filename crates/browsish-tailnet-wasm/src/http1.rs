//! HTTP/1.1 request serializer and incremental response parser.

const MAX_HEAD_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct ParsedResponse {
    pub status: u16,
    pub status_text: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

/// Serializes an HTTP/1.1 request with `Connection: close` and `Accept-Encoding: gzip`
/// (so workerd can decode gzip natively via `DecompressionStream`).
pub fn serialize_request(
    method: &str,
    path_and_query: &str,
    host_header: &str,
    headers: &[(String, String)],
    body: &[u8],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(512 + body.len());
    out.extend_from_slice(method.as_bytes());
    out.push(b' ');
    out.extend_from_slice(path_and_query.as_bytes());
    out.extend_from_slice(b" HTTP/1.1\r\n");

    let mut has_host = false;
    let mut has_content_len = false;
    for (k, v) in headers {
        let lower = k.to_ascii_lowercase();
        if lower == "connection"
            || lower == "proxy-connection"
            || lower == "transfer-encoding"
            || lower == "accept-encoding"
            || lower == "te"
            || lower == "upgrade"
        {
            continue;
        }
        if lower == "host" {
            has_host = true;
        }
        if lower == "content-length" {
            has_content_len = true;
        }
        // Guard against CRLF injection.
        if k.bytes().any(|b| b == b'\r' || b == b'\n')
            || v.bytes().any(|b| b == b'\r' || b == b'\n')
        {
            continue;
        }
        out.extend_from_slice(k.as_bytes());
        out.extend_from_slice(b": ");
        out.extend_from_slice(v.as_bytes());
        out.extend_from_slice(b"\r\n");
    }
    if !has_host {
        out.extend_from_slice(b"Host: ");
        out.extend_from_slice(host_header.as_bytes());
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(b"Accept-Encoding: gzip\r\n");
    out.extend_from_slice(b"Connection: close\r\n");
    if !has_content_len && (!body.is_empty() || matches!(method, "POST" | "PUT" | "PATCH")) {
        out.extend_from_slice(format!("Content-Length: {}\r\n", body.len()).as_bytes());
    }
    out.extend_from_slice(b"\r\n");
    out.extend_from_slice(body);
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BodyFraming {
    Empty,
    ContentLength(usize),
    Chunked,
    UntilEof,
}

#[derive(Debug)]
enum ChunkStage {
    SizeLine,
    Data(usize),
    DataCrlf,
    Trailers,
    Done,
}

pub struct ResponseParser {
    is_head: bool,
    buf: Vec<u8>,
    head_done: bool,
    status: u16,
    status_text: String,
    headers: Vec<(String, String)>,
    framing: BodyFraming,
    chunk_stage: ChunkStage,
    body: Vec<u8>,
    done: bool,
    error: Option<String>,
}

impl ResponseParser {
    pub fn new(is_head: bool) -> Self {
        Self {
            is_head,
            buf: Vec::new(),
            head_done: false,
            status: 0,
            status_text: String::new(),
            headers: Vec::new(),
            framing: BodyFraming::UntilEof,
            chunk_stage: ChunkStage::SizeLine,
            body: Vec::new(),
            done: false,
            error: None,
        }
    }

    pub fn is_done(&self) -> bool {
        self.done
    }

    pub fn error(&self) -> Option<&str> {
        self.error.as_deref()
    }

    pub fn feed(&mut self, data: &[u8]) {
        if self.done || self.error.is_some() {
            return;
        }
        self.buf.extend_from_slice(data);
        self.advance();
    }

    pub fn finish_eof(&mut self) {
        if self.done || self.error.is_some() {
            return;
        }
        self.advance();
        if self.done || self.error.is_some() {
            return;
        }
        if !self.head_done {
            self.error = Some("unexpected EOF before HTTP response headers".into());
            return;
        }
        match self.framing {
            BodyFraming::UntilEof | BodyFraming::Empty => {
                if !self.buf.is_empty() {
                    let take = self.buf.len().min(MAX_BODY_BYTES.saturating_sub(self.body.len()));
                    self.body.extend_from_slice(&self.buf[..take]);
                    self.buf.clear();
                }
                self.done = true;
            }
            BodyFraming::ContentLength(n) => {
                if self.body.len() >= n {
                    self.done = true;
                } else {
                    self.error = Some(format!(
                        "truncated HTTP body: got {} of {} bytes",
                        self.body.len(),
                        n
                    ));
                }
            }
            BodyFraming::Chunked => {
                if matches!(self.chunk_stage, ChunkStage::Done) {
                    self.done = true;
                } else {
                    self.error = Some("truncated chunked HTTP response".into());
                }
            }
        }
    }

    pub fn take_response(self) -> Option<ParsedResponse> {
        if !self.done || self.error.is_some() {
            return None;
        }
        Some(ParsedResponse {
            status: self.status,
            status_text: self.status_text,
            headers: self.headers,
            body: self.body,
        })
    }

    fn advance(&mut self) {
        while !self.head_done {
            let Some(pos) = find_subslice(&self.buf, b"\r\n\r\n") else {
                if self.buf.len() > MAX_HEAD_BYTES {
                    self.error = Some("HTTP response headers exceed 64 KiB".into());
                }
                return;
            };
            let head_bytes = self.buf[..pos].to_vec();
            self.buf.drain(..pos + 4);
            let head_str = String::from_utf8_lossy(&head_bytes);
            let mut lines = head_str.split("\r\n");
            let Some(status_line) = lines.next() else {
                self.error = Some("empty HTTP status line".into());
                return;
            };
            let mut parts = status_line.splitn(3, ' ');
            let proto = parts.next().unwrap_or("");
            let code_str = parts.next().unwrap_or("");
            let reason = parts.next().unwrap_or("").trim();
            if !proto.starts_with("HTTP/1.") {
                self.error = Some(format!("unexpected HTTP version: {proto}"));
                return;
            }
            let Ok(code) = code_str.parse::<u16>() else {
                self.error = Some(format!("invalid HTTP status code: {code_str}"));
                return;
            };
            // Skip interim 1xx responses (e.g. 100 Continue).
            if (100..200).contains(&code) && code != 101 {
                continue;
            }
            self.status = code;
            self.status_text = reason.to_string();
            self.headers.clear();
            let mut chunked = false;
            let mut content_length: Option<usize> = None;
            for line in lines {
                if let Some((k, v)) = line.split_once(':') {
                    let key = k.trim();
                    let val = v.trim();
                    let lower = key.to_ascii_lowercase();
                    if lower == "transfer-encoding" && val.to_ascii_lowercase().contains("chunked")
                    {
                        chunked = true;
                    } else if lower == "content-length" {
                        if let Ok(n) = val.parse::<usize>() {
                            content_length = Some(n);
                        }
                    }
                    self.headers.push((key.to_string(), val.to_string()));
                }
            }
            self.framing = if self.is_head
                || code == 204
                || code == 304
                || (100..200).contains(&code)
            {
                BodyFraming::Empty
            } else if chunked {
                BodyFraming::Chunked
            } else if let Some(n) = content_length {
                BodyFraming::ContentLength(n)
            } else {
                BodyFraming::UntilEof
            };
            self.head_done = true;
        }

        match self.framing {
            BodyFraming::Empty => {
                self.done = true;
            }
            BodyFraming::ContentLength(need) => {
                if need > MAX_BODY_BYTES {
                    self.error = Some(format!("HTTP body exceeds cap ({need} bytes)"));
                    return;
                }
                let rem = need.saturating_sub(self.body.len());
                let take = rem.min(self.buf.len());
                if take > 0 {
                    self.body.extend_from_slice(&self.buf[..take]);
                    self.buf.drain(..take);
                }
                if self.body.len() >= need {
                    self.done = true;
                }
            }
            BodyFraming::UntilEof => {
                if !self.buf.is_empty() {
                    let rem = MAX_BODY_BYTES.saturating_sub(self.body.len());
                    let take = rem.min(self.buf.len());
                    self.body.extend_from_slice(&self.buf[..take]);
                    self.buf.clear();
                }
            }
            BodyFraming::Chunked => {
                self.advance_chunked();
            }
        }
    }

    fn advance_chunked(&mut self) {
        loop {
            match self.chunk_stage {
                ChunkStage::SizeLine => {
                    let Some(pos) = find_subslice(&self.buf, b"\r\n") else {
                        return;
                    };
                    let line = String::from_utf8_lossy(&self.buf[..pos]).to_string();
                    self.buf.drain(..pos + 2);
                    let hex_part = line.split(';').next().unwrap_or("").trim();
                    let Ok(sz) = usize::from_str_radix(hex_part, 16) else {
                        self.error = Some(format!("invalid chunk size: {hex_part}"));
                        return;
                    };
                    if sz == 0 {
                        self.chunk_stage = ChunkStage::Trailers;
                    } else {
                        if self.body.len().saturating_add(sz) > MAX_BODY_BYTES {
                            self.error = Some("chunked HTTP body exceeds cap".into());
                            return;
                        }
                        self.chunk_stage = ChunkStage::Data(sz);
                    }
                }
                ChunkStage::Data(mut rem) => {
                    if self.buf.is_empty() {
                        return;
                    }
                    let take = rem.min(self.buf.len());
                    self.body.extend_from_slice(&self.buf[..take]);
                    self.buf.drain(..take);
                    rem -= take;
                    if rem == 0 {
                        self.chunk_stage = ChunkStage::DataCrlf;
                    } else {
                        self.chunk_stage = ChunkStage::Data(rem);
                        return;
                    }
                }
                ChunkStage::DataCrlf => {
                    if self.buf.len() < 2 {
                        return;
                    }
                    if &self.buf[..2] != b"\r\n" {
                        self.error = Some("missing CRLF after chunk data".into());
                        return;
                    }
                    self.buf.drain(..2);
                    self.chunk_stage = ChunkStage::SizeLine;
                }
                ChunkStage::Trailers => {
                    if self.buf.starts_with(b"\r\n") {
                        self.buf.drain(..2);
                        self.chunk_stage = ChunkStage::Done;
                        self.done = true;
                        return;
                    }
                    let Some(pos) = find_subslice(&self.buf, b"\r\n\r\n") else {
                        return;
                    };
                    self.buf.drain(..pos + 4);
                    self.chunk_stage = ChunkStage::Done;
                    self.done = true;
                    return;
                }
                ChunkStage::Done => {
                    self.done = true;
                    return;
                }
            }
        }
    }
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_chunked_response() {
        let mut p = ResponseParser::new(false);
        p.feed(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n");
        assert!(p.is_done());
        let r = p.take_response().unwrap();
        assert_eq!(r.status, 200);
        assert_eq!(r.body, b"hello world");
        assert_eq!(
            r.headers.iter().filter(|(k, _)| k.eq_ignore_ascii_case("set-cookie")).count(),
            2
        );
    }

    #[test]
    fn parses_content_length_response() {
        let mut p = ResponseParser::new(false);
        p.feed(b"HTTP/1.1 302 Found\r\nLocation: https://example.com/\r\nContent-Length: 4\r\n\r\n");
        assert!(!p.is_done());
        p.feed(b"move");
        assert!(p.is_done());
        let r = p.take_response().unwrap();
        assert_eq!(r.status, 302);
        assert_eq!(r.body, b"move");
    }
}
