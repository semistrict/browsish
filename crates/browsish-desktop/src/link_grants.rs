//! This machine's capability-link grants, as the macOS app's web view holds them.
//!
//! Opening a capability link (`/i/<token>/`) in time gives the device a grant cookie that keeps
//! the link working after its opening window (see deploy/cloudflare/src/capability_link.ts). The
//! web view receives that grant. The app's own connections to the link (the Metal view's
//! WebSocket, extension surfaces and API calls, the exit node, the device bridge) send it too, so
//! the grant covers them. Only grants are mirrored, and they go only to the link they were issued
//! for: the app's other requests, like favicons a remote page picks, carry no cookies at all.
//! `macos::cookie_mirror` keeps [`JAR`] in step with the web view's cookie store.

use std::sync::{OnceLock, RwLock};
use std::time::Duration;

use tokio::sync::watch;
use tokio_tungstenite::tungstenite::http::header::COOKIE;
use tokio_tungstenite::tungstenite::http::{HeaderValue, Request};
use url::Url;

/// The grant cookie's name, as the Worker sets it.
pub const GRANT_COOKIE: &str = "browsish_grant";

/// The grants mirrored from the web view.
pub static JAR: GrantJar = GrantJar::new();

/// How long a connection waits for the web view's cookies to arrive at startup.
const FIRST_MIRROR_WAIT: Duration = Duration::from_secs(3);

/// A cookie as the web view's store reports it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredCookie {
    pub name: String,
    pub value: String,
    /// A leading dot means the cookie also applies to subdomains, as `NSHTTPCookie` reports it.
    pub domain: String,
    pub path: String,
    pub secure: bool,
}

impl StoredCookie {
    fn applies_to(&self, url: &Url) -> bool {
        let Some(host) = url.host_str() else {
            return false;
        };
        if self.secure && !matches!(url.scheme(), "https" | "wss") {
            return false;
        }
        domain_matches(host, &self.domain) && path_matches(url.path(), &self.path)
    }
}

fn domain_matches(host: &str, domain: &str) -> bool {
    let host = host.to_ascii_lowercase();
    let domain = domain.to_ascii_lowercase();
    match domain.strip_prefix('.') {
        Some(parent) => host == parent || host.ends_with(&format!(".{parent}")),
        None => host == domain,
    }
}

/// RFC 6265 §5.1.4 path-match.
fn path_matches(request_path: &str, cookie_path: &str) -> bool {
    match request_path.strip_prefix(cookie_path) {
        Some(rest) => cookie_path.ends_with('/') || rest.is_empty() || rest.starts_with('/'),
        None => false,
    }
}

pub struct GrantJar {
    grants: RwLock<Vec<StoredCookie>>,
}

impl GrantJar {
    pub const fn new() -> Self {
        Self {
            grants: RwLock::new(Vec::new()),
        }
    }

    /// Replaces the jar with the link grants among the web view's `cookies`.
    pub fn replace_all(&self, cookies: impl IntoIterator<Item = StoredCookie>) {
        let grants = cookies
            .into_iter()
            .filter(|c| c.name == GRANT_COOKIE && c.path.starts_with("/i/"))
            .collect();
        *self.grants.write().unwrap_or_else(|e| e.into_inner()) = grants;
        mirrored_tx().send_replace(Mirror::Loaded);
    }

    /// The Cookie header carrying the grant for `url`'s link, if this machine holds one.
    pub fn header_for(&self, url: &Url) -> Option<HeaderValue> {
        let grants = self.grants.read().unwrap_or_else(|e| e.into_inner());
        let header = grants
            .iter()
            .filter(|c| c.applies_to(url))
            .map(|c| format!("{}={}", c.name, c.value))
            .collect::<Vec<_>>()
            .join("; ");
        if header.is_empty() {
            return None;
        }
        HeaderValue::from_str(&header).ok()
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mirror {
    /// Nothing mirrors the web view (tests, a non-macOS build): connect right away.
    Off,
    /// Mirroring started; the web view's first cookie list has not arrived.
    Pending,
    Loaded,
}

fn mirrored_tx() -> &'static watch::Sender<Mirror> {
    static TX: OnceLock<watch::Sender<Mirror>> = OnceLock::new();
    TX.get_or_init(|| watch::channel(Mirror::Off).0)
}

/// Marks that the web view's cookies are on their way, so connections wait for them.
pub fn begin_mirroring() {
    mirrored_tx().send_if_modified(|state| {
        let starting = *state == Mirror::Off;
        if starting {
            *state = Mirror::Pending;
        }
        starting
    });
}

/// Waits (briefly) until the web view's cookies have been mirrored once: a connection that went
/// out before would miss its link's grant and be refused.
pub async fn mirrored() {
    let mut rx = mirrored_tx().subscribe();
    let _ = tokio::time::timeout(FIRST_MIRROR_WAIT, rx.wait_for(|s| *s != Mirror::Pending)).await;
}

/// Adds the grant for the request's link to a WebSocket handshake.
pub fn attach_to(request: &mut Request<()>) {
    let Ok(url) = Url::parse(&request.uri().to_string()) else {
        return;
    };
    if let Some(value) = JAR.header_for(&url) {
        request.headers_mut().insert(COOKIE, value);
    }
}

/// Adds the grant for `url`'s link to an HTTP request.
pub fn attach_to_http(request: reqwest::RequestBuilder, url: &str) -> reqwest::RequestBuilder {
    match Url::parse(url).ok().and_then(|u| JAR.header_for(&u)) {
        Some(value) => request.header(COOKIE, value),
        None => request,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cookie(name: &str, domain: &str, path: &str, secure: bool) -> StoredCookie {
        StoredCookie {
            name: name.to_owned(),
            value: format!("{name}-value"),
            domain: domain.to_owned(),
            path: path.to_owned(),
            secure,
        }
    }

    fn header(jar: &GrantJar, url: &str) -> Option<String> {
        jar.header_for(&Url::parse(url).unwrap())
            .map(|v| v.to_str().unwrap().to_owned())
    }

    #[test]
    fn a_link_grant_reaches_every_connection_under_its_link_only() {
        let jar = GrantJar::new();
        jar.replace_all([cookie(GRANT_COOKIE, "browsish.example.com", "/i/tok.en.sig", true)]);
        let sent = Some("browsish_grant=browsish_grant-value".to_owned());
        for url in [
            "wss://browsish.example.com/i/tok.en.sig/ws",
            "wss://browsish.example.com/i/tok.en.sig/ws/surface?tab=3",
            "wss://browsish.example.com/i/tok.en.sig/_browsish/exit-node/ws",
            "https://browsish.example.com/i/tok.en.sig/api/extensions",
            "https://browsish.example.com/i/tok.en.sig",
        ] {
            assert_eq!(header(&jar, url), sent, "{url}");
        }
        for url in [
            "wss://browsish.example.com/i/tok.en.sigX/ws",
            "wss://browsish.example.com/i/other/ws",
            "https://browsish.example.com/",
            "wss://evil.example.com/i/tok.en.sig/ws",
            "wss://sub.browsish.example.com/i/tok.en.sig/ws",
            "ws://browsish.example.com/i/tok.en.sig/ws",
        ] {
            assert_eq!(header(&jar, url), None, "{url}");
        }
    }

    #[test]
    fn only_link_grants_are_mirrored() {
        let jar = GrantJar::new();
        jar.replace_all([
            cookie("bouncer_session", "browsish.example.com", "/", true),
            cookie("other", "browsish.example.com", "/i/tok", true),
            cookie(GRANT_COOKIE, "browsish.example.com", "/", true),
            cookie(GRANT_COOKIE, ".browsish.example.com", "/i/tok", true),
        ]);
        assert_eq!(
            header(&jar, "https://browsish.example.com/i/tok/ws"),
            Some("browsish_grant=browsish_grant-value".to_owned())
        );
        assert_eq!(header(&jar, "https://browsish.example.com/favicon.ico"), None);
    }

    #[test]
    fn replacing_drops_grants_the_web_view_no_longer_holds() {
        let jar = GrantJar::new();
        jar.replace_all([cookie(GRANT_COOKIE, "example.com", "/i/tok", true)]);
        jar.replace_all([]);
        assert_eq!(header(&jar, "wss://example.com/i/tok/ws"), None);
    }
}
