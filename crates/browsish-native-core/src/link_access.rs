//! This machine's access to cloud browsers, as the app's web view holds it: a cookie for each
//! capability link it opened, and the sign-in cookie for the owner's own browser at `/b/`.
//!
//! Opening a capability link (`/i/<token>/`) in time makes the device a device of the link, with
//! an access token and a device grant (a refresh token) in cookies; see
//! deploy/cloudflare/src/device_grants.ts. The web view holds both, and its page refreshes the
//! access token before it runs out. The app's own connections to the link (the Metal view's
//! WebSocket, extension surfaces and API calls, the exit node, the device bridge) send the access
//! cookie, so they are the web view's device too. They never send the grant. Refreshing it would
//! replace it, the web view would keep the spent one, and its next refresh would revoke the
//! device.
//!
//! The owner's browser (`/b/`) has no token in its address: the Worker admits it by the Bouncer
//! session cookie alone. The app's connections to `/b/` send that cookie too. It is safe to copy
//! where the grant is not: only a page load renews the session, and the app loads no pages.
//!
//! Only these cookies are mirrored. A link's go only to that link and the session only to `/b/`:
//! the app's other requests, like favicons a remote page picks, carry no cookies at all.
//! `macos::cookie_mirror` keeps [`JAR`] in step with the web view's cookie store.

use std::sync::{OnceLock, RwLock};
use std::time::Duration;

use tokio::sync::watch;
use tokio_tungstenite::tungstenite::http::header::COOKIE;
use tokio_tungstenite::tungstenite::http::{HeaderValue, Request};
use url::Url;

/// The access cookie's name, as the Worker sets it.
pub const ACCESS_COOKIE: &str = "browsish_access";

/// Where the Worker serves the signed-in owner's own browser.
pub const OWNER_BROWSER_PATH: &str = "/b/";

/// The cookies that say who is signed in, without the `__Host-` or `__Secure-` that
/// `@bouncer/client` puts before them on https. An admin viewing as someone else holds both.
const SESSION_COOKIES: [&str; 2] = ["bouncer_session", "bouncer_impersonation"];

/// The access cookies mirrored from the web view.
pub static JAR: AccessJar = AccessJar::new();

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
    /// Whether the cookie opens a browser, as opposed to anything else the web view holds.
    fn opens_browsers(&self) -> bool {
        self.is_session() || (self.name == ACCESS_COOKIE && self.path.starts_with("/i/"))
    }

    fn is_session(&self) -> bool {
        let name = self.name.as_str();
        let bare = name
            .strip_prefix("__Host-")
            .or_else(|| name.strip_prefix("__Secure-"))
            .unwrap_or(name);
        SESSION_COOKIES.contains(&bare)
    }

    fn applies_to(&self, url: &Url) -> bool {
        // The session's own path is the whole site; the app sends it to the owner's browser only.
        if self.is_session() && !url.path().starts_with(OWNER_BROWSER_PATH) {
            return false;
        }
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

pub struct AccessJar {
    cookies: RwLock<Vec<StoredCookie>>,
}

impl AccessJar {
    pub const fn new() -> Self {
        Self {
            cookies: RwLock::new(Vec::new()),
        }
    }

    /// Replaces the jar with the cookies that open browsers among the web view's `cookies`.
    pub fn replace_all(&self, cookies: impl IntoIterator<Item = StoredCookie>) {
        let access = cookies
            .into_iter()
            .filter(StoredCookie::opens_browsers)
            .collect();
        *self.cookies.write().unwrap_or_else(|e| e.into_inner()) = access;
        mirrored_tx().send_replace(Mirror::Loaded);
        changes_tx().send_replace(());
    }

    /// The Cookie header that opens `url`'s browser, if this machine holds one.
    pub fn header_for(&self, url: &Url) -> Option<HeaderValue> {
        let cookies = self.cookies.read().unwrap_or_else(|e| e.into_inner());
        let header = cookies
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
/// out before would miss its link's access token and be refused.
pub async fn mirrored() {
    let mut rx = mirrored_tx().subscribe();
    let _ = tokio::time::timeout(FIRST_MIRROR_WAIT, rx.wait_for(|s| *s != Mirror::Pending)).await;
}

fn changes_tx() -> &'static watch::Sender<()> {
    static TX: OnceLock<watch::Sender<()>> = OnceLock::new();
    TX.get_or_init(|| watch::channel(()).0)
}

/// The Cookie header this machine sends to `url`'s browser.
pub fn access_for(url: &str) -> Option<HeaderValue> {
    Url::parse(url).ok().and_then(|u| JAR.header_for(&u))
}

/// Waits until this machine holds other access to `url`'s browser than `sent`, which was refused;
/// false if `limit` passes first. The web view's page renews what ran out, and the cookies of a
/// page that just loaded may reach the jar a moment after its view connects.
pub async fn renewed(url: &str, sent: Option<&HeaderValue>, limit: Duration) -> bool {
    let mut changes = changes_tx().subscribe();
    let renewal = async {
        loop {
            let held = access_for(url);
            if held.is_some() && held.as_ref() != sent {
                return;
            }
            // The sender is a static: it is never dropped.
            let _ = changes.changed().await;
        }
    };
    tokio::time::timeout(limit, renewal).await.is_ok()
}

/// Adds this machine's access to the request's browser to a WebSocket handshake.
pub fn attach_to(request: &mut Request<()>) {
    let Ok(url) = Url::parse(&request.uri().to_string()) else {
        return;
    };
    if let Some(value) = JAR.header_for(&url) {
        request.headers_mut().insert(COOKIE, value);
    }
}

/// Adds this machine's access to `url`'s browser to an HTTP request.
pub fn attach_to_http(request: reqwest::RequestBuilder, url: &str) -> reqwest::RequestBuilder {
    match access_for(url) {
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

    fn header(jar: &AccessJar, url: &str) -> Option<String> {
        jar.header_for(&Url::parse(url).unwrap())
            .map(|v| v.to_str().unwrap().to_owned())
    }

    #[test]
    fn a_link_access_token_reaches_every_connection_under_its_link_only() {
        let jar = AccessJar::new();
        jar.replace_all([cookie(ACCESS_COOKIE, "browsish.example.com", "/i/tok.en.sig", true)]);
        let sent = Some("browsish_access=browsish_access-value".to_owned());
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
    fn only_link_access_cookies_are_mirrored_never_the_grant() {
        let jar = AccessJar::new();
        jar.replace_all([
            cookie("other", "browsish.example.com", "/i/tok", true),
            cookie("browsish_grant", "browsish.example.com", "/i/tok", true),
            cookie(ACCESS_COOKIE, "browsish.example.com", "/", true),
            cookie(ACCESS_COOKIE, ".browsish.example.com", "/i/tok", true),
        ]);
        assert_eq!(
            header(&jar, "https://browsish.example.com/i/tok/ws"),
            Some("browsish_access=browsish_access-value".to_owned())
        );
        assert_eq!(header(&jar, "https://browsish.example.com/favicon.ico"), None);
    }

    #[test]
    fn replacing_drops_cookies_the_web_view_no_longer_holds() {
        let jar = AccessJar::new();
        jar.replace_all([cookie(ACCESS_COOKIE, "example.com", "/i/tok", true)]);
        jar.replace_all([]);
        assert_eq!(header(&jar, "wss://example.com/i/tok/ws"), None);
    }

    #[test]
    fn the_sign_in_reaches_the_owners_browser_and_nothing_else() {
        for (prefix, scheme) in [("__Host-", "https"), ("__Secure-", "https"), ("", "http")] {
            let secure = scheme == "https";
            let name = format!("{prefix}bouncer_session");
            let jar = AccessJar::new();
            jar.replace_all([cookie(&name, "browsish.example.com", "/", secure)]);
            let base = format!("{scheme}://browsish.example.com");
            for path in ["/b/ws?viewer_id=1", "/b/api/extensions", "/b/_browsish/bridge/ws"] {
                assert_eq!(
                    header(&jar, &format!("{base}{path}")),
                    Some(format!("{name}={name}-value")),
                    "{path}"
                );
            }
            for path in ["/", "/b", "/bx/ws", "/i/tok/ws", "/favicon.ico"] {
                assert_eq!(header(&jar, &format!("{base}{path}")), None, "{path}");
            }
            assert_eq!(header(&jar, &format!("{scheme}://evil.example.com/b/ws")), None);
        }
    }

    #[tokio::test]
    async fn refused_access_is_renewed_only_by_other_access_to_the_same_browser() {
        let url = "https://renewed.example.com/i/tok/ws";
        let access = |value: &str| StoredCookie {
            value: value.to_owned(),
            ..cookie(ACCESS_COOKIE, "renewed.example.com", "/i/tok", true)
        };
        let blink = Duration::from_millis(20);
        assert!(!renewed(url, None, blink).await, "nothing held");

        JAR.replace_all([access("old")]);
        assert!(renewed(url, None, blink).await, "arrived after the view connected");
        let sent = access_for(url);
        assert!(!renewed(url, sent.as_ref(), blink).await, "the same access again");

        let (is_renewed, ()) = tokio::join!(
            renewed(url, sent.as_ref(), Duration::from_secs(30)),
            async { JAR.replace_all([access("new")]) }
        );
        assert!(is_renewed);
    }
}
