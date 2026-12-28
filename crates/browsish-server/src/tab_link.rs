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
//! The Share buttons lock a tab link to the exact host its tab showed (`x-browsish-site`,
//! see [`site_of`]) unless asked not to. A locked link reaches its tab only while the tab shows a
//! page of that host: Chrome's `BrowsishSiteLock` NavigationThrottle cancels off-site main-frame
//! navigations, redirects, and popups before they commit, while owner-initiated navigations can
//! still move the tab elsewhere (withholding the page from locked viewers via `PageWithheld`).

use std::collections::{BTreeSet, HashSet};
use std::sync::{Arc, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::{Path as AxumPath, Request as AxumRequest, State};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::Next;
use axum::response::IntoResponse;
use bvs_producer_chromium::{ChromiumSession, PageScope};
use bvs_proto::{ClientMessage, NavActionKind, ServerMessage, decode_client_message, encode_server_message};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::{
    AppState, ClientTakes, SessionExit, TabEntry, broadcast_collab_for_tab, hello_ack, is_self_nested, json_resp,
    normalize_url, open_tab_session,
};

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

fn normalize_host(raw: &str) -> String {
    let trimmed = raw.trim_end_matches('.').to_ascii_lowercase();
    if let Some(rest) = trimmed.strip_prefix("www.")
        && rest.contains('.')
    {
        rest.to_owned()
    } else {
        trimmed
    }
}

/// The site a web page belongs to: its normalized exact host (lowercased ASCII/punycode, trailing
/// dots stripped, and a single leading `www.` stripped when another dot follows so `www.example.com`
/// and `example.com` match while `docs.google.com` and `mail.google.com` stay separate). None for
/// anything but an http(s) page. Mirrors `browsish::NormalizeSiteHost` in Chrome.
pub(crate) fn site_of(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    Some(match parsed.host()? {
        url::Host::Domain(host) => normalize_host(host),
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
        let normalized = value.to_str().map(normalize_host).unwrap_or_default();
        Some(Self(normalized.into()))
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
#[cfg(test)]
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

/// Dynamic allowlist of normalized exact hosts for a site-locked shared tab group.
/// Starts with the initial shared tab's host and grows live when the owner approves
/// sharing additional destinations with guests in the group.
#[derive(Debug, Clone)]
pub(crate) struct SharedSiteAllowlist {
    sites: Arc<RwLock<BTreeSet<String>>>,
}

impl SharedSiteAllowlist {
    pub(crate) fn new(initial_site: &str) -> Self {
        let mut set = BTreeSet::new();
        let norm = normalize_host(initial_site);
        if !norm.is_empty() {
            set.insert(norm);
        }
        Self {
            sites: Arc::new(RwLock::new(set)),
        }
    }

    pub(crate) fn admits(&self, url: &str) -> bool {
        let Some(host) = site_of(url) else {
            return false;
        };
        self.sites.read().unwrap().contains(&host)
    }

    pub(crate) fn contains_site(&self, site: &str) -> bool {
        self.sites.read().unwrap().contains(&normalize_host(site))
    }

    pub(crate) fn insert(&self, site: &str) -> bool {
        let norm = normalize_host(site);
        if norm.is_empty() {
            return false;
        }
        self.sites.write().unwrap().insert(norm)
    }

    pub(crate) fn snapshot(&self) -> Vec<String> {
        self.sites.read().unwrap().iter().cloned().collect()
    }

    pub(crate) fn first_site(&self) -> Option<String> {
        self.sites.read().unwrap().iter().next().cloned()
    }

    pub(crate) fn scope(&self) -> PageScope {
        let sites = Arc::clone(&self.sites);
        Arc::new(move |url: &str| {
            let Some(host) = site_of(url) else {
                return false;
            };
            sites.read().unwrap().contains(&host)
        })
    }
}

/// Pending owner confirmation asking whether a newly navigated off-site destination
/// on a shared tab should be added to the shared group's allowed sites.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ShareDestinationPrompt {
    pub(crate) id: String,
    pub(crate) group_id: u32,
    pub(crate) tab_id: u32,
    pub(crate) site: String,
    pub(crate) url: String,
    pub(crate) guest_count: usize,
}

impl ShareDestinationPrompt {
    pub(crate) fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "group_id": self.group_id,
            "tab_id": self.tab_id,
            "site": self.site,
            "url": self.url,
            "guest_count": self.guest_count,
        })
    }
}

/// A shared tab group: one or more browser tabs shared together under a common
/// dynamic site allowlist (or unlocked). Guests attached via any link to the group
/// can switch between all member tabs, read-only viewers can scroll/annotate/chat
/// at scale, and read/write guests can open new tabs inside the group without
/// escaping the group's allowed hosts.
#[derive(Debug, Clone)]
pub(crate) struct SharedTabGroup {
    pub(crate) id: u32,
    pub(crate) tab_ids: Vec<u32>,
    /// Dynamic allowlist when site-locked; `None` when unlocked.
    pub(crate) allowlist: Option<SharedSiteAllowlist>,
    /// Normalized hosts the owner explicitly chose not to share with guests.
    pub(crate) declined_sites: HashSet<String>,
    /// Active off-site destination prompt awaiting owner Yes/No, if any.
    pub(crate) pending_prompt: Option<ShareDestinationPrompt>,
    pub(crate) viewers: usize,
    pub(crate) writers: usize,
    pub(crate) locked_viewers: usize,
    pub(crate) locked_writers: usize,
}

impl SharedTabGroup {
    pub(crate) fn new(id: u32, initial_tab_id: u32, initial_site: Option<&str>) -> Self {
        Self {
            id,
            tab_ids: vec![initial_tab_id],
            allowlist: initial_site.map(SharedSiteAllowlist::new),
            declined_sites: HashSet::new(),
            pending_prompt: None,
            viewers: 0,
            writers: 0,
            locked_viewers: 0,
            locked_writers: 0,
        }
    }

    pub(crate) fn chrome_lock_sites(&self) -> Vec<String> {
        if self.locked_writers == 0 {
            return Vec::new();
        }
        self.allowlist
            .as_ref()
            .map(SharedSiteAllowlist::snapshot)
            .unwrap_or_default()
    }

    pub(crate) fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "tab_ids": self.tab_ids,
            "allowed_sites": self.allowlist.as_ref().map(SharedSiteAllowlist::snapshot),
            "declined_sites": self.declined_sites.iter().cloned().collect::<Vec<_>>(),
            "viewers": self.viewers,
            "writers": self.writers,
            "locked_viewers": self.locked_viewers,
            "locked_writers": self.locked_writers,
            "pending_prompt": self.pending_prompt.as_ref().map(ShareDestinationPrompt::to_json),
        })
    }
}

/// Whether a guest with `allowlist` (`None` = unlocked) can view/drive `url`.
fn reaches_allowlist(allowlist: Option<&SharedSiteAllowlist>, url: &str) -> bool {
    is_web_url(url) && allowlist.is_none_or(|al| al.admits(url))
}

/// Whether `tab_id` currently has an active Chrome-enforced site lock from a locked writer.
pub(crate) fn tab_has_site_lock(state: &AppState, tab_id: u32) -> bool {
    let pool = state.tab_pool.lock().unwrap();
    pool.group_for_tab(tab_id)
        .is_some_and(|g| g.locked_writers > 0 && g.allowlist.is_some())
}

/// Returns JSON snapshots of all active shared tab groups (for `/api/tab-groups` and `/api/events`).
pub(crate) fn shared_groups_json(state: &AppState) -> Vec<Value> {
    let pool = state.tab_pool.lock().unwrap();
    let mut groups: Vec<&SharedTabGroup> = pool.shared_groups.values().collect();
    groups.sort_by_key(|g| g.id);
    groups.into_iter().map(SharedTabGroup::to_json).collect()
}

pub(crate) fn emit_tab_groups_event(state: &AppState) {
    state.chrome_bridge.emit_event(json!({
        "type": "tab_groups.updated",
        "groups": shared_groups_json(state),
    }));
}

/// Inspects every site-locked shared group with attached locked guests and updates its
/// `pending_prompt` whenever a member tab is on an HTTP(S) host outside the group's
/// allowlist (and not previously declined by the owner). Emits `tab_groups.updated` on change.
pub(crate) fn reconcile_group_prompts(state: &AppState) {
    let changed = {
        let mut pool = state.tab_pool.lock().unwrap();
        let active_tab_id = pool.active_tab_id;
        let tab_urls: std::collections::HashMap<u32, String> = pool
            .tabs
            .iter()
            .filter(|t| t.kind == bvs_proto::TabKind::Tab)
            .map(|t| (t.tab_id, t.session.meta_snapshot().url))
            .collect();
        let mut any_changed = false;
        for group in pool.shared_groups.values_mut() {
            let next_prompt = (|| {
                let allowlist = group.allowlist.as_ref()?;
                if group.locked_viewers == 0 {
                    return None;
                }
                // Prefer the owner's active tab if it belongs to this group, then scan other members.
                let mut order: Vec<u32> = Vec::with_capacity(group.tab_ids.len());
                if group.tab_ids.contains(&active_tab_id) {
                    order.push(active_tab_id);
                }
                for &tid in &group.tab_ids {
                    if tid != active_tab_id {
                        order.push(tid);
                    }
                }
                for tid in order {
                    let Some(url) = tab_urls.get(&tid) else {
                        continue;
                    };
                    let Some(dest_site) = site_of(url) else {
                        continue;
                    };
                    if !allowlist.contains_site(&dest_site)
                        && !group.declined_sites.contains(&dest_site)
                    {
                        return Some(ShareDestinationPrompt {
                            id: format!("share-dest-{}-{}", group.id, dest_site),
                            group_id: group.id,
                            tab_id: tid,
                            site: dest_site,
                            url: url.clone(),
                            guest_count: group.locked_viewers,
                        });
                    }
                }
                None
            })();
            if group.pending_prompt != next_prompt {
                group.pending_prompt = next_prompt;
                any_changed = true;
            }
        }
        any_changed
    };
    if changed {
        emit_tab_groups_event(state);
    }
}

/// Resolves the group and dynamic allowlist for a media-stream request on a tab link.
pub(crate) fn media_target_for_tab_link(
    state: &AppState,
    root_tab_id: u32,
    requested_tab: Option<u32>,
    fallback_site: Option<&SiteLock>,
) -> Option<(u32, Arc<ChromiumSession>, Option<PageScope>)> {
    let pool = state.tab_pool.lock().unwrap();
    if let Some(group) = pool.group_for_root_or_tab(root_tab_id) {
        let tid = requested_tab
            .filter(|id| group.tab_ids.contains(id))
            .or_else(|| group.tab_ids.contains(&root_tab_id).then_some(root_tab_id))
            .or_else(|| group.tab_ids.first().copied())?;
        let sess = pool.session_by_id(tid)?;
        let scope = if fallback_site.is_some() {
            group
                .allowlist
                .as_ref()
                .map(SharedSiteAllowlist::scope)
                .or_else(|| fallback_site.map(SiteLock::scope))
        } else {
            None
        };
        return Some((tid, sess, scope));
    }
    let sess = pool
        .is_page_tab(root_tab_id)
        .then(|| pool.session_by_id(root_tab_id))
        .flatten()?;
    Some((root_tab_id, sess, fallback_site.map(SiteLock::scope)))
}

/// One viewer counted on its shared tab group for as long as it lives.
struct GroupWatch {
    state: Arc<AppState>,
    group_id: u32,
    writer: bool,
    locked: bool,
}

impl GroupWatch {
    async fn start(
        state: &Arc<AppState>,
        group_id: u32,
        writer: bool,
        locked: bool,
    ) -> Result<Self, String> {
        let (first_tabs, lock_syncs) = {
            let mut pool = state.tab_pool.lock().unwrap();
            let Some((first_tabs, tabs_to_lock, sites)) = (|| {
                let g = pool.shared_groups.get_mut(&group_id)?;
                let was_empty = g.viewers == 0;
                g.viewers += 1;
                g.writers += usize::from(writer);
                if locked {
                    g.locked_viewers += 1;
                    g.locked_writers += usize::from(writer);
                }
                let first_tabs = if was_empty {
                    g.tab_ids.clone()
                } else {
                    Vec::new()
                };
                // Always confirm with Chrome for every locked writer so concurrent
                // same-site writers never attach before Chrome acknowledges the lock.
                let tabs_to_lock = if locked && writer {
                    g.tab_ids.clone()
                } else {
                    Vec::new()
                };
                let sites = g.chrome_lock_sites();
                Some((first_tabs, tabs_to_lock, sites))
            })() else {
                return Err("shared tab group closed".to_owned());
            };
            let lock_syncs: Vec<(u32, Vec<String>, u64)> = tabs_to_lock
                .into_iter()
                .map(|tid| {
                    pool.site_lock_gen = pool.site_lock_gen.wrapping_add(1).max(1);
                    (tid, sites.clone(), pool.site_lock_gen)
                })
                .collect();
            (first_tabs, lock_syncs)
        };
        // Construct `GroupWatch` before any `.await` so rollback runs automatically
        // via `Drop` if `sync_tab_site_lock_await` fails or is cancelled.
        let watch = Self {
            state: Arc::clone(state),
            group_id,
            writer,
            locked,
        };
        for tid in first_tabs {
            keep_tab_visible(state, tid, true);
        }
        for (tid, sites, generation) in lock_syncs {
            sync_tab_site_lock_await(state, tid, sites, generation).await?;
        }
        reconcile_group_prompts(state);
        emit_tab_groups_event(state);
        Ok(watch)
    }
}

impl Drop for GroupWatch {
    fn drop(&mut self) {
        let (last_tabs, lock_syncs) = {
            let mut pool = self.state.tab_pool.lock().unwrap();
            let Some((last_tabs, tabs_to_sync, next_sites)) = (|| {
                let g = pool.shared_groups.get_mut(&self.group_id)?;
                let prev_sites = g.chrome_lock_sites();
                g.viewers = g.viewers.saturating_sub(1);
                g.writers = g.writers.saturating_sub(usize::from(self.writer));
                if self.locked {
                    g.locked_viewers = g.locked_viewers.saturating_sub(1);
                    g.locked_writers = g.locked_writers.saturating_sub(usize::from(self.writer));
                }
                let next_sites = g.chrome_lock_sites();
                let changed = next_sites != prev_sites;
                let last_tabs = if g.viewers == 0 {
                    g.tab_ids.clone()
                } else {
                    Vec::new()
                };
                let tabs_to_sync = if changed {
                    g.tab_ids.clone()
                } else {
                    Vec::new()
                };
                Some((last_tabs, tabs_to_sync, next_sites))
            })() else {
                return;
            };
            let lock_syncs: Vec<(u32, Vec<String>, u64)> = tabs_to_sync
                .into_iter()
                .map(|tid| {
                    pool.site_lock_gen = pool.site_lock_gen.wrapping_add(1).max(1);
                    (tid, next_sites.clone(), pool.site_lock_gen)
                })
                .collect();
            (last_tabs, lock_syncs)
        };
        for (tid, sites, generation) in lock_syncs {
            sync_tab_site_lock_fire_and_forget(&self.state, tid, sites, generation);
        }
        for tid in last_tabs {
            keep_tab_visible(&self.state, tid, false);
        }
        reconcile_group_prompts(&self.state);
        emit_tab_groups_event(&self.state);
    }
}

pub(crate) fn keep_tab_visible(state: &AppState, tab_id: u32, keep: bool) {
    if state.chrome_bridge.has_chrome_host() {
        state.chrome_bridge.send_fire_and_forget(json!({
            "cmd": "keep_tab_visible",
            "tab_id": tab_id,
            "keep": keep,
        }));
    }
}

async fn sync_tab_site_lock_await(
    state: &AppState,
    tab_id: u32,
    sites: Vec<String>,
    generation: u64,
) -> Result<(), String> {
    state
        .chrome_bridge
        .call_host(json!({
            "cmd": "set_tab_site_lock",
            "tab_id": tab_id,
            "sites": sites,
            "gen": generation,
        }))
        .await
        .map(|_| ())
}

pub(crate) fn sync_tab_site_lock_fire_and_forget(
    state: &AppState,
    tab_id: u32,
    sites: Vec<String>,
    generation: u64,
) {
    if state.chrome_bridge.has_chrome_host() {
        state.chrome_bridge.send_fire_and_forget(json!({
            "cmd": "set_tab_site_lock",
            "tab_id": tab_id,
            "sites": sites,
            "gen": generation,
        }));
    }
}

/// Adds a newly adopted Chrome tab (opened via `target="_blank"`, `window.open`, or
/// modifier-click) into its opener's shared tab group if the opener belongs to one.
/// Returns `true` if the opener's group currently has read/write guests (used by
/// `targets.rs` to keep guest-opened tabs from stealing the owner's active tab).
pub(crate) fn on_chrome_tab_adopted(
    state: &AppState,
    tab_id: u32,
    opener_tab_id: Option<u32>,
) -> bool {
    let Some(opener_id) = opener_tab_id else {
        return false;
    };
    let (opened_by_visitor, keep_visible, lock_sync) = {
        let mut pool = state.tab_pool.lock().unwrap();
        let Some(&group_id) = pool.tab_to_group.get(&opener_id) else {
            return false;
        };
        let Some((opened_by_visitor, keep_visible, sites)) = (|| {
            let g = pool.shared_groups.get_mut(&group_id)?;
            if !g.tab_ids.contains(&tab_id) {
                g.tab_ids.push(tab_id);
            }
            Some((g.writers > 0, g.viewers > 0, g.chrome_lock_sites()))
        })() else {
            return false;
        };
        pool.tab_to_group.insert(tab_id, group_id);
        pool.site_lock_gen = pool.site_lock_gen.wrapping_add(1).max(1);
        let generation = pool.site_lock_gen;
        (opened_by_visitor, keep_visible, Some((sites, generation)))
    };
    if keep_visible {
        keep_tab_visible(state, tab_id, true);
    }
    if let Some((sites, generation)) = lock_sync {
        sync_tab_site_lock_fire_and_forget(state, tab_id, sites, generation);
    }
    reconcile_group_prompts(state);
    emit_tab_groups_event(state);
    opened_by_visitor
}

/// Opens a brand-new tab directly inside `group_id`. When the group has locked writers,
/// arms Chrome's `BrowsishSiteLock` on the new tab before adding it to the group or
/// returning it (fail-closed).
pub(crate) async fn open_tab_in_group(
    state: &Arc<AppState>,
    group_id: u32,
    target_url: &str,
    activate_for_owner: bool,
) -> Result<(u32, Arc<ChromiumSession>), String> {
    let (vp, must_arm, lock_sites, keep_visible) = {
        let pool = state.tab_pool.lock().unwrap();
        let Some(g) = pool.shared_groups.get(&group_id) else {
            return Err("shared tab group not found".to_owned());
        };
        (
            pool.last_viewport,
            g.locked_writers > 0 && g.allowlist.is_some(),
            g.chrome_lock_sites(),
            g.viewers > 0,
        )
    };
    let (new_tab_id, session) = open_tab_session(state, target_url, vp.0, vp.1, vp.2)
        .await
        .map_err(|e| e.to_string())?;
    if must_arm {
        let generation = {
            let mut pool = state.tab_pool.lock().unwrap();
            pool.site_lock_gen = pool.site_lock_gen.wrapping_add(1).max(1);
            pool.site_lock_gen
        };
        if let Err(err) = sync_tab_site_lock_await(state, new_tab_id, lock_sites, generation).await {
            session.shutdown().await;
            return Err(format!("failed to arm Chrome site lock on new group tab: {err}"));
        }
    }
    let added = {
        let mut pool = state.tab_pool.lock().unwrap();
        if pool.shutting_down || !pool.shared_groups.contains_key(&group_id) {
            false
        } else {
            pool.tabs
                .push(TabEntry::tab(new_tab_id, Arc::clone(&session)));
            if activate_for_owner || pool.active_tab_id == 0 {
                pool.active_tab_id = new_tab_id;
            }
            if let Some(g) = pool.shared_groups.get_mut(&group_id)
                && !g.tab_ids.contains(&new_tab_id)
            {
                g.tab_ids.push(new_tab_id);
            }
            pool.tab_to_group.insert(new_tab_id, group_id);
            true
        }
    };
    if !added {
        session.shutdown().await;
        return Err("shared tab group closed while opening tab".to_owned());
    }
    if keep_visible {
        keep_tab_visible(state, new_tab_id, true);
    }
    if activate_for_owner {
        state.activate_chrome_tab(new_tab_id);
    }
    reconcile_group_prompts(state);
    emit_tab_groups_event(state);
    state.bump_tab_list();
    Ok((new_tab_id, session))
}

/// Owner HTTP routes for managing shared tab groups and answering off-site destination prompts.
/// All `/api/*` routes are automatically blocked for tab-link guests by `guard_middleware`.
pub(crate) async fn list_tab_groups_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    json_resp(StatusCode::OK, json!({ "groups": shared_groups_json(&state) }))
}

pub(crate) async fn ensure_tab_group_handler(
    State(state): State<Arc<AppState>>,
    body: String,
) -> impl IntoResponse {
    let Ok(parsed) = serde_json::from_str::<Value>(&body) else {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "invalid JSON body" }));
    };
    let Some(tab_id) = parsed
        .get("tab_id")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .filter(|&v| v > 0)
    else {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "missing tab_id" }));
    };
    let site = parsed
        .get("site")
        .and_then(Value::as_str)
        .map(normalize_host)
        .filter(|s| !s.is_empty());
    let group_json = {
        let mut pool = state.tab_pool.lock().unwrap();
        let Some(group_id) = pool.ensure_group_for_tab(tab_id, site.as_deref()) else {
            return json_resp(StatusCode::NOT_FOUND, json!({ "error": "tab not found" }));
        };
        pool.shared_groups.get(&group_id).map(SharedTabGroup::to_json)
    };
    reconcile_group_prompts(&state);
    emit_tab_groups_event(&state);
    json_resp(StatusCode::OK, json!({ "ok": true, "group": group_json }))
}

pub(crate) async fn decide_destination_handler(
    AxumPath(group_id): AxumPath<u32>,
    State(state): State<Arc<AppState>>,
    body: String,
) -> impl IntoResponse {
    let Ok(parsed) = serde_json::from_str::<Value>(&body) else {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "invalid JSON body" }));
    };
    let Some(raw_site) = parsed.get("site").and_then(Value::as_str) else {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "missing site" }));
    };
    let site = normalize_host(raw_site);
    if site.is_empty() {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "invalid site" }));
    }
    let Some(allow) = parsed.get("allow").and_then(Value::as_bool) else {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "missing allow boolean" }));
    };

    let (lock_syncs, sessions_to_refresh, group_json) = {
        let mut pool = state.tab_pool.lock().unwrap();
        let Some((tab_ids, sites_to_sync, sessions, group_json)) = (|| {
            let g = pool.shared_groups.get_mut(&group_id)?;
            if allow {
                g.declined_sites.remove(&site);
                if let Some(al) = &g.allowlist {
                    al.insert(&site);
                }
            } else {
                g.declined_sites.insert(site.clone());
            }
            if g.pending_prompt
                .as_ref()
                .is_some_and(|p| p.site == site)
            {
                g.pending_prompt = None;
            }
            let tab_ids = g.tab_ids.clone();
            let sites_to_sync = if allow && g.locked_writers > 0 && g.allowlist.is_some() {
                Some(g.chrome_lock_sites())
            } else {
                None
            };
            let group_json = g.to_json();
            Some((tab_ids, sites_to_sync, Vec::new(), group_json))
        })() else {
            return json_resp(StatusCode::NOT_FOUND, json!({ "error": "shared tab group not found" }));
        };
        let mut sessions = sessions;
        if allow {
            for &tid in &tab_ids {
                if let Some(s) = pool.session_by_id(tid) {
                    sessions.push(s);
                }
            }
        }
        let lock_syncs: Vec<(u32, Vec<String>, u64)> = if let Some(sites) = sites_to_sync {
            tab_ids
                .iter()
                .map(|&tid| {
                    pool.site_lock_gen = pool.site_lock_gen.wrapping_add(1).max(1);
                    (tid, sites.clone(), pool.site_lock_gen)
                })
                .collect()
        } else {
            Vec::new()
        };
        (lock_syncs, sessions, group_json)
    };

    for (tid, sites, generation) in lock_syncs {
        if let Err(err) = sync_tab_site_lock_await(&state, tid, sites, generation).await {
            tracing::warn!(tab_id = tid, %err, "failed to expand Chrome site lock after owner approval");
        }
    }
    for session in sessions_to_refresh {
        session.refresh_scopes();
    }
    reconcile_group_prompts(&state);
    emit_tab_groups_event(&state);
    state.bump_tab_list();
    json_resp(StatusCode::OK, json!({ "ok": true, "group": group_json }))
}

pub(crate) async fn add_group_tab_handler(
    AxumPath(group_id): AxumPath<u32>,
    State(state): State<Arc<AppState>>,
    body: String,
) -> impl IntoResponse {
    let parsed = if body.trim().is_empty() {
        json!({})
    } else {
        match serde_json::from_str::<Value>(&body) {
            Ok(v) => v,
            Err(_) => {
                return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "invalid JSON body" }));
            }
        }
    };

    // Either add an existing tab by `tab_id`, or open a new tab directly inside the group.
    if let Some(existing_tid) = parsed
        .get("tab_id")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .filter(|&v| v > 0)
    {
        let (keep_visible, lock_sync, group_json) = {
            let mut pool = state.tab_pool.lock().unwrap();
            if !pool.is_page_tab(existing_tid) {
                return json_resp(StatusCode::NOT_FOUND, json!({ "error": "tab not found" }));
            }
            if let Some(&old_gid) = pool.tab_to_group.get(&existing_tid)
                && old_gid != group_id
            {
                if let Some(old_g) = pool.shared_groups.get_mut(&old_gid) {
                    old_g.tab_ids.retain(|&id| id != existing_tid);
                }
            }
            let Some((keep_visible, sites, group_json)) = (|| {
                let g = pool.shared_groups.get_mut(&group_id)?;
                if !g.tab_ids.contains(&existing_tid) {
                    g.tab_ids.push(existing_tid);
                }
                Some((g.viewers > 0, g.chrome_lock_sites(), g.to_json()))
            })() else {
                return json_resp(StatusCode::NOT_FOUND, json!({ "error": "shared tab group not found" }));
            };
            pool.tab_to_group.insert(existing_tid, group_id);
            pool.site_lock_gen = pool.site_lock_gen.wrapping_add(1).max(1);
            let generation = pool.site_lock_gen;
            (keep_visible, Some((sites, generation)), group_json)
        };
        if keep_visible {
            keep_tab_visible(&state, existing_tid, true);
        }
        if let Some((sites, generation)) = lock_sync
            && !sites.is_empty()
            && let Err(err) = sync_tab_site_lock_await(&state, existing_tid, sites, generation).await
        {
            tracing::warn!(tab_id = existing_tid, %err, "failed to arm site lock on added group tab");
        }
        reconcile_group_prompts(&state);
        emit_tab_groups_event(&state);
        state.bump_tab_list();
        return json_resp(
            StatusCode::OK,
            json!({ "ok": true, "tab_id": existing_tid, "group": group_json }),
        );
    }

    let raw_url = parsed
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let target_url = if raw_url.is_empty() {
        default_new_tab_url_for_group(&state, group_id)
    } else {
        normalize_url(raw_url)
    };
    match open_tab_in_group(&state, group_id, &target_url, true).await {
        Ok((new_tab_id, _)) => {
            let group_json = state
                .tab_pool
                .lock()
                .unwrap()
                .shared_groups
                .get(&group_id)
                .map(SharedTabGroup::to_json);
            json_resp(
                StatusCode::CREATED,
                json!({ "ok": true, "tab_id": new_tab_id, "url": target_url, "group": group_json }),
            )
        }
        Err(err) => json_resp(StatusCode::BAD_GATEWAY, json!({ "error": err })),
    }
}

pub(crate) async fn remove_group_tab_handler(
    AxumPath((group_id, tab_id)): AxumPath<(u32, u32)>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let (removed, unlock_gen, group_json) = {
        let mut pool = state.tab_pool.lock().unwrap();
        let Some((removed, was_locked, group_json)) = (|| {
            let g = pool.shared_groups.get_mut(&group_id)?;
            let before = g.tab_ids.len();
            g.tab_ids.retain(|&id| id != tab_id);
            let removed = g.tab_ids.len() != before;
            let was_locked = g.locked_writers > 0;
            Some((removed, was_locked, g.to_json()))
        })() else {
            return json_resp(StatusCode::NOT_FOUND, json!({ "error": "shared tab group not found" }));
        };
        if removed {
            pool.tab_to_group.remove(&tab_id);
        }
        let unlock_gen = if removed && was_locked {
            pool.site_lock_gen = pool.site_lock_gen.wrapping_add(1).max(1);
            Some(pool.site_lock_gen)
        } else {
            None
        };
        (removed, unlock_gen, group_json)
    };
    if !removed {
        return json_resp(StatusCode::NOT_FOUND, json!({ "error": "tab not in group" }));
    }
    if let Some(generation) = unlock_gen {
        sync_tab_site_lock_fire_and_forget(&state, tab_id, Vec::new(), generation);
    }
    keep_tab_visible(&state, tab_id, false);
    reconcile_group_prompts(&state);
    emit_tab_groups_event(&state);
    state.bump_tab_list();
    json_resp(StatusCode::OK, json!({ "ok": true, "group": group_json }))
}

fn default_new_tab_url_for_group(state: &AppState, group_id: u32) -> String {
    let pool = state.tab_pool.lock().unwrap();
    if let Some(g) = pool.shared_groups.get(&group_id) {
        if let Some(al) = &g.allowlist {
            // Prefer the origin of a live tab in the group that's already on an allowed site
            // (preserving http:// + port for local/dev hosts as well as https://).
            for &tid in &g.tab_ids {
                if let Some(sess) = pool.session_by_id(tid) {
                    let cur = sess.meta_snapshot().url;
                    if al.admits(&cur)
                        && let Ok(parsed) = url::Url::parse(&cur)
                    {
                        return format!("{}/", parsed.origin().ascii_serialization());
                    }
                }
            }
            if let Some(first) = al.first_site() {
                return format!("https://{first}/");
            }
        }
    }
    "about:blank".to_owned()
}

/// Drives a tab-link viewer attached to the shared tab group rooted at `root_tab_id`,
/// locked to `site` if any, until it disconnects or every tab in the group closes.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn drive_tab_session(
    session_id: &str,
    mut inbound_rx: mpsc::Receiver<Vec<u8>>,
    out_tx: mpsc::Sender<Vec<u8>>,
    state: Arc<AppState>,
    root_tab_id: u32,
    site: Option<SiteLock>,
    read_only: bool,
    takes: ClientTakes,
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
    // A garbled/empty x-browsish-site header locks the link to no site: fail closed immediately.
    if let Some(ref lock) = site
        && lock.0.is_empty()
    {
        return SessionExit::Normal;
    }
    // Subscribe before looking the group/tab up, so a close in between is not missed.
    let mut tab_list_rx = state.tab_list_watch.subscribe();
    let Some((group_id, mut current_tab_id, mut session, group_allowlist)) = ({
        let mut pool = state.tab_pool.lock().unwrap();
        let initial_site = site.as_ref().map(|s| s.0.as_ref());
        let gid = pool.ensure_group_for_tab(root_tab_id, initial_site);
        gid.and_then(|gid| {
            let (tid, allowlist) = {
                let g = pool.shared_groups.get(&gid)?;
                let tid = if g.tab_ids.contains(&root_tab_id) {
                    root_tab_id
                } else {
                    *g.tab_ids.first()?
                };
                let allowlist = if site.is_some() {
                    g.allowlist.clone()
                } else {
                    None
                };
                (tid, allowlist)
            };
            let sess = pool.session_by_id(tid)?;
            Some((gid, tid, sess, allowlist))
        })
    }) else {
        return SessionExit::TabClosed;
    };

    let sub_filter = takes.filter();
    let known = takes.known_resources();
    let mut watching: Option<(GroupWatch, u64)> = None;
    let mut last_tab_list: Vec<u8> = Vec::new();
    let peer = state.multiplayer.join_with_avatar(
        out_tx.clone(),
        read_only,
        Some(current_tab_id),
        viewer_name.as_deref(),
        viewer_avatar,
    );
    let peer_id = peer.peer_id;
    let client_id = u64::from(peer_id);

    let send_tab_list = |last: &mut Vec<u8>, active_tid: u32| {
        let mut msg = state
            .tab_pool
            .lock()
            .unwrap()
            .group_tab_list_message(group_id, active_tid);
        // Pages outside the group's dynamic allowlist stay nameless too.
        if let (Some(al), ServerMessage::TabList { tabs, .. }) =
            (group_allowlist.as_ref(), &mut msg)
        {
            for tab in tabs.iter_mut().filter(|t| !al.admits(&t.url)) {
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

    let mut link = crate::bandwidth::ViewerLink::new(peer_id, &state);
    let exit = loop {
        link.watching(watching.as_ref().and_then(|_| {
            (group_allowlist.is_none() || reaches_allowlist(group_allowlist.as_ref(), &session.meta_snapshot().url))
                .then_some((current_tab_id, &session))
        }));
        tokio::select! {
            changed = tab_list_rx.changed() => {
                if changed.is_err() {
                    break SessionExit::Normal;
                }
                let next_member = {
                    let pool = state.tab_pool.lock().unwrap();
                    pool.shared_groups.get(&group_id).and_then(|g| {
                        if g.tab_ids.contains(&current_tab_id) {
                            pool.session_by_id(current_tab_id)
                                .map(|s| (current_tab_id, s))
                        } else {
                            g.tab_ids
                                .iter()
                                .find_map(|&tid| pool.session_by_id(tid).map(|s| (tid, s)))
                        }
                    })
                };
                let Some((next_tid, next_sess)) = next_member else {
                    break SessionExit::TabClosed;
                };
                if next_tid != current_tab_id || !Arc::ptr_eq(&next_sess, &session) {
                    if let Some((_, sub_id)) = watching.as_mut() {
                        session.release_client_input(client_id);
                        session.detach_if(*sub_id);
                        let new_sub = next_sess.attach_client(
                            client_id,
                            out_tx.clone(),
                            Arc::clone(&known),
                            sub_filter,
                            group_allowlist.as_ref().map(SharedSiteAllowlist::scope),
                        );
                        *sub_id = new_sub;
                    }
                    current_tab_id = next_tid;
                    session = next_sess;
                    state.multiplayer.set_tab(peer_id, current_tab_id);
                    if watching.is_some()
                        && reaches_allowlist(group_allowlist.as_ref(), &session.meta_snapshot().url)
                    {
                        broadcast_collab_for_tab(&state, current_tab_id);
                    }
                }
                if watching.is_some() {
                    send_tab_list(&mut last_tab_list, current_tab_id);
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
                        if watching.is_none() {
                            tracing::info!(
                                %session_id,
                                group_id,
                                tab_id = current_tab_id,
                                read_only,
                                peer_id,
                                "attaching shared tab group viewer"
                            );
                            let watch = match GroupWatch::start(
                                &state,
                                group_id,
                                !read_only,
                                group_allowlist.is_some(),
                            )
                            .await
                            {
                                Ok(watch) => watch,
                                Err(err) => {
                                    tracing::warn!(
                                        %session_id,
                                        group_id,
                                        tab_id = current_tab_id,
                                        %err,
                                        "refusing locked tab link: failed to arm Chrome site lock"
                                    );
                                    if tab_session(&state, current_tab_id)
                                        .is_none_or(|(_, s)| !Arc::ptr_eq(&s, &session))
                                    {
                                        break SessionExit::TabClosed;
                                    }
                                    break SessionExit::Normal;
                                }
                            };
                            send_tab_list(&mut last_tab_list, current_tab_id);
                            let sub_id = session.attach_client(
                                client_id,
                                out_tx.clone(),
                                Arc::clone(&known),
                                sub_filter,
                                group_allowlist.as_ref().map(SharedSiteAllowlist::scope),
                            );
                            watching = Some((watch, sub_id));
                            if reaches_allowlist(
                                group_allowlist.as_ref(),
                                &session.meta_snapshot().url,
                            ) {
                                broadcast_collab_for_tab(&state, current_tab_id);
                            }
                        }
                        let envelope = state.multiplayer.set_viewport(
                            peer_id,
                            viewport_w,
                            viewport_h,
                            dpr,
                            Some(current_tab_id),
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
                    // Reject every non-hello message until ClientHello completes and arms the
                    // Chrome site lock so a raw WebSocket client cannot inject input pre-hello.
                    _ if watching.is_none() => {}
                    ClientMessage::ViewportResize { viewport_w, viewport_h, dpr } => {
                        let envelope = state.multiplayer.set_viewport(
                            peer_id,
                            viewport_w,
                            viewport_h,
                            dpr,
                            Some(current_tab_id),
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
                    // Independent per-viewer tab switching within the shared group works for
                    // BOTH read-only and read/write guests without moving other viewers' tabs.
                    ClientMessage::TabSelect { tab_id: target_tid } => {
                        if target_tid != current_tab_id {
                            let target = {
                                let pool = state.tab_pool.lock().unwrap();
                                pool.shared_groups
                                    .get(&group_id)
                                    .filter(|g| g.tab_ids.contains(&target_tid))
                                    .and_then(|_| pool.session_by_id(target_tid))
                            };
                            if let Some(next_sess) = target {
                                if let Some((_, sub_id)) = watching.as_mut() {
                                    session.release_client_input(client_id);
                                    session.detach_if(*sub_id);
                                    let new_sub = next_sess.attach_client(
                                        client_id,
                                        out_tx.clone(),
                                        Arc::clone(&known),
                                        sub_filter,
                                        group_allowlist.as_ref().map(SharedSiteAllowlist::scope),
                                    );
                                    *sub_id = new_sub;
                                }
                                current_tab_id = target_tid;
                                session = next_sess;
                                state.multiplayer.set_tab(peer_id, current_tab_id);
                                send_tab_list(&mut last_tab_list, current_tab_id);
                                if reaches_allowlist(
                                    group_allowlist.as_ref(),
                                    &session.meta_snapshot().url,
                                ) {
                                    broadcast_collab_for_tab(&state, current_tab_id);
                                }
                            }
                        }
                    }
                    // Independent vertical viewport scrolling works for read-only AND read/write
                    // viewers alike: read-only scrolls extend Chrome's virtual height without
                    // altering the seated base width/DPR.
                    ClientMessage::MultiplayerScroll { scroll_y } => {
                        let cur_url = session.meta_snapshot().url;
                        if reaches_allowlist(group_allowlist.as_ref(), &cur_url) {
                            if let Some((vp_h, content_h)) = session.rendered_scene_metrics() {
                                state
                                    .multiplayer
                                    .observe_scene_metrics(current_tab_id, vp_h, content_h);
                            }
                            if let Some(envelope) = state
                                .multiplayer
                                .set_scroll(peer_id, scroll_y, Some(current_tab_id))
                                && is_web_url(&cur_url)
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
                    }
                    ClientMessage::CollabAction { payload_json } => {
                        if reaches_allowlist(
                            group_allowlist.as_ref(),
                            &session.meta_snapshot().url,
                        )
                            && let Some(author) = state.multiplayer.peer_identity(peer_id)
                            && let Some((tid, _)) = state.collab.apply_action(
                                &author,
                                Some(current_tab_id),
                                current_tab_id,
                                &payload_json,
                            )
                        {
                            broadcast_collab_for_tab(&state, tid);
                        }
                    }
                    ClientMessage::MediaFeedback { last_mile_kbps, request_keyframe_surface_id, .. } => {
                        if request_keyframe_surface_id == 0 {
                            link.report(last_mile_kbps, 0, 0);
                        }
                    }
                    _ if !can_control => {}
                    // Read/write guests can open a new tab inside the shared group as long as
                    // its destination stays inside the group's allowed site(s).
                    ClientMessage::TabCreate { url } => {
                        let target_url = if let Some(al) = group_allowlist.as_ref() {
                            if url.trim().is_empty() {
                                default_new_tab_url_for_group(&state, group_id)
                            } else {
                                let normalized = normalize_url(&url);
                                if !al.admits(&normalized) {
                                    continue;
                                }
                                normalized
                            }
                        } else if url.trim().is_empty() {
                            "about:blank".to_owned()
                        } else {
                            let normalized = normalize_url(&url);
                            if !is_web_url(&normalized) {
                                continue;
                            }
                            normalized
                        };
                        state.activity.record_input();
                        match open_tab_in_group(&state, group_id, &target_url, false).await {
                            Ok((new_tid, new_sess)) => {
                                if let Some((_, sub_id)) = watching.as_mut() {
                                    session.release_client_input(client_id);
                                    session.detach_if(*sub_id);
                                    let new_sub = new_sess.attach_client(
                                        client_id,
                                        out_tx.clone(),
                                        Arc::clone(&known),
                                        sub_filter,
                                        group_allowlist.as_ref().map(SharedSiteAllowlist::scope),
                                    );
                                    *sub_id = new_sub;
                                }
                                current_tab_id = new_tid;
                                session = new_sess;
                                state.multiplayer.set_tab(peer_id, current_tab_id);
                                send_tab_list(&mut last_tab_list, current_tab_id);
                            }
                            Err(err) => {
                                tracing::warn!(%session_id, group_id, %err, "guest TabCreate in shared group failed");
                            }
                        }
                    }
                    // Read/write guests may close tabs in the group while at least one remains.
                    ClientMessage::TabClose { tab_id: close_tid } => {
                        let removed = {
                            let mut pool = state.tab_pool.lock().unwrap();
                            let can_close = pool
                                .shared_groups
                                .get(&group_id)
                                .is_some_and(|g| g.tab_ids.len() > 1 && g.tab_ids.contains(&close_tid));
                            if can_close {
                                pool.remove(close_tid)
                            } else {
                                None
                            }
                        };
                        if let Some(removed) = removed {
                            state.activity.record_input();
                            state.collab.remove_tab(close_tid);
                            if removed.was_active {
                                let next_active_id =
                                    removed.next_active.as_ref().map_or(0, |(id, _)| *id);
                                state.activate_chrome_tab(next_active_id);
                            }
                            reconcile_group_prompts(&state);
                            emit_tab_groups_event(&state);
                            state.bump_tab_list();
                            let closed_session = removed.session;
                            tokio::spawn(async move {
                                closed_session.shutdown().await;
                            });
                        }
                    }
                    ClientMessage::Navigate { url } => {
                        let url = normalize_url(&url);
                        if reaches_allowlist(
                            group_allowlist.as_ref(),
                            &session.meta_snapshot().url,
                        ) && reaches_allowlist(group_allowlist.as_ref(), &url)
                        {
                            state.activity.record_input();
                            session.handle_client_message_with_options(
                                client_id,
                                ClientMessage::Navigate { url },
                                false,
                            );
                        }
                    }
                    ClientMessage::PointerEvent { seq, kind, button, x, y, modifiers } => {
                        state.multiplayer.update_pointer(peer_id, kind, button, x, y);
                        if reaches_allowlist(
                            group_allowlist.as_ref(),
                            &session.meta_snapshot().url,
                        ) {
                            state.activity.record_input();
                            session.handle_client_message_with_options(
                                client_id,
                                ClientMessage::PointerEvent { seq, kind, button, x, y, modifiers },
                                false,
                            );
                        }
                    }
                    ClientMessage::KeyEvent { seq, kind, modifiers, code, key, text } => {
                        if kind == bvs_proto::KeyKind::Down && state.multiplayer.note_typing(peer_id) {
                            crate::multiplayer::schedule_typing_expiry(Arc::clone(&state.multiplayer));
                        }
                        if reaches_allowlist(
                            group_allowlist.as_ref(),
                            &session.meta_snapshot().url,
                        ) {
                            state.activity.record_input();
                            session.handle_client_message_with_options(
                                client_id,
                                ClientMessage::KeyEvent { seq, kind, modifiers, code, key, text },
                                false,
                            );
                        }
                    }
                    ClientMessage::ClipboardPaste { text } => {
                        if !text.is_empty() && state.multiplayer.note_typing(peer_id) {
                            crate::multiplayer::schedule_typing_expiry(Arc::clone(&state.multiplayer));
                        }
                        if reaches_allowlist(
                            group_allowlist.as_ref(),
                            &session.meta_snapshot().url,
                        ) {
                            state.activity.record_input();
                            session.handle_client_message_with_options(
                                client_id,
                                ClientMessage::ClipboardPaste { text },
                                false,
                            );
                        }
                    }
                    // Back/Forward only cross into history entries that the group's site lock admits.
                    ClientMessage::NavAction { action }
                        if matches!(action, NavActionKind::Back | NavActionKind::Forward) =>
                    {
                        let cur_url = session.meta_snapshot().url;
                        let target_ok = match group_allowlist.as_ref() {
                            Some(al) => session
                                .adjacent_history_url(action)
                                .is_some_and(|u| reaches_allowlist(Some(al), &u)),
                            None => {
                                is_web_url(&cur_url)
                                    && session
                                        .adjacent_history_url(action)
                                        .is_none_or(|u| is_web_url(&u))
                            }
                        };
                        if target_ok {
                            state.activity.record_input();
                            session.handle_client_message_with_options(
                                client_id,
                                ClientMessage::NavAction { action },
                                false,
                            );
                        }
                    }
                    other => {
                        if reaches_allowlist(
                            group_allowlist.as_ref(),
                            &session.meta_snapshot().url,
                        ) {
                            if other.is_user_input() {
                                state.activity.record_input();
                            }
                            session.handle_client_message_with_options(client_id, other, false);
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
    let left = state.multiplayer.leave(peer_id, Some(current_tab_id));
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
    fn a_site_is_the_exact_normalized_host_without_sibling_subdomains() {
        for (url, site) in [
            ("https://github.com/semistrict", "github.com"),
            ("https://www.github.com/semistrict", "github.com"),
            ("https://gist.github.com/x", "gist.github.com"),
            ("https://docs.google.com/document/d/1", "docs.google.com"),
            ("https://mail.google.com/mail/u/0/", "mail.google.com"),
            ("http://WWW.Example.CO.UK./path", "example.co.uk"),
            ("https://www.com/", "www.com"),
            ("https://my-app.herokuapp.com/", "my-app.herokuapp.com"),
            ("https://someone.github.io/page", "someone.github.io"),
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
    fn a_locked_link_reaches_its_exact_host_only() {
        let mut h = HeaderMap::new();
        assert!(SiteLock::from_headers(&h).is_none());
        h.insert(SITE_HEADER, "docs.google.com".parse().unwrap());
        let lock = SiteLock::from_headers(&h).unwrap();
        for url in [
            "https://docs.google.com/",
            "https://www.docs.google.com/document/d/1",
            "http://docs.google.com/spreadsheets/d/2",
        ] {
            assert!(reaches(Some(&lock), url), "{url}");
            assert!((lock.scope())(url), "{url}");
        }
        for url in [
            "https://mail.google.com/",
            "https://drive.google.com/",
            "https://google.com/",
            "https://docs.google.com.evil.com/",
            "about:blank",
            "chrome://settings",
        ] {
            assert!(!reaches(Some(&lock), url), "{url}");
        }
        assert!(reaches(None, "https://anywhere.example/"));

        // Leading www. in header is normalized identically to URLs.
        h.insert(SITE_HEADER, "www.github.com".parse().unwrap());
        let gh = SiteLock::from_headers(&h).unwrap();
        assert!(reaches(Some(&gh), "https://github.com/semistrict"));
        assert!(reaches(Some(&gh), "https://www.github.com/semistrict"));
        assert!(!reaches(Some(&gh), "https://gist.github.com/x"));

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

    #[test]
    fn shared_site_allowlist_expands_dynamically_for_all_scopes() {
        let allowlist = SharedSiteAllowlist::new("www.docs.google.com");
        let scope = allowlist.scope();
        assert!(allowlist.admits("https://docs.google.com/document/d/1"));
        assert!(scope("https://www.docs.google.com/document/d/1"));
        assert!(!scope("https://news.example.org/story"));
        assert!(!scope("https://mail.google.com/"));

        assert!(allowlist.insert("WWW.News.Example.ORG."));
        assert!(allowlist.admits("https://news.example.org/story"));
        assert!(scope("https://news.example.org/story"));
        assert!(!scope("https://evil.example/"));
        assert_eq!(
            allowlist.snapshot(),
            vec!["docs.google.com".to_owned(), "news.example.org".to_owned()]
        );
    }
}
