use std::collections::{HashMap, VecDeque};
use std::ffi::c_char;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use serde_json::{Value, json};
use tokio::sync::{broadcast, mpsc, oneshot};

use crate::now_epoch_ms;

#[derive(Clone, Debug)]
pub struct PromptRecord {
    pub id: String,
    pub kind: String,
    pub tab_id: Option<u32>,
    pub origin: String,
    pub title: String,
    pub message: String,
    pub dialog_type: Option<String>,
    pub default_prompt: Option<String>,
    pub permissions: Vec<String>,
    pub actions: Vec<String>,
    pub details: Value,
    pub state: String,
    pub decided_by: Option<String>,
    pub decision_detail: Option<Value>,
    pub created_at_ms: u64,
    pub resolved_at_ms: Option<u64>,
}

impl PromptRecord {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "kind": self.kind,
            "tab_id": self.tab_id,
            "origin": self.origin,
            "title": self.title,
            "message": self.message,
            "dialog_type": self.dialog_type,
            "default_prompt": self.default_prompt,
            "permissions": self.permissions,
            "actions": self.actions,
            "details": self.details,
            "state": self.state,
            "decided_by": self.decided_by,
            "decision_detail": self.decision_detail,
            "created_at_ms": self.created_at_ms,
            "resolved_at_ms": self.resolved_at_ms,
        })
    }
}

#[derive(Clone, Debug)]
pub struct NotificationRecord {
    pub id: String,
    pub origin: String,
    pub title: String,
    pub body: String,
    pub icon_url: Option<String>,
    pub state: String,
    pub read: bool,
    pub created_at_ms: u64,
    pub closed_at_ms: Option<u64>,
}

impl NotificationRecord {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "origin": self.origin,
            "title": self.title,
            "body": self.body,
            "icon_url": self.icon_url,
            "state": self.state,
            "read": self.read,
            "created_at_ms": self.created_at_ms,
            "closed_at_ms": self.closed_at_ms,
        })
    }
}

const MAX_HISTORY: usize = 200;

#[derive(Default)]
pub struct PromptStore {
    prompts: Vec<PromptRecord>,
    seq: u64,
}

impl PromptStore {
    pub fn next_id(&mut self, prefix: &str) -> String {
        self.seq += 1;
        format!("{prefix}-{}", self.seq)
    }

    pub fn upsert_pending(&mut self, rec: PromptRecord) -> PromptRecord {
        if let Some(existing) = self.prompts.iter_mut().find(|p| p.id == rec.id) {
            *existing = rec.clone();
            return rec;
        }
        self.prompts.push(rec.clone());
        if self.prompts.len() > MAX_HISTORY {
            // Trim oldest resolved entries first so pending prompts are never dropped.
            if let Some(idx) = self.prompts.iter().position(|p| p.state != "pending") {
                self.prompts.remove(idx);
            } else {
                self.prompts.remove(0);
            }
        }
        rec
    }

    pub fn resolve(
        &mut self,
        id: &str,
        state: &str,
        decided_by: &str,
        detail: Option<Value>,
    ) -> Option<PromptRecord> {
        let rec = self.prompts.iter_mut().find(|p| p.id == id)?;
        rec.state = state.to_owned();
        if rec.decided_by.is_none() || decided_by != "policy" {
            rec.decided_by = Some(decided_by.to_owned());
        }
        if detail.is_some() {
            rec.decision_detail = detail;
        }
        rec.resolved_at_ms = Some(now_epoch_ms());
        Some(rec.clone())
    }

    pub fn resolve_latest_by_kind_and_tab(
        &mut self,
        kind: &str,
        tab_id: u32,
        state: &str,
        decided_by: &str,
        detail: Option<Value>,
    ) -> Option<PromptRecord> {
        let rec = self
            .prompts
            .iter_mut()
            .rev()
            .find(|p| p.kind == kind && p.tab_id == Some(tab_id) && p.state == "pending")?;
        rec.state = state.to_owned();
        rec.decided_by = Some(decided_by.to_owned());
        if detail.is_some() {
            rec.decision_detail = detail;
        }
        rec.resolved_at_ms = Some(now_epoch_ms());
        Some(rec.clone())
    }

    pub fn get(&self, id: &str) -> Option<PromptRecord> {
        self.prompts.iter().find(|p| p.id == id).cloned()
    }

    pub fn list(&self, state_filter: Option<&str>, kind_filter: Option<&str>) -> Vec<PromptRecord> {
        self.prompts
            .iter()
            .filter(|p| state_filter.is_none_or(|s| p.state == s))
            .filter(|p| kind_filter.is_none_or(|k| p.kind == k))
            .cloned()
            .collect()
    }

    pub fn pending_count(&self) -> usize {
        self.prompts.iter().filter(|p| p.state == "pending").count()
    }
}

#[derive(Default)]
pub struct NotificationStore {
    notifications: Vec<NotificationRecord>,
}

impl NotificationStore {
    pub fn record_shown(&mut self, rec: NotificationRecord) -> NotificationRecord {
        if let Some(existing) = self.notifications.iter_mut().find(|n| n.id == rec.id) {
            *existing = rec.clone();
            return rec;
        }
        self.notifications.push(rec.clone());
        if self.notifications.len() > MAX_HISTORY {
            self.notifications.remove(0);
        }
        rec
    }

    pub fn mark_state(&mut self, id: &str, state: &str, mark_read: bool) -> Option<NotificationRecord> {
        let rec = self.notifications.iter_mut().find(|n| n.id == id)?;
        rec.state = state.to_owned();
        if mark_read {
            rec.read = true;
        }
        if matches!(state, "closed" | "dismissed" | "clicked") && rec.closed_at_ms.is_none() {
            rec.closed_at_ms = Some(now_epoch_ms());
        }
        Some(rec.clone())
    }

    pub fn mark_all_read(&mut self) -> usize {
        let mut count = 0;
        for n in &mut self.notifications {
            if !n.read {
                n.read = true;
                count += 1;
            }
        }
        count
    }

    pub fn clear_closed(&mut self) -> usize {
        let before = self.notifications.len();
        self.notifications.retain(|n| n.state == "shown");
        before - self.notifications.len()
    }

    pub fn list(&self) -> Vec<NotificationRecord> {
        let mut out = self.notifications.clone();
        out.reverse();
        out
    }

    pub fn unread_count(&self) -> usize {
        self.notifications.iter().filter(|n| !n.read).count()
    }
}

/// One console message, error or lifecycle event from an extension context
/// (service worker, popup, options page, side panel, offscreen document).
#[derive(Clone, Debug)]
pub struct ExtensionLogEntry {
    pub seq: u64,
    pub extension_id: String,
    /// `service_worker`, `extension_page`, `manifest` or `lifecycle`.
    pub source: String,
    /// `debug`, `info`, `warning` or `error`.
    pub level: String,
    pub message: String,
    pub url: String,
    pub line: i64,
    pub column: i64,
    pub created_at_ms: u64,
}

impl ExtensionLogEntry {
    pub fn to_json(&self) -> Value {
        json!({
            "seq": self.seq,
            "extension_id": self.extension_id,
            "source": self.source,
            "level": self.level,
            "message": self.message,
            "url": self.url,
            "line": self.line,
            "column": self.column,
            "created_at_ms": self.created_at_ms,
        })
    }
}

const MAX_LOGS_PER_EXTENSION: usize = 2000;

/// Bounded per-extension log history with a global sequence so clients can poll
/// incrementally (`since`).
#[derive(Default)]
pub struct ExtensionLogStore {
    logs: HashMap<String, VecDeque<ExtensionLogEntry>>,
    seq: u64,
}

impl ExtensionLogStore {
    /// Stores `entry`, assigning its sequence number and timestamp.
    pub fn push(&mut self, mut entry: ExtensionLogEntry) -> ExtensionLogEntry {
        self.seq += 1;
        entry.seq = self.seq;
        entry.created_at_ms = now_epoch_ms();
        let ring = self.logs.entry(entry.extension_id.clone()).or_default();
        ring.push_back(entry.clone());
        if ring.len() > MAX_LOGS_PER_EXTENSION {
            ring.pop_front();
        }
        entry
    }

    /// Entries for `extension_id` with `seq > since`, optionally filtered by
    /// source/minimum level, newest last, at most `limit`.
    pub fn query(
        &self,
        extension_id: &str,
        since: u64,
        source: Option<&str>,
        min_level: Option<&str>,
        limit: usize,
    ) -> Vec<ExtensionLogEntry> {
        let min_rank = min_level.map_or(0, level_rank);
        let Some(ring) = self.logs.get(extension_id) else {
            return Vec::new();
        };
        let matching: Vec<&ExtensionLogEntry> = ring
            .iter()
            .filter(|e| e.seq > since)
            .filter(|e| source.is_none_or(|s| e.source == s))
            .filter(|e| level_rank(&e.level) >= min_rank)
            .collect();
        let skip = matching.len().saturating_sub(limit);
        matching.into_iter().skip(skip).cloned().collect()
    }

    pub fn clear(&mut self, extension_id: &str) -> usize {
        self.logs.remove(extension_id).map_or(0, |r| r.len())
    }

    pub fn last_seq(&self) -> u64 {
        self.seq
    }
}

fn level_rank(level: &str) -> u8 {
    match level {
        "debug" => 0,
        "info" => 1,
        "warning" => 2,
        "error" => 3,
        _ => 1,
    }
}

pub struct ChromeBridge {
    send_host_cmd: Option<extern "C" fn(*const c_char, usize)>,
    next_req_id: AtomicU64,
    pending_replies: Mutex<HashMap<String, oneshot::Sender<Value>>>,
    pub prompts: Mutex<PromptStore>,
    pub notifications: Mutex<NotificationStore>,
    pub extension_logs: Mutex<ExtensionLogStore>,
    pub events_tx: broadcast::Sender<Value>,
    tab_event_sink: Mutex<Option<mpsc::UnboundedSender<Value>>>,
    pub user_data_dir: Option<PathBuf>,
    notify_webhook: Option<(String, String)>,
}

// SAFETY: `send_host_cmd` posts to Chromium's BrowserMainThread via SingleThreadTaskRunner.
unsafe impl Send for ChromeBridge {}
unsafe impl Sync for ChromeBridge {}

impl ChromeBridge {
    pub fn new(
        send_host_cmd: Option<extern "C" fn(*const c_char, usize)>,
        user_data_dir: Option<PathBuf>,
    ) -> Arc<Self> {
        let (events_tx, _) = broadcast::channel(512);
        let notify_webhook = std::env::var("BROWSISH_NOTIFY_WEBHOOK")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(|url| {
                let secret = std::env::var("BROWSISH_NOTIFY_SECRET").unwrap_or_default();
                (url, secret)
            });
        Arc::new(Self {
            send_host_cmd,
            next_req_id: AtomicU64::new(1),
            pending_replies: Mutex::new(HashMap::new()),
            prompts: Mutex::new(PromptStore::default()),
            notifications: Mutex::new(NotificationStore::default()),
            extension_logs: Mutex::new(ExtensionLogStore::default()),
            events_tx,
            tab_event_sink: Mutex::new(None),
            user_data_dir,
            notify_webhook,
        })
    }

    pub fn has_chrome_host(&self) -> bool {
        self.send_host_cmd.is_some()
    }

    /// Where per-tab host events go: `target.created` (Chrome-created tabs and extension
    /// surfaces), `target.attached` (DevTools target id of any target) and `tab.favicon`.
    pub fn set_tab_event_sink(&self, tx: mpsc::UnboundedSender<Value>) {
        *self.tab_event_sink.lock().unwrap() = Some(tx);
    }

    fn record_extension_log(&self, val: &Value) {
        let field = |k: &str| val.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
        let entry = self.extension_logs.lock().unwrap().push(ExtensionLogEntry {
            seq: 0,
            extension_id: field("extension_id"),
            source: field("source"),
            level: field("level"),
            message: field("message"),
            url: field("url"),
            line: val.get("line").and_then(Value::as_i64).unwrap_or(0),
            column: val.get("column").and_then(Value::as_i64).unwrap_or(0),
            created_at_ms: 0,
        });
        self.emit_event(json!({ "type": "extension.log", "entry": entry.to_json() }));
    }

    pub fn send_fire_and_forget(&self, cmd: Value) {
        if let Some(send_fn) = self.send_host_cmd {
            let payload = cmd.to_string();
            send_fn(payload.as_ptr() as *const c_char, payload.len());
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Value> {
        self.events_tx.subscribe()
    }

    pub fn emit_event(&self, event: Value) {
        let _ = self.events_tx.send(event);
    }

    pub async fn call_host(&self, cmd: Value) -> Result<Value, String> {
        self.call_host_with_timeout(cmd, Duration::from_secs(15))
            .await
    }

    pub async fn call_host_with_timeout(
        &self,
        mut cmd: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let Some(send_fn) = self.send_host_cmd else {
            return Err("Chrome host API unavailable (running outside full Chrome mode)".to_owned());
        };
        let req_id = format!("req-{}", self.next_req_id.fetch_add(1, Ordering::Relaxed));
        if let Some(obj) = cmd.as_object_mut() {
            obj.insert("req_id".to_owned(), json!(req_id));
        }
        let (tx, rx) = oneshot::channel();
        self.pending_replies
            .lock()
            .unwrap()
            .insert(req_id.clone(), tx);

        let payload = cmd.to_string();
        send_fn(payload.as_ptr() as *const c_char, payload.len());

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(reply)) => {
                if reply.get("ok").and_then(Value::as_bool) == Some(false) {
                    let err = reply
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("Chrome host command failed")
                        .to_owned();
                    Err(err)
                } else {
                    Ok(reply)
                }
            }
            Ok(Err(_)) => Err("Chrome host reply channel dropped".to_owned()),
            Err(_) => {
                self.pending_replies.lock().unwrap().remove(&req_id);
                Err("Chrome host command timed out".to_owned())
            }
        }
    }

    /// Processes a JSON event/reply arriving from Chromium's `BrowsishChromeHost`.
    pub fn ingest_host_json(self: &Arc<Self>, raw: &str) {
        let Ok(val) = serde_json::from_str::<Value>(raw) else {
            tracing::warn!("invalid JSON from Chrome host");
            return;
        };
        if let Some(req_id) = val.get("req_id").and_then(Value::as_str)
            && !req_id.is_empty()
            && let Some(tx) = self.pending_replies.lock().unwrap().remove(req_id)
        {
            let _ = tx.send(val);
            return;
        }
        let ev_type = val
            .get("type")
            .or_else(|| val.get("event"))
            .and_then(Value::as_str)
            .unwrap_or("");
        match ev_type {
            "host.reply" => {}
            "target.created"
            | "target.attached"
            | "tab.favicon"
            | "tab.navigation_blocked"
            | "download.completed" => {
                if let Some(tx) = self.tab_event_sink.lock().unwrap().as_ref() {
                    let _ = tx.send(val);
                }
            }
            "extension.log" => self.record_extension_log(&val),
            "extension.service_worker" => {
                let ext_id = val.get("extension_id").and_then(Value::as_str).unwrap_or("");
                let state = val.get("state").and_then(Value::as_str).unwrap_or("");
                self.record_extension_log(&json!({
                    "extension_id": ext_id,
                    "source": "lifecycle",
                    "level": "info",
                    "message": format!("service worker {state}"),
                }));
                self.emit_event(json!({
                    "type": "extension.service_worker",
                    "extension_id": ext_id,
                    "state": state,
                }));
            }
            "extension.load_failed" => {
                self.emit_event(json!({
                    "type": "extension.load_failed",
                    "path": val.get("path").cloned().unwrap_or(Value::Null),
                    "error": val.get("error").cloned().unwrap_or(Value::Null),
                }));
            }
            "extension.action_updated" => {
                let mut ev = val.clone();
                if let Some(obj) = ev.as_object_mut() {
                    obj.remove("event");
                    obj.insert("type".to_owned(), json!("extension.action_updated"));
                }
                self.emit_event(ev);
            }
            "prompt.opened" => {
                let id = val
                    .get("prompt_id")
                    .or_else(|| val.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                if id.is_empty() {
                    return;
                }
                let tab_id = val.get("tab_id").and_then(Value::as_u64).map(|v| v as u32);
                let origin = val
                    .get("origin")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let permissions: Vec<String> = val
                    .get("permissions")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_owned)
                            .collect()
                    })
                    .unwrap_or_default();
                let message = val
                    .get("message")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| {
                        format!("{} wants permission: {}", origin, permissions.join(", "))
                    });
                let kind = val
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("permission")
                    .to_owned();
                let title = val
                    .get("title")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("Permission request from {origin}"));
                let actions: Vec<String> = val
                    .get("actions")
                    .and_then(Value::as_array)
                    .map(|arr| arr.iter().filter_map(Value::as_str).map(str::to_owned).collect())
                    .unwrap_or_else(|| {
                        ["accept", "accept_once", "deny", "dismiss"]
                            .map(str::to_owned)
                            .to_vec()
                    });
                let rec = PromptRecord {
                    id,
                    kind,
                    tab_id,
                    origin: origin.clone(),
                    title,
                    message,
                    dialog_type: None,
                    default_prompt: None,
                    permissions,
                    actions,
                    details: val.clone(),
                    state: "pending".to_owned(),
                    decided_by: None,
                    decision_detail: None,
                    created_at_ms: now_epoch_ms(),
                    resolved_at_ms: None,
                };
                let stored = self.prompts.lock().unwrap().upsert_pending(rec);
                self.emit_event(json!({
                    "type": "prompt.opened",
                    "prompt": stored.to_json(),
                }));
            }
            "prompt.resolved" => {
                let id = val
                    .get("prompt_id")
                    .or_else(|| val.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let state = val
                    .get("state")
                    .and_then(Value::as_str)
                    .unwrap_or("dismissed");
                let decided_by = val
                    .get("decided_by")
                    .and_then(Value::as_str)
                    .unwrap_or("policy");
                let updated = self
                    .prompts
                    .lock()
                    .unwrap()
                    .resolve(id, state, decided_by, None);
                if let Some(rec) = updated {
                    self.emit_event(json!({
                        "type": "prompt.resolved",
                        "prompt": rec.to_json(),
                    }));
                }
            }
            "notification.shown" => {
                let id = val
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                if id.is_empty() {
                    return;
                }
                let rec = NotificationRecord {
                    id,
                    origin: val
                        .get("origin")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                    title: val
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("Notification")
                        .to_owned(),
                    body: val
                        .get("body")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                    icon_url: val
                        .get("icon_url")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned),
                    state: "shown".to_owned(),
                    read: false,
                    created_at_ms: now_epoch_ms(),
                    closed_at_ms: None,
                };
                let stored = self.notifications.lock().unwrap().record_shown(rec);
                let unread = self.notifications.lock().unwrap().unread_count();
                self.emit_event(json!({
                    "type": "notification.shown",
                    "notification": stored.to_json(),
                    "unread_count": unread,
                }));
                self.spawn_push_webhook(&stored);
            }
            "notification.closed" => {
                let id = val.get("id").and_then(Value::as_str).unwrap_or("");
                let updated = self
                    .notifications
                    .lock()
                    .unwrap()
                    .mark_state(id, "closed", false);
                if let Some(rec) = updated {
                    let unread = self.notifications.lock().unwrap().unread_count();
                    self.emit_event(json!({
                        "type": "notification.closed",
                        "notification": rec.to_json(),
                        "unread_count": unread,
                    }));
                }
            }
            other => {
                tracing::debug!(event = other, "forwarding raw host event");
                self.emit_event(val);
            }
        }
    }

    /// Processes a UI event originating from CDP/BVS (`Page.javascriptDialogOpening`,
    /// `Page.fileChooserOpened`, `<select>` popup, context menu).
    pub fn ingest_ui_event(self: &Arc<Self>, val: Value) {
        let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");
        let tab_id = val.get("tab_id").and_then(Value::as_u64).map(|v| v as u32);
        match ev_type {
            "cdp.javascriptDialogOpening" => {
                let dialog_type = val
                    .get("dialog_type")
                    .and_then(Value::as_str)
                    .unwrap_or("alert")
                    .to_owned();
                let url = val.get("url").and_then(Value::as_str).unwrap_or("").to_owned();
                let message = val
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let default_prompt = val
                    .get("default_prompt")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let actions = if dialog_type == "alert" {
                    vec!["accept".to_owned()]
                } else {
                    vec!["accept".to_owned(), "dismiss".to_owned()]
                };
                let mut store = self.prompts.lock().unwrap();
                let id = store.next_id("jsdialog");
                let rec = PromptRecord {
                    id,
                    kind: "javascript_dialog".to_owned(),
                    tab_id,
                    origin: extract_origin(&url),
                    title: format!("JavaScript {dialog_type}"),
                    message,
                    dialog_type: Some(dialog_type),
                    default_prompt,
                    permissions: Vec::new(),
                    actions,
                    details: val,
                    state: "pending".to_owned(),
                    decided_by: None,
                    decision_detail: None,
                    created_at_ms: now_epoch_ms(),
                    resolved_at_ms: None,
                };
                let stored = store.upsert_pending(rec);
                drop(store);
                self.emit_event(json!({
                    "type": "prompt.opened",
                    "prompt": stored.to_json(),
                }));
            }
            "cdp.javascriptDialogClosed" => {
                if let Some(tid) = tab_id {
                    let result = val.get("result").and_then(Value::as_bool).unwrap_or(false);
                    let state = if result { "accepted" } else { "dismissed" };
                    let updated = self.prompts.lock().unwrap().resolve_latest_by_kind_and_tab(
                        "javascript_dialog",
                        tid,
                        state,
                        "policy",
                        Some(val),
                    );
                    if let Some(rec) = updated {
                        self.emit_event(json!({
                            "type": "prompt.resolved",
                            "prompt": rec.to_json(),
                        }));
                    }
                }
            }
            "cdp.fileChooserOpened" => {
                let multiple = val.get("multiple").and_then(Value::as_bool).unwrap_or(false);
                let mut store = self.prompts.lock().unwrap();
                let id = store.next_id("filechooser");
                let rec = PromptRecord {
                    id,
                    kind: "file_chooser".to_owned(),
                    tab_id,
                    origin: String::new(),
                    title: if multiple {
                        "Select files".to_owned()
                    } else {
                        "Select a file".to_owned()
                    },
                    message: "Page requested file upload".to_owned(),
                    dialog_type: None,
                    default_prompt: None,
                    permissions: Vec::new(),
                    actions: vec!["accept".to_owned(), "dismiss".to_owned()],
                    details: val,
                    state: "pending".to_owned(),
                    decided_by: None,
                    decision_detail: None,
                    created_at_ms: now_epoch_ms(),
                    resolved_at_ms: None,
                };
                let stored = store.upsert_pending(rec);
                drop(store);
                self.emit_event(json!({
                    "type": "prompt.opened",
                    "prompt": stored.to_json(),
                }));
            }
            "bvs.selectPopup" => {
                let mut store = self.prompts.lock().unwrap();
                let id = store.next_id("select");
                let rec = PromptRecord {
                    id,
                    kind: "select_popup".to_owned(),
                    tab_id,
                    origin: String::new(),
                    title: "Dropdown menu".to_owned(),
                    message: "Native <select> popup opened".to_owned(),
                    dialog_type: None,
                    default_prompt: None,
                    permissions: Vec::new(),
                    actions: vec!["accept".to_owned(), "dismiss".to_owned()],
                    details: val,
                    state: "pending".to_owned(),
                    decided_by: None,
                    decision_detail: None,
                    created_at_ms: now_epoch_ms(),
                    resolved_at_ms: None,
                };
                let stored = store.upsert_pending(rec);
                drop(store);
                self.emit_event(json!({
                    "type": "prompt.opened",
                    "prompt": stored.to_json(),
                }));
            }
            "bvs.contextMenu" => {
                let mut store = self.prompts.lock().unwrap();
                let id = store.next_id("contextmenu");
                let rec = PromptRecord {
                    id,
                    kind: "context_menu".to_owned(),
                    tab_id,
                    origin: String::new(),
                    title: "Context menu".to_owned(),
                    message: "Context menu opened".to_owned(),
                    dialog_type: None,
                    default_prompt: None,
                    permissions: Vec::new(),
                    actions: vec!["dismiss".to_owned()],
                    details: val,
                    state: "pending".to_owned(),
                    decided_by: None,
                    decision_detail: None,
                    created_at_ms: now_epoch_ms(),
                    resolved_at_ms: None,
                };
                let stored = store.upsert_pending(rec);
                drop(store);
                self.emit_event(json!({
                    "type": "prompt.opened",
                    "prompt": stored.to_json(),
                }));
            }
            _ => {}
        }
    }

    pub fn spawn_push_webhook(&self, rec: &NotificationRecord) {
        let Some((url, secret)) = self.notify_webhook.clone() else {
            return;
        };
        let body = json!({
            "id": rec.id,
            "origin": rec.origin,
            "title": rec.title,
            "body": rec.body,
            "icon_url": rec.icon_url,
            "created_at_ms": rec.created_at_ms,
        })
        .to_string();
        tokio::spawn(async move {
            let mut cmd = tokio::process::Command::new("curl");
            cmd.arg("-sS")
                .arg("--max-time")
                .arg("8")
                .arg("-X")
                .arg("POST")
                .arg("-H")
                .arg("Content-Type: application/json");
            if !secret.is_empty() {
                cmd.arg("-H")
                    .arg(format!("X-Browsish-Notify-Secret: {secret}"));
            }
            cmd.arg("--data-binary").arg(&body).arg(&url);
            match cmd.output().await {
                Ok(out) if out.status.success() => {}
                Ok(out) => {
                    tracing::warn!(
                        status = ?out.status.code(),
                        stderr = %String::from_utf8_lossy(&out.stderr),
                        "push notification webhook failed"
                    );
                }
                Err(err) => {
                    tracing::warn!(%err, "failed to invoke curl for push webhook");
                }
            }
        });
    }

    pub fn record_synthetic_notification(
        self: &Arc<Self>,
        title: String,
        body: String,
        origin: String,
    ) -> NotificationRecord {
        let id = format!("{SYNTHETIC_NOTIFICATION_PREFIX}{}", now_epoch_ms());
        let rec = NotificationRecord {
            id,
            origin,
            title,
            body,
            icon_url: None,
            state: "shown".to_owned(),
            read: false,
            created_at_ms: now_epoch_ms(),
            closed_at_ms: None,
        };
        let stored = self.notifications.lock().unwrap().record_shown(rec);
        let unread = self.notifications.lock().unwrap().unread_count();
        self.emit_event(json!({
            "type": "notification.shown",
            "notification": stored.to_json(),
            "unread_count": unread,
        }));
        self.spawn_push_webhook(&stored);
        stored
    }

    pub fn extension_stage_dir(&self) -> PathBuf {
        self.user_data_dir
            .clone()
            .unwrap_or_else(|| std::env::temp_dir().join("browsish-profile"))
            .join("browsish-extensions")
    }
}

const SYNTHETIC_NOTIFICATION_PREFIX: &str = "browsish-notif-";

/// Whether `id` names a notification Browsish created itself rather than one Chrome showed.
pub fn is_synthetic_notification_id(id: &str) -> bool {
    id.starts_with(SYNTHETIC_NOTIFICATION_PREFIX)
}

fn extract_origin(url: &str) -> String {
    if let Some(idx) = url.find("://") {
        let rest = &url[idx + 3..];
        let host_end = rest.find('/').unwrap_or(rest.len());
        return url[..idx + 3 + host_end].to_owned();
    }
    url.to_owned()
}

/// Extracts a 32-character Chrome Web Store extension ID (`[a-p]{32}`) from either
/// a raw ID or a Chrome Web Store URL (`https://chromewebstore.google.com/detail/.../<id>`).
pub fn extract_extension_id(input: &str) -> Option<String> {
    let trimmed = input.trim().trim_end_matches('/');
    let is_cws_id = |s: &str| {
        s.len() == 32 && s.bytes().all(|b| (b'a'..=b'p').contains(&b))
    };
    if is_cws_id(trimmed) {
        return Some(trimmed.to_owned());
    }
    // Strip query string / fragment and inspect path segments from the end.
    let without_query = trimmed.split(['?', '#']).next().unwrap_or(trimmed);
    for seg in without_query.rsplit('/') {
        if is_cws_id(seg) {
            return Some(seg.to_owned());
        }
    }
    None
}

/// Downloads a Chrome Web Store `.crx` package for `ext_id` into `dest_dir/<ext_id>.crx`.
pub async fn download_cws_crx(ext_id: &str, dest_dir: &PathBuf) -> Result<PathBuf, String> {
    tokio::fs::create_dir_all(dest_dir)
        .await
        .map_err(|e| format!("failed to create extension staging dir: {e}"))?;
    let out_path = dest_dir.join(format!("{ext_id}.crx"));
    let url = format!(
        "https://clients2.google.com/service/update2/crx?response=redirect&prodversion=134.0.0.0&acceptformat=crx2,crx3&x=id%3D{ext_id}%26uc"
    );
    let output = tokio::process::Command::new("curl")
        .arg("-fsSL")
        .arg("--max-time")
        .arg("45")
        .arg("-A")
        .arg("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36")
        .arg("-o")
        .arg(&out_path)
        .arg(&url)
        .output()
        .await
        .map_err(|e| format!("failed to spawn curl to download CRX: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "Chrome Web Store CRX download failed for {ext_id}: {stderr}"
        ));
    }
    let meta = tokio::fs::metadata(&out_path)
        .await
        .map_err(|e| format!("downloaded CRX missing: {e}"))?;
    if meta.len() < 16 {
        return Err(format!("downloaded CRX for {ext_id} is unexpectedly small ({} bytes)", meta.len()));
    }
    Ok(out_path)
}

/// Decodes a base64 `.crx` payload and writes it to `dest_dir`.
pub async fn write_crx_base64(
    b64: &str,
    filename: Option<&str>,
    dest_dir: &PathBuf,
) -> Result<PathBuf, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("invalid crx_base64: {e}"))?;
    if bytes.len() < 16 {
        return Err("CRX file is too small".to_owned());
    }
    tokio::fs::create_dir_all(dest_dir)
        .await
        .map_err(|e| format!("failed to create extension staging dir: {e}"))?;
    let safe_name: String = filename
        .unwrap_or("upload.crx")
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let final_name = if safe_name.ends_with(".crx") {
        safe_name
    } else {
        format!("{safe_name}.crx")
    };
    let unique = now_epoch_ms();
    let out_path = dest_dir.join(format!("{unique}-{final_name}"));
    tokio::fs::write(&out_path, &bytes)
        .await
        .map_err(|e| format!("failed to write CRX file: {e}"))?;
    Ok(out_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_cws_id_formats() {
        let id = "cjpalhdlnbpafiamejdnhcphjbkeiagm";
        assert_eq!(extract_extension_id(id).as_deref(), Some(id));
        assert_eq!(
            extract_extension_id(&format!(
                "https://chromewebstore.google.com/detail/ublock-origin/{id}?hl=en"
            ))
            .as_deref(),
            Some(id)
        );
        assert_eq!(
            extract_extension_id(&format!(
                "https://chrome.google.com/webstore/detail/ublock-origin/{id}/"
            ))
            .as_deref(),
            Some(id)
        );
        assert_eq!(extract_extension_id("not-an-id"), None);
        assert_eq!(extract_extension_id("zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"), None);
    }

    #[test]
    fn prompt_store_lifecycle() {
        let mut store = PromptStore::default();
        let rec = PromptRecord {
            id: "perm-1".to_owned(),
            kind: "permission".to_owned(),
            tab_id: Some(1),
            origin: "https://example.com".to_owned(),
            title: "Permission request".to_owned(),
            message: "Allow notifications?".to_owned(),
            dialog_type: None,
            default_prompt: None,
            permissions: vec!["notifications".to_owned()],
            actions: vec!["accept".to_owned(), "deny".to_owned()],
            details: json!({}),
            state: "pending".to_owned(),
            decided_by: None,
            decision_detail: None,
            created_at_ms: 100,
            resolved_at_ms: None,
        };
        store.upsert_pending(rec);
        assert_eq!(store.pending_count(), 1);
        assert_eq!(store.list(Some("pending"), None).len(), 1);

        let resolved = store
            .resolve("perm-1", "accepted", "user", Some(json!({"action": "accept"})))
            .expect("prompt exists");
        assert_eq!(resolved.state, "accepted");
        assert_eq!(resolved.decided_by.as_deref(), Some("user"));
        assert!(resolved.resolved_at_ms.is_some());
        assert_eq!(store.pending_count(), 0);
        assert_eq!(store.list(Some("pending"), None).len(), 0);
        assert_eq!(store.list(Some("accepted"), Some("permission")).len(), 1);
    }

    #[test]
    fn notification_store_unread_and_actions() {
        let mut store = NotificationStore::default();
        store.record_shown(NotificationRecord {
            id: "n1".to_owned(),
            origin: "https://mail.example.com".to_owned(),
            title: "New email".to_owned(),
            body: "Hello".to_owned(),
            icon_url: None,
            state: "shown".to_owned(),
            read: false,
            created_at_ms: 1,
            closed_at_ms: None,
        });
        assert_eq!(store.unread_count(), 1);
        let clicked = store.mark_state("n1", "clicked", true).expect("notif exists");
        assert_eq!(clicked.state, "clicked");
        assert!(clicked.read);
        assert_eq!(store.unread_count(), 0);
        assert_eq!(store.clear_closed(), 1);
        assert!(store.list().is_empty());
    }
}
