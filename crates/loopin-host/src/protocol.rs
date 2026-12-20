use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

/// Schemes allowed in agent-driven `tabs.create` / `tabs.navigate`.
pub fn validate_agent_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed == "about:blank" {
        return Ok("about:blank".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|_| format!("Invalid URL: {raw}"))?;
    match parsed.scheme() {
        "http" | "https" => {
            if parsed.host_str().is_none_or(|h| h.is_empty()) {
                return Err(format!("Invalid URL: {raw}"));
            }
            Ok(parsed.to_string())
        }
        scheme => Err(format!("Refusing to open {scheme} URL: {raw}")),
    }
}

/// Schemes a browsing tab is allowed to load directly; others are handed off to the OS.
pub fn is_web_scheme(scheme: &str) -> bool {
    matches!(
        scheme.to_ascii_lowercase().as_str(),
        "http" | "https" | "about" | "data" | "blob" | "file" | "javascript"
    )
}

pub const DEFAULT_SEARCH_TEMPLATE: &str = "https://duckduckgo.com/?q=%s";

/// Interprets what the user typed into the address bar: a URL to load, or a search query.
pub fn parse_address_input(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix('?') {
        return Some(search_url(rest));
    }
    if let Some(url) = explicit_url(trimmed) {
        return Some(url);
    }
    if !trimmed.chars().any(char::is_whitespace)
        && let Some(url) = implicit_url(trimmed)
    {
        return Some(url);
    }
    Some(search_url(trimmed))
}

fn search_url(query: &str) -> String {
    let mut out = String::with_capacity(query.len() * 2);
    for b in query.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char);
            }
            b' ' => out.push_str("%20"),
            _ => {
                out.push('%');
                out.push_str(&format!("{b:02X}"));
            }
        }
    }
    DEFAULT_SEARCH_TEMPLATE.replace("%s", &out)
}

fn explicit_url(text: &str) -> Option<String> {
    let colon = text.find(':')?;
    let scheme = text[..colon].to_ascii_lowercase();
    if !matches!(
        scheme.as_str(),
        "http" | "https" | "file" | "about" | "data" | "mailto" | "tel"
    ) || text.chars().any(char::is_whitespace)
    {
        return None;
    }
    let parsed = Url::parse(text).ok()?;
    if matches!(scheme.as_str(), "http" | "https") && parsed.host_str().is_none_or(|h| h.is_empty())
    {
        return None;
    }
    Some(parsed.to_string())
}

fn implicit_url(text: &str) -> Option<String> {
    let host_end = text.find(['/', '?', '#']).unwrap_or(text.len());
    let authority = &text[..host_end];
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let (host, port) = split_host_port(authority)?;
    if let Some(port) = port
        && (port.is_empty() || !port.chars().all(|c| c.is_ascii_digit()))
    {
        return None;
    }
    let lower_host = host.to_ascii_lowercase();
    let scheme = if lower_host == "localhost"
        || is_ipv4(host)
        || is_bracketed_ipv6(host)
        || lower_host.ends_with(".local")
    {
        "http"
    } else if is_domain_name(host) {
        "https"
    } else {
        return None;
    };
    let candidate = format!("{scheme}://{text}");
    let parsed = Url::parse(&candidate).ok()?;
    parsed.host_str()?;
    Some(parsed.to_string())
}

fn split_host_port(authority: &str) -> Option<(&str, Option<&str>)> {
    if authority.starts_with('[') {
        let close = authority.find(']')?;
        let host = &authority[..=close];
        let rest = &authority[close + 1..];
        if rest.is_empty() {
            return Some((host, None));
        }
        let port = rest.strip_prefix(':')?;
        return Some((host, Some(port)));
    }
    let mut parts = authority.split(':');
    let host = parts.next()?;
    let port = parts.next();
    if parts.next().is_some() {
        return None;
    }
    Some((host, port))
}

fn is_ipv4(host: &str) -> bool {
    let parts: Vec<&str> = host.split('.').collect();
    parts.len() == 4
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.len() <= 3 && p.parse::<u8>().is_ok())
}

fn is_bracketed_ipv6(host: &str) -> bool {
    host.len() > 2
        && host.starts_with('[')
        && host.ends_with(']')
        && host[1..host.len() - 1]
            .chars()
            .all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.')
}

fn is_domain_name(host: &str) -> bool {
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 {
        return false;
    }
    let Some(tld) = labels.last() else {
        return false;
    };
    let labels_ok = labels.iter().all(|l| {
        !l.is_empty()
            && l.len() <= 63
            && !l.starts_with('-')
            && !l.ends_with('-')
            && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    });
    let tld_ok = tld.len() >= 2
        && (tld.chars().all(|c| c.is_ascii_alphabetic())
            || tld.to_ascii_lowercase().starts_with("xn--"));
    labels_ok && tld_ok
}

/// Wire message sent from Node to `loopin-host` over stdin (one JSON object per line).
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum InboundMessage {
    Request {
        id: Value,
        method: String,
        #[serde(default)]
        params: Value,
    },
    Response {
        id: String,
        #[serde(default)]
        result: Option<Value>,
        #[serde(default)]
        error: Option<String>,
    },
}

/// Wire message sent from `loopin-host` to Node over stdout (one JSON object per line).
#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum OutboundMessage {
    ResponseOk {
        id: Value,
        result: Value,
    },
    ResponseErr {
        id: Value,
        error: String,
    },
    Request {
        id: String,
        method: String,
        params: Value,
    },
    Event {
        event: String,
        params: Value,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TabStatus {
    Loading,
    Complete,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabInfo {
    pub tab_id: u64,
    pub window_id: u64,
    pub url: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fav_icon_url: Option<String>,
    pub status: TabStatus,
    pub active: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TabChangeInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<TabStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fav_icon_url: Option<String>,
}

impl TabChangeInfo {
    pub fn is_empty(&self) -> bool {
        self.status.is_none()
            && self.url.is_none()
            && self.title.is_none()
            && self.fav_icon_url.is_none()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndicatorState {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    pub dot: Option<String>,
    pub badge_text: String,
    pub badge_color: String,
    pub title: String,
    pub pulse_phase: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChromeTabView {
    pub tab_id: u64,
    pub url: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fav_icon_url: Option<String>,
    pub status: TabStatus,
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub indicator: Option<IndicatorState>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadNotice {
    pub id: u64,
    pub filename: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChromeState {
    pub tabs: Vec<ChromeTabView>,
    pub active_tab_id: Option<u64>,
    pub url: String,
    pub title: String,
    pub is_loading: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    pub indicator: Option<IndicatorState>,
    pub popup_open: bool,
    pub sidebar_open: bool,
    pub downloads: Vec<DownloadNotice>,
    pub platform: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScreenshotFormat {
    Png,
    Jpeg,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_urls_and_queries() {
        assert_eq!(parse_address_input("   "), None);
        assert_eq!(
            parse_address_input("example.com"),
            Some("https://example.com/".to_string())
        );
        assert_eq!(
            parse_address_input("localhost:3000/test"),
            Some("http://localhost:3000/test".to_string())
        );
        assert_eq!(
            parse_address_input("127.0.0.1:8080"),
            Some("http://127.0.0.1:8080/".to_string())
        );
        assert_eq!(
            parse_address_input("https://github.com/semistrict/browsish"),
            Some("https://github.com/semistrict/browsish".to_string())
        );
        assert_eq!(
            parse_address_input("hello world"),
            Some("https://duckduckgo.com/?q=hello%20world".to_string())
        );
        assert_eq!(
            parse_address_input("?example.com"),
            Some("https://duckduckgo.com/?q=example.com".to_string())
        );
    }

    #[test]
    fn validates_agent_urls() {
        assert_eq!(validate_agent_url("about:blank").unwrap(), "about:blank");
        assert_eq!(
            validate_agent_url("https://example.com").unwrap(),
            "https://example.com/"
        );
        assert!(validate_agent_url("file:///etc/passwd").is_err());
        assert!(validate_agent_url("loopin://app/chrome.html").is_err());
        assert!(validate_agent_url("not a url").is_err());
    }
}
