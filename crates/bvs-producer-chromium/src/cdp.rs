//! One tab's DevTools command channel.
//!
//! Every script Browsish runs in a page (cursor and link probes, `<select>` popups, find,
//! context menus, titles) goes through [`Cdp::evaluate`], which runs it in a DevTools
//! isolated world: the DOM is shared with the page, but the page's JavaScript can't see
//! the script's globals, its calls into DOM APIs, or anything it sets on `window`. Running
//! them in the page's main world let pages observe Browsish (hooked `elementFromPoint` or
//! `getComputedStyle`, stray `window.__browsish*` globals), which anti-bot scripts use as
//! automation signals.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

use crate::ChromiumError;

/// Name of the isolated world Browsish's page scripts share, so state one script leaves
/// on its `window` (the open `<select>`, find-in-page position) is visible to the next.
const WORLD_NAME: &str = "browsish";

const CALL_TIMEOUT: Duration = Duration::from_secs(15);

type PendingCalls = Mutex<HashMap<u64, oneshot::Sender<Value>>>;

#[derive(Clone)]
pub(crate) struct Cdp {
    tx: mpsc::UnboundedSender<Value>,
    next_id: Arc<AtomicU64>,
    pending: Arc<PendingCalls>,
    /// The tab's main frame id; it stays the same across navigations.
    main_frame_id: Arc<Mutex<Option<String>>>,
    network: Arc<Mutex<NetworkTargets>>,
}

impl Cdp {
    /// Returns the handle and the receiver of outgoing command messages, which the
    /// session's writer forwards to Chromium.
    pub(crate) fn new() -> (Self, mpsc::UnboundedReceiver<Value>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let cdp = Self {
            tx,
            next_id: Arc::new(AtomicU64::new(1)),
            pending: Arc::new(Mutex::new(HashMap::new())),
            main_frame_id: Arc::new(Mutex::new(None)),
            network: Arc::default(),
        };
        (cdp, rx)
    }

    /// Reserves a command id, for forwarding a message whose id must not collide with
    /// Browsish's own commands.
    pub(crate) fn alloc_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    /// Sends an already-addressed command message.
    pub(crate) fn send_message(&self, message: Value) -> Result<(), ChromiumError> {
        self.tx
            .send(message)
            .map_err(|_| ChromiumError::Cdp("CDP channel closed".into()))
    }

    /// Sends a command without waiting for its reply; returns its id.
    pub(crate) fn send(&self, method: &str, params: Value) -> u64 {
        let id = self.alloc_id();
        let _ = self.send_message(json!({ "id": id, "method": method, "params": params }));
        id
    }

    /// Sends a command and returns its `result`.
    pub(crate) async fn call(&self, method: &str, params: Value) -> Result<Value, ChromiumError> {
        let id = self.alloc_id();
        let (reply_tx, reply_rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, reply_tx);
        if self
            .send_message(json!({ "id": id, "method": method, "params": params }))
            .is_err()
        {
            self.pending.lock().unwrap().remove(&id);
            return Err(ChromiumError::Cdp("CDP channel closed".into()));
        }
        match tokio::time::timeout(CALL_TIMEOUT, reply_rx).await {
            Ok(Ok(reply)) => {
                if let Some(err) = reply.get("error") {
                    return Err(ChromiumError::Cdp(format!("{method} failed: {err}")));
                }
                Ok(reply.get("result").cloned().unwrap_or(Value::Null))
            }
            Ok(Err(_)) => Err(ChromiumError::Cdp(format!("{method} channel dropped"))),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err(ChromiumError::Cdp(format!("{method} timed out")))
            }
        }
    }

    /// Hands a reply to the [`Cdp::call`] waiting for it. Returns false when none was.
    pub(crate) fn complete(&self, id: u64, reply: &Value) -> bool {
        match self.pending.lock().unwrap().remove(&id) {
            Some(waiter) => {
                let _ = waiter.send(reply.clone());
                true
            }
            None => false,
        }
    }

    /// Runs `Runtime.evaluate` with `params` (`expression`, `returnByValue`, ...) in
    /// Browsish's isolated world of the main frame, and returns its `result`.
    pub(crate) async fn evaluate(&self, mut params: Value) -> Result<Value, ChromiumError> {
        params["contextId"] = json!(self.isolated_context().await?);
        self.call("Runtime.evaluate", params).await
    }

    /// Resolves a DOM node to a remote object in Browsish's isolated world, so functions
    /// called on it (`Runtime.callFunctionOn`) run there too.
    pub(crate) async fn resolve_node(&self, backend_node_id: u32) -> Result<String, ChromiumError> {
        let context = self.isolated_context().await?;
        let resolved = self
            .call(
                "DOM.resolveNode",
                json!({ "backendNodeId": backend_node_id, "executionContextId": context }),
            )
            .await?;
        resolved
            .pointer("/object/objectId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .ok_or_else(|| ChromiumError::Cdp("DOM.resolveNode returned no object".into()))
    }

    /// The execution context of Browsish's isolated world in the main frame's current
    /// document. Chromium creates the world on first use in each document and returns the
    /// existing one afterwards, so asking each time always yields the live context.
    async fn isolated_context(&self) -> Result<i64, ChromiumError> {
        let frame_id = self.main_frame_id().await?;
        let created = match self.create_world(&frame_id).await {
            Ok(created) => created,
            Err(_) => {
                // The cached frame may be gone (e.g. a prerendered page was activated).
                *self.main_frame_id.lock().unwrap() = None;
                let frame_id = self.main_frame_id().await?;
                self.create_world(&frame_id).await?
            }
        };
        created
            .get("executionContextId")
            .and_then(Value::as_i64)
            .ok_or_else(|| {
                ChromiumError::Cdp("Page.createIsolatedWorld returned no context".into())
            })
    }

    async fn create_world(&self, frame_id: &str) -> Result<Value, ChromiumError> {
        self.call(
            "Page.createIsolatedWorld",
            json!({ "frameId": frame_id, "worldName": WORLD_NAME, "grantUniveralAccess": false }),
        )
        .await
    }

    pub(crate) async fn main_frame_id(&self) -> Result<String, ChromiumError> {
        if let Some(id) = self.main_frame_id.lock().unwrap().clone() {
            return Ok(id);
        }
        let tree = self.call("Page.getFrameTree", json!({})).await?;
        let id = tree
            .pointer("/frameTree/frame/id")
            .and_then(Value::as_str)
            .ok_or_else(|| ChromiumError::Cdp("Page.getFrameTree returned no main frame".into()))?
            .to_owned();
        *self.main_frame_id.lock().unwrap() = Some(id.clone());
        Ok(id)
    }
}

/// Embedded players in separate renderers need their own navigator.connection
/// override. Chromium shares the actual download limit via the main frame token.
#[derive(Default)]
struct NetworkTargets {
    kbps: u32,
    children: HashSet<String>,
}

impl Cdp {
    fn send_to(&self, session: Option<&str>, method: &str, params: Value) {
        let Some(id) = session else {
            self.send(method, params);
            return;
        };
        let _ = self.send_message(json!({
            "id": self.alloc_id(), "sessionId": id, "method": method, "params": params
        }));
    }

    fn watch_children(&self, session: Option<&str>, enabled: bool) {
        let mut params = json!({
            "autoAttach": enabled, "flatten": true, "waitForDebuggerOnStart": false
        });
        if enabled {
            params["filter"] = json!([{"type": "iframe"}, {"exclude": true}]);
        }
        self.send_to(session, "Target.setAutoAttach", params);
    }

    fn network_state(kbps: u32) -> Value {
        // Reserve fixed audio/framing overhead (~120 kbps) plus 15% TCP/UI headroom
        // so adaptive video players pick a bitrate that never saturates the viewer's
        // last-mile link alongside audio and vector UI. CDP takes bytes/s.
        let throughput = if kbps == 0 {
            -1
        } else {
            let budget_kbps = (kbps.saturating_sub(120).saturating_mul(85) / 100)
                .max(128)
                .min(kbps);
            i64::from(budget_kbps) * 125
        };
        json!({
            "offline": false, "latency": 0,
            "downloadThroughput": throughput,
            "uploadThroughput": -1
        })
    }

    pub(crate) fn set_downlink(&self, kbps: u32) {
        let mut targets = self.network.lock().unwrap();
        if targets.kbps == kbps {
            return;
        }
        let was_enabled = targets.kbps != 0;
        targets.kbps = kbps;
        let mut settings = Self::network_state(kbps);
        self.send("Network.overrideNetworkState", settings.clone());
        for id in &targets.children {
            self.send_to(Some(id), "Network.overrideNetworkState", settings.clone());
        }
        let mut rules = Vec::new();
        if kbps != 0 {
            settings["urlPattern"] = json!("");
            rules.push(settings);
        }
        self.send(
            "Network.emulateNetworkConditionsByRule",
            json!({"matchedNetworkConditions": rules}),
        );
        if !was_enabled || kbps == 0 {
            self.watch_children(None, kbps != 0);
            targets.children.clear();
        }
    }

    pub(crate) fn handle_network_target(&self, event: &Value) -> bool {
        let Some(id) = event.pointer("/params/sessionId").and_then(Value::as_str) else {
            return false;
        };
        match event.get("method").and_then(Value::as_str) {
            Some("Target.detachedFromTarget") => self.network.lock().unwrap().children.remove(id),
            Some("Target.attachedToTarget")
                if event
                    .pointer("/params/targetInfo/type")
                    .and_then(Value::as_str)
                    == Some("iframe") =>
            {
                let mut targets = self.network.lock().unwrap();
                if targets.kbps == 0 {
                    return false;
                }
                targets.children.insert(id.to_owned());
                self.send_to(
                    Some(id),
                    "Network.overrideNetworkState",
                    Self::network_state(targets.kbps),
                );
                self.watch_children(Some(id), true);
                true
            }
            _ => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_download_budget_and_a_clean_detach_for_embedded_players() {
        let (cdp, mut commands) = Cdp::new();
        cdp.set_downlink(2000);
        assert!(cdp.handle_network_target(&json!({
            "method": "Target.attachedToTarget",
            "params": {"sessionId": "player", "targetInfo": {"type": "iframe"}}
        })));
        let mut rules = 0;
        let mut player_rate = None;
        while let Ok(message) = commands.try_recv() {
            if message["method"] == "Network.emulateNetworkConditionsByRule" {
                rules += 1;
                assert!(message.get("sessionId").is_none());
                assert_eq!(
                    message["params"]["matchedNetworkConditions"][0]["downloadThroughput"],
                    199_750
                );
            }
            if message["sessionId"] == "player"
                && message["method"] == "Network.overrideNetworkState"
            {
                player_rate = message["params"]["downloadThroughput"].as_i64();
            }
        }
        assert_eq!(rules, 1);
        assert_eq!(player_rate, Some(199_750));

        cdp.set_downlink(0);
        let mut detached = false;
        let mut cleared = false;
        while let Ok(message) = commands.try_recv() {
            if message["method"] == "Network.emulateNetworkConditionsByRule" {
                cleared = message["params"]["matchedNetworkConditions"] == json!([]);
            }
            if message["method"] == "Target.setAutoAttach" {
                assert!(message["params"].get("filter").is_none());
                detached = message["params"]["autoAttach"] == false;
            }
        }
        assert!(detached && cleared);
    }
}
