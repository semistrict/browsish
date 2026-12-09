//! Tab links: capability links limited to one tab (see deploy/cloudflare/src/capability_link.ts).
//!
//! The edge marks a tab link's requests with `x-browsish-tab: <boot id>.<tab id>` (the boot id
//! comes from `/api/tabs`) and lets through only what one tab needs: the page, its stream and
//! its media. Tab ids restart at 1 with every browser start and tabs do not survive one, so the
//! boot id makes the key name one tab for good: after a restart, or once the tab closes, the
//! link reaches nothing.
//!
//! A tab link's viewer sees its tab only. It never gets the tab list, other tabs, extension
//! surfaces or any `/api/*` route, and it leaves the browser as its own viewers have it: it
//! never moves the active tab, never resizes the tab (it watches at the browser's size) and
//! never sets the browser's media hints. While watched, the tab keeps rendering even when the
//! browser shows another one.
//!
//! A read/write tab link drives its tab on web pages only: it navigates to http(s) and
//! about:blank, its input is dropped while the tab shows anything else (chrome://, file://),
//! and tabs the page opens while it is watched stay in the background (see `targets.rs`).
//!
//! The Share buttons lock a tab link to the registrable domain its tab showed (`x-browsish-site`,
//! see [`site_of`]) unless asked not to. A locked link reaches its tab only while the tab shows a
//! page of that site: elsewhere the page is withheld from its viewers (they get `PageWithheld`
//! and nothing of the page, see `PageScope`), their input is dropped, and the only way they can
//! move the tab is back. They navigate within the site only.

use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::{Request as AxumRequest, State};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::Next;
use axum::response::IntoResponse;
use bvs_producer_chromium::{ChromiumSession, ClientKnownResources, PageScope, SubscriberFilter};
use bvs_proto::{ClientMessage, NavActionKind, ServerMessage, decode_client_message, encode_server_message};
use serde_json::json;
use tokio::sync::mpsc;

use crate::{AppState, SessionExit, broadcast_collab_for_tab, hello_ack, is_self_nested, normalize_url};

pub(crate) const TAB_HEADER: &str = "x-browsish-tab";
pub(crate) const SITE_HEADER: &str = "x-browsish-site";
pub(crate) const WS_CLOSE_TAB_CLOSED: u16 = 4012;
pub(crate) const WS_CLOSE_TAB_CLOSED_REASON: &str = "browsish:tab-closed";

/// Names this browser start; see the module docs.
pub(crate) fn new_boot_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!("{:016x}", nanos as u64)
}

/// What a request may reach.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TabScope {
    /// The whole browser: not a tab link.
    Browser,
    /// One open tab of this browser start (it may have closed since).
    Tab(u32),
    /// A tab of an earlier browser start, or a key that names no tab.
    Gone,
}

/// The tab a request is limited to, from the edge's `x-browsish-tab` header.
pub(crate) fn tab_scope(headers: &HeaderMap, boot_id: &str) -> TabScope {
    let Some(key) = headers.get(TAB_HEADER) else {
        return TabScope::Browser;
    };
    let Some((boot, tab)) = key.to_str().ok().and_then(|k| k.split_once('.')) else {
        return TabScope::Gone;
    };
    match tab.parse::<u32>() {
        Ok(tab_id) if boot == boot_id && tab_id != 0 => TabScope::Tab(tab_id),
        _ => TabScope::Gone,
    }
}

/// The site a web page belongs to: its host's registrable domain under the Public Suffix List,
/// private suffixes included (so `a.herokuapp.com` and `b.herokuapp.com` are sites of their own),
/// or the host itself when it has none (an IP address, `localhost`, a bare public suffix). None
/// for anything but an http(s) page.
pub(crate) fn site_of(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    Some(match parsed.host()? {
        url::Host::Domain(host) => {
            let host = host.trim_end_matches('.');
            psl::domain_str(host).unwrap_or(host).to_owned()
        }
        url::Host::Ipv4(ip) => ip.to_string(),
        url::Host::Ipv6(ip) => format!("[{ip}]"),
    })
}

/// The site a tab link is locked to, from the edge's `x-browsish-site` header.
#[derive(Debug, Clone)]
pub(crate) struct SiteLock(Arc<str>);

impl SiteLock {
    /// None for an unlocked link. A header that does not read as text locks the link to no site.
    pub(crate) fn from_headers(headers: &HeaderMap) -> Option<Self> {
        let value = headers.get(SITE_HEADER)?;
        Some(Self(value.to_str().unwrap_or_default().into()))
    }

    pub(crate) fn admits(&self, url: &str) -> bool {
        !self.0.is_empty() && site_of(url).is_some_and(|site| *site == *self.0)
    }

    pub(crate) fn scope(&self) -> PageScope {
        let lock = self.clone();
        Arc::new(move |url: &str| lock.admits(url))
    }
}

/// Whether a tab link (locked to `site`, if any) reaches the page at `url`: drives it, and sees it.
fn reaches(site: Option<&SiteLock>, url: &str) -> bool {
    is_web_url(url) && site.is_none_or(|site| site.admits(url))
}

/// Refuses a tab link's requests to anything browser-wide: every `/api/*` route and the
/// extension surfaces. The edge already lets through only what one tab needs; this keeps the
/// container from depending on it.
pub(crate) async fn guard_middleware(
    State(state): State<Arc<AppState>>,
    req: AxumRequest,
    next: Next,
) -> axum::response::Response {
    let path = req.uri().path();
    if (path.starts_with("/api/")
        || path.starts_with("/ws/")
        || path == "/devtools"
        || path.starts_with("/devtools/"))
        && tab_scope(req.headers(), &state.boot_id) != TabScope::Browser
    {
        return (StatusCode::FORBIDDEN, "a tab link shows its tab only").into_response();
    }
    next.run(req).await
}

/// Whether a read/write tab link may drive a tab showing `url`: a web page, not the browser's
/// own pages or local files.
fn is_web_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    lower.starts_with("https://") || lower.starts_with("http://") || lower == "about:blank"
}

/// Tab link viewers per tab: while a tab has any, it keeps rendering in the background; while
/// it has read/write ones, tabs it opens do not take the browser's focus.
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct Watchers {
    pub(crate) viewers: usize,
    pub(crate) writers: usize,
}

/// One tab link viewer counted on its tab for as long as it lives.
struct Watch {
    state: Arc<AppState>,
    tab_id: u32,
    writer: bool,
}

impl Watch {
    fn start(state: &Arc<AppState>, tab_id: u32, writer: bool) -> Self {
        let first = {
            let mut pool = state.tab_pool.lock().unwrap();
            let w = pool.tab_link_watchers.entry(tab_id).or_default();
            w.viewers += 1;
            w.writers += usize::from(writer);
            w.viewers == 1
        };
        if first {
            keep_tab_visible(state, tab_id, true);
        }
        Self {
            state: Arc::clone(state),
            tab_id,
            writer,
        }
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        let last = {
            let mut pool = self.state.tab_pool.lock().unwrap();
            let Some(w) = pool.tab_link_watchers.get_mut(&self.tab_id) else {
                return;
            };
            w.viewers -= 1;
            w.writers -= usize::from(self.writer);
            let last = w.viewers == 0;
            if last {
                pool.tab_link_watchers.remove(&self.tab_id);
            }
            last
        };
        if last {
            keep_tab_visible(&self.state, self.tab_id, false);
        }
    }
}

fn keep_tab_visible(state: &AppState, tab_id: u32, keep: bool) {
    if state.chrome_bridge.has_chrome_host() {
        state.chrome_bridge.send_fire_and_forget(json!({
            "cmd": "keep_tab_visible",
            "tab_id": tab_id,
            "keep": keep,
        }));
    }
}

/// Drives a tab link's viewer of `tab_id` (0 for a tab that is gone), locked to `site` if any,
/// until it disconnects or the tab closes.
#[allow(clippy::too_many_arguments)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn drive_tab_session(
    session_id: &str,
    mut inbound_rx: mpsc::Receiver<Vec<u8>>,
    out_tx: mpsc::Sender<Vec<u8>>,
    state: Arc<AppState>,
    tab_id: u32,
    site: Option<SiteLock>,
    read_only: bool,
    media_split: bool,
    viewer_name: Option<String>,
    viewer_avatar: Option<serde_json::Value>,
) -> SessionExit {
    if out_tx
        .send(encode_server_message(&hello_ack(session_id)))
        .await
        .is_err()
    {
        return SessionExit::Normal;
    }
    // Subscribe before looking the tab up, so a close in between is not missed.
    let mut tab_list_rx = state.tab_list_watch.subscribe();
    let Some((_, session)) = tab_session(&state, tab_id) else {
        return SessionExit::TabClosed;
    };
    let sub_filter = if media_split {
        SubscriberFilter::UiOnly
    } else {
        SubscriberFilter::All
    };
    let known = Arc::new(Mutex::new(ClientKnownResources::default()));
    let mut watching: Option<(Watch, u64)> = None;
    let mut last_tab_list: Vec<u8> = Vec::new();
    let peer = state.multiplayer.join_with_avatar(
        out_tx.clone(),
        read_only,
        Some(tab_id),
        viewer_name.as_deref(),
        viewer_avatar,
    );
    let peer_id = peer.peer_id;
    let client_id = u64::from(peer_id);

    let site = site.as_ref();
    let send_tab_list = |last: &mut Vec<u8>| {
        let mut msg = state.tab_pool.lock().unwrap().single_tab_list_message(tab_id);
        // A page withheld from the viewer stays nameless too.
        if let (Some(site), ServerMessage::TabList { tabs, .. }) = (site, &mut msg) {
            for tab in tabs.iter_mut().filter(|t| !site.admits(&t.url)) {
                tab.url.clear();
                tab.title.clear();
                tab.favicon_url.clear();
            }
        }
        let bytes = encode_server_message(&msg);
        if bytes != *last {
            *last = bytes.clone();
            let _ = out_tx.try_send(bytes);
        }
    };

    let exit = loop {
        tokio::select! {
            changed = tab_list_rx.changed() => {
                if changed.is_err() {
                    break SessionExit::Normal;
                }
                if tab_session(&state, tab_id).is_none_or(|(_, s)| !Arc::ptr_eq(&s, &session)) {
                    break SessionExit::TabClosed;
                }
                if watching.is_some() {
                    send_tab_list(&mut last_tab_list);
                }
            }
            incoming = inbound_rx.recv() => {
                let Some(data) = incoming else {
                    break SessionExit::Normal;
                };
                let msg = match decode_client_message(&data) {
                    Ok(msg) => msg,
                    Err(err) => {
                        tracing::warn!(%session_id, %err, "invalid BVS client message");
                        continue;
                    }
                };
                let can_control = state.multiplayer.can_control(peer_id);
                match msg {
                    ClientMessage::ClientHello { viewport_w, viewport_h, dpr, client_name } => {
                        if is_self_nested(&state, &client_name).await {
                            tracing::warn!(%session_id, "rejecting self-nested browsish client");
                            break SessionExit::SelfNested;
                        }
                        let envelope = state.multiplayer.set_viewport(
                            peer_id,
                            viewport_w,
                            viewport_h,
                            dpr,
                            Some(tab_id),
                        );
                        if can_control && is_web_url(&session.meta_snapshot().url) {
                            session.handle_client_message_from(
                                client_id,
                                ClientMessage::ViewportResize {
                                    viewport_w: envelope.0,
                                    viewport_h: envelope.1,
                                    dpr: envelope.2,
                                },
                            );
                        }
                        if watching.is_none() {
                            tracing::info!(%session_id, tab_id, read_only, peer_id, "attaching tab link viewer");
                            send_tab_list(&mut last_tab_list);
                            let watch = Watch::start(&state, tab_id, !read_only);
                            let sub_id = session.attach_client(
                                client_id,
                                out_tx.clone(),
                                Arc::clone(&known),
                                sub_filter,
                                site.map(SiteLock::scope),
                            );
                            watching = Some((watch, sub_id));
                            if reaches(site, &session.meta_snapshot().url) {
                                broadcast_collab_for_tab(&state, tab_id);
                            }
                        }
                    }
                    ClientMessage::ViewportResize { viewport_w, viewport_h, dpr } => {
                        let envelope = state.multiplayer.set_viewport(
                            peer_id,
                            viewport_w,
                            viewport_h,
                            dpr,
                            Some(tab_id),
                        );
                        if can_control && is_web_url(&session.meta_snapshot().url) {
                            session.handle_client_message_from(
                                client_id,
                                ClientMessage::ViewportResize {
                                    viewport_w: envelope.0,
                                    viewport_h: envelope.1,
                                    dpr: envelope.2,
                                },
                            );
                        }
                    }
                    ClientMessage::PresenceUpdate { name, cursor_visible } => {
                        state.multiplayer.update_presence(peer_id, &name, cursor_visible);
                    }
                    ClientMessage::MultiplayerScroll { scroll_y } => {
                        if let Some((vp_h, content_h)) = session.rendered_scene_metrics() {
                            state
                                .multiplayer
                                .observe_scene_metrics(tab_id, vp_h, content_h);
                        }
                        if let Some(envelope) =
                            state.multiplayer.set_scroll(peer_id, scroll_y, Some(tab_id))
                            && can_control
                            && is_web_url(&session.meta_snapshot().url)
                        {
                            session.handle_client_message_from(
                                client_id,
                                ClientMessage::ViewportResize {
                                    viewport_w: envelope.0,
                                    viewport_h: envelope.1,
                                    dpr: envelope.2,
                                },
                            );
                        }
                    }
                    ClientMessage::CollabAction { payload_json } => {
                        if reaches(site, &session.meta_snapshot().url)
                            && let Some(author) = state.multiplayer.peer_identity(peer_id)
                            && let Some((tid, _)) = state.collab.apply_action(
                                &author,
                                Some(tab_id),
                                tab_id,
                                &payload_json,
                            )
                        {
                            broadcast_collab_for_tab(&state, tid);
                        }
                    }
                    _ if !can_control => {}
                    // The browser's own viewers set the tabs and the media hints.
                    ClientMessage::TabCreate { .. }
                    | ClientMessage::TabSelect { .. }
                    | ClientMessage::TabClose { .. }
                    | ClientMessage::MediaFeedback { .. } => {}
                    ClientMessage::Navigate { url } => {
                        let url = normalize_url(&url);
                        if reaches(site, &url) {
                            state.activity.record_input();
                            session.handle_client_message_from(client_id, ClientMessage::Navigate { url });
                        }
                    }
                    ClientMessage::PointerEvent { seq, kind, button, x, y, modifiers } => {
                        state.multiplayer.update_pointer(peer_id, kind, button, x, y);
                        if reaches(site, &session.meta_snapshot().url) {
                            state.activity.record_input();
                            session.handle_client_message_from(
                                client_id,
                                ClientMessage::PointerEvent { seq, kind, button, x, y, modifiers },
                            );
                        }
                    }
                    ClientMessage::KeyEvent { seq, kind, modifiers, code, key, text } => {
                        if kind == bvs_proto::KeyKind::Down && state.multiplayer.note_typing(peer_id) {
                            crate::multiplayer::schedule_typing_expiry(Arc::clone(&state.multiplayer));
                        }
                        if reaches(site, &session.meta_snapshot().url) {
                            state.activity.record_input();
                            session.handle_client_message_from(
                                client_id,
                                ClientMessage::KeyEvent { seq, kind, modifiers, code, key, text },
                            );
                        }
                    }
                    ClientMessage::ClipboardPaste { text } => {
                        if !text.is_empty() && state.multiplayer.note_typing(peer_id) {
                            crate::multiplayer::schedule_typing_expiry(Arc::clone(&state.multiplayer));
                        }
                        if reaches(site, &session.meta_snapshot().url) {
                            state.activity.record_input();
                            session.handle_client_message_from(
                                client_id,
                                ClientMessage::ClipboardPaste { text },
                            );
                        }
                    }
                    // Out of its site, a locked link can still step back.
                    ClientMessage::NavAction { action: NavActionKind::Back }
                        if site.is_some() && is_web_url(&session.meta_snapshot().url) =>
                    {
                        state.activity.record_input();
                        session.handle_client_message_from(
                            client_id,
                            ClientMessage::NavAction { action: NavActionKind::Back },
                        );
                    }
                    other => {
                        if reaches(site, &session.meta_snapshot().url) {
                            if other.is_user_input() {
                                state.activity.record_input();
                            }
                            session.handle_client_message_from(client_id, other);
                        }
                    }
                }
            }
        }
    };

    if let Some((_watch, sub_id)) = watching {
        session.release_client_input(client_id);
        session.detach_if(sub_id);
    }
    let left = state.multiplayer.leave(peer_id, Some(tab_id));
    for (tid, frame) in state.collab.clear_peer_typing(peer_id) {
        state.multiplayer.broadcast_to_tab(tid, &frame);
    }
    if left.was_seated && state.multiplayer.active_seat_count() > 0 {
        let (w, h, dpr) = left.envelope_viewport;
        session.handle_client_message(ClientMessage::ViewportResize {
            viewport_w: w,
            viewport_h: h,
            dpr,
        });
    }
    exit
}

/// The session of `tab_id` while it is an open browser tab.
pub(crate) fn tab_session(state: &AppState, tab_id: u32) -> Option<(u32, Arc<ChromiumSession>)> {
    let pool = state.tab_pool.lock().unwrap();
    pool.is_page_tab(tab_id)
        .then(|| pool.session_by_id(tab_id).map(|s| (tab_id, s)))
        .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(key: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(TAB_HEADER, key.parse().unwrap());
        h
    }

    #[test]
    fn a_tab_key_reaches_its_tab_only_during_its_browser_start() {
        let boot = "00000000000000ab";
        assert_eq!(tab_scope(&HeaderMap::new(), boot), TabScope::Browser);
        assert_eq!(tab_scope(&headers(&format!("{boot}.3")), boot), TabScope::Tab(3));
        assert_eq!(tab_scope(&headers("00000000000000cd.3"), boot), TabScope::Gone);
        for bad in ["", "3", "00000000000000ab.", "00000000000000ab.0", "00000000000000ab.x"] {
            assert_eq!(tab_scope(&headers(bad), boot), TabScope::Gone, "{bad:?}");
        }
    }

    #[test]
    fn boot_ids_are_hex_and_differ_between_starts() {
        let first = new_boot_id();
        std::thread::sleep(std::time::Duration::from_millis(1));
        assert_eq!(first.len(), 16);
        assert!(first.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_ne!(first, new_boot_id());
    }

    #[test]
    fn a_site_is_a_registrable_domain_under_the_whole_public_suffix_list() {
        for (url, site) in [
            ("https://github.com/semistrict", "github.com"),
            ("https://gist.github.com/x", "github.com"),
            ("http://WWW.Example.CO.UK./path", "example.co.uk"),
            ("https://my-app.herokuapp.com/", "my-app.herokuapp.com"),
            ("https://someone.github.io/page", "someone.github.io"),
            ("https://herokuapp.com/", "herokuapp.com"),
            ("http://localhost:8080/x", "localhost"),
            ("http://192.168.1.10/", "192.168.1.10"),
            ("http://[::1]:3000/", "[::1]"),
            ("https://bücher.example/", "xn--bcher-kva.example"),
        ] {
            assert_eq!(site_of(url).as_deref(), Some(site), "{url}");
        }
        for url in ["about:blank", "chrome://settings", "file:///etc/hosts", "data:text/html,x", ""] {
            assert_eq!(site_of(url), None, "{url:?}");
        }
    }

    #[test]
    fn a_locked_link_reaches_its_site_only() {
        let mut h = HeaderMap::new();
        assert!(SiteLock::from_headers(&h).is_none());
        h.insert(SITE_HEADER, "github.com".parse().unwrap());
        let lock = SiteLock::from_headers(&h).unwrap();
        for url in ["https://github.com/", "http://api.github.com/x", "https://gist.github.com/"] {
            assert!(reaches(Some(&lock), url), "{url}");
            assert!((lock.scope())(url), "{url}");
        }
        for url in [
            "https://github.io/",
            "https://evilgithub.com/",
            "https://github.com.evil.com/",
            "about:blank",
            "chrome://settings",
        ] {
            assert!(!reaches(Some(&lock), url), "{url}");
        }
        assert!(reaches(None, "https://anywhere.example/"));

        // A header that does not read as text locks the link to nothing.
        h.insert(SITE_HEADER, axum::http::HeaderValue::from_bytes(b"gith\xffub.com").unwrap());
        let garbled = SiteLock::from_headers(&h).unwrap();
        assert!(!garbled.admits("https://github.com/"));
    }

    #[test]
    fn a_writer_drives_web_pages_only() {
        for url in ["https://example.com/", "http://localhost:8080/x", "about:blank", "HTTPS://A.B"] {
            assert!(is_web_url(url), "{url}");
        }
        for url in [
            "chrome://settings",
            "chrome://extensions",
            "chrome-extension://abc/popup.html",
            "file:///etc/passwd",
            "devtools://devtools/bundled/inspector.html",
            "view-source:https://example.com",
            "javascript:alert(1)",
            "data:text/html,hi",
            "about:settings",
        ] {
            assert!(!is_web_url(url), "{url}");
        }
    }
}
