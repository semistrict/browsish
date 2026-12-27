use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use url::Url;

use crate::link_access::OWNER_BROWSER_PATH;

pub const DEFAULT_REMOTE_HOST: &str = "https://browsish.semistrict.com";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteEndpoint {
    /// Display / canonical base URL (e.g. `https://host/i/<token>/` or `http://127.0.0.1:4747/`).
    pub base_url: String,
    /// WebSocket endpoint for the main BVS stream (e.g. `wss://host/i/<token>/ws`).
    pub ws_url: String,
    /// Origin header value (e.g. `https://host`).
    pub origin: String,
    /// Human-readable short label for titlebar/status (e.g. `host` or `127.0.0.1:4747`).
    pub display_host: String,
    /// True when the URL is one cloud browser's: a capability link (`/i/<token>/`) or the
    /// signed-in owner's own (`/b/`).
    pub is_browser_url: bool,
    /// True when the URL was explicitly given with `ws://` or `wss://` or `/ws`.
    pub is_explicit_ws: bool,
}

impl RemoteEndpoint {
    pub fn parse(raw: &str) -> Result<Self, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err("empty remote URL".to_owned());
        }

        let normalized = if trimmed.contains("://") {
            trimmed.to_owned()
        } else if trimmed.starts_with("127.0.0.1")
            || trimmed.starts_with("localhost")
            || trimmed.starts_with("[::1]")
        {
            format!("http://{trimmed}")
        } else {
            format!("https://{trimmed}")
        };

        let mut url = Url::parse(&normalized).map_err(|e| format!("invalid URL: {e}"))?;
        let scheme = url.scheme().to_ascii_lowercase();
        let is_explicit_ws = matches!(scheme.as_str(), "ws" | "wss") || url.path().ends_with("/ws");
        let (http_scheme, ws_scheme) = match scheme.as_str() {
            "http" | "ws" => ("http", "ws"),
            "https" | "wss" => ("https", "wss"),
            other => return Err(format!("unsupported URL scheme: {other}")),
        };

        let host = url
            .host_str()
            .ok_or_else(|| "URL is missing a host".to_owned())?
            .to_owned();
        let display_host = match url.port() {
            Some(p) => format!("{host}:{p}"),
            None => host.clone(),
        };
        let origin = format!("{http_scheme}://{display_host}");

        // Strip trailing `index.html` or `/ws` so we get the clean session base path.
        let mut path = url.path().to_owned();
        if path.ends_with("/ws") {
            path.truncate(path.len() - 3);
        } else if path.ends_with(".html") {
            if let Some(idx) = path.rfind('/') {
                path.truncate(idx + 1);
            }
        }
        if !path.ends_with('/') {
            path.push('/');
        }
        let is_browser_url =
            path == OWNER_BROWSER_PATH || (path.starts_with("/i/") && path.len() > 4);

        let mut base = url.clone();
        base.set_scheme(http_scheme).ok();
        base.set_path(&path);
        base.set_query(None);
        base.set_fragment(None);

        let mut ws_path = path.clone();
        ws_path.push_str("ws");
        url.set_scheme(ws_scheme).ok();
        url.set_path(&ws_path);
        url.set_fragment(None);

        Ok(Self {
            base_url: base.to_string(),
            ws_url: url.to_string(),
            origin,
            display_host,
            is_browser_url,
            is_explicit_ws,
        })
    }

    /// True if this URL points to a root cloud host (like `https://browsish.semistrict.com/`)
    /// where we should probe Bouncer OAuth + MCP instance discovery before opening `/ws`.
    pub fn should_probe_cloud_auth(&self) -> bool {
        !self.is_browser_url && !self.is_explicit_ws
    }

    pub fn api_url(&self, subpath: &str) -> String {
        let trimmed = subpath.trim_start_matches('/');
        format!("{}{}", self.base_url, trimmed)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredCloudSession {
    pub origin: String,
    pub client_id: String,
    pub token_endpoint: String,
    pub resource: String,
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at_unix: u64,
    #[serde(default)]
    pub last_instance_slug: Option<String>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct DesktopConfig {
    pub last_remote_url: Option<String>,
    #[serde(default)]
    pub recent_urls: Vec<String>,
    #[serde(default)]
    pub cloud_sessions: HashMap<String, StoredCloudSession>,
    #[serde(default)]
    pub exit_node_enabled: bool,
    #[serde(default)]
    pub exit_node_allow_lan: bool,
}

impl DesktopConfig {
    pub fn config_path() -> Option<PathBuf> {
        let home = std::env::var_os("HOME")?;
        let mut p = PathBuf::from(home);
        #[cfg(target_os = "macos")]
        {
            p.push("Library/Application Support/browsish/desktop.json");
        }
        #[cfg(not(target_os = "macos"))]
        {
            p.push(".config/browsish/desktop.json");
        }
        Some(p)
    }

    pub fn load() -> Self {
        let Some(path) = Self::config_path() else {
            return Self::default();
        };
        let Ok(bytes) = fs::read(path) else {
            return Self::default();
        };
        serde_json::from_slice(&bytes).unwrap_or_default()
    }

    pub fn save(&self) {
        if let Some(path) = Self::config_path() {
            if let Some(parent) = path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            if let Ok(json) = serde_json::to_vec_pretty(self) {
                let _ = fs::write(path, json);
            }
        }
    }

    pub fn save_remote_url(&mut self, url: &str) {
        self.last_remote_url = Some(url.to_owned());
        self.recent_urls.retain(|u| u != url);
        self.recent_urls.insert(0, url.to_owned());
        self.recent_urls.truncate(10);
        self.save();
    }

    pub fn save_cloud_session(&mut self, session: StoredCloudSession) {
        self.cloud_sessions.insert(session.origin.clone(), session);
        self.save();
    }

    pub fn clear_cloud_session(&mut self, origin: &str) {
        self.cloud_sessions.remove(origin);
        self.save();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cloudflare_capability_url() {
        let ep = RemoteEndpoint::parse("https://browsish.example.com/i/rw.abc123.sigxyz").unwrap();
        assert_eq!(ep.base_url, "https://browsish.example.com/i/rw.abc123.sigxyz/");
        assert_eq!(ep.ws_url, "wss://browsish.example.com/i/rw.abc123.sigxyz/ws");
        assert_eq!(ep.origin, "https://browsish.example.com");
        assert_eq!(ep.display_host, "browsish.example.com");
        assert!(ep.is_browser_url);
        assert!(!ep.should_probe_cloud_auth());
    }

    #[test]
    fn parses_the_owners_browser() {
        for raw in [
            "https://browsish.example.com/b/?url=https%3A%2F%2Fexample.com",
            "wss://browsish.example.com/b/ws?session=ask",
        ] {
            let ep = RemoteEndpoint::parse(raw).unwrap();
            assert_eq!(ep.base_url, "https://browsish.example.com/b/");
            assert!(ep.is_browser_url, "{raw}");
            assert!(!ep.should_probe_cloud_auth(), "{raw}");
        }
        for raw in ["https://browsish.example.com/bx/", "https://browsish.example.com/i/"] {
            assert!(!RemoteEndpoint::parse(raw).unwrap().is_browser_url, "{raw}");
        }
    }

    #[test]
    fn parses_default_cloud_host() {
        let ep = RemoteEndpoint::parse(DEFAULT_REMOTE_HOST).unwrap();
        assert_eq!(ep.origin, "https://browsish.semistrict.com");
        assert!(!ep.is_browser_url);
        assert!(ep.should_probe_cloud_auth());
    }

    #[test]
    fn parses_local_http_and_bare_host() {
        let ep = RemoteEndpoint::parse("127.0.0.1:4747").unwrap();
        assert_eq!(ep.base_url, "http://127.0.0.1:4747/");
        assert_eq!(ep.ws_url, "ws://127.0.0.1:4747/ws");

        let ep2 = RemoteEndpoint::parse("wss://demo.example.com/i/tok/ws?tab=3").unwrap();
        assert_eq!(ep2.base_url, "https://demo.example.com/i/tok/");
        assert_eq!(ep2.ws_url, "wss://demo.example.com/i/tok/ws?tab=3");
        assert!(ep2.is_explicit_ws);
        assert!(!ep2.should_probe_cloud_auth());
    }
}
