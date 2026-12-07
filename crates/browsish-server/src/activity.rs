//! Whether this browser is in use, as its host (the Cloudflare Durable Object) asks through
//! `GET /api/activity` to decide when to put it to sleep.
//!
//! Two clocks answer two questions:
//!
//! - *activity*: anything at all happened, a viewer connecting or leaving or sending a frame.
//!   With no viewers connected, a quiet activity clock means nobody is coming back soon.
//! - *input*: someone used the browser: a key, a click, a scroll, a navigation, a CDP command,
//!   an API call that changes it. A viewer left open in a tab nobody looks at keeps sending
//!   frames of its own (its size, media feedback), so only this clock tells that it is idle.
//!   A tab playing audio counts as in use too: someone may be listening.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

pub(crate) fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub(crate) struct Activity {
    clients: AtomicUsize,
    last_activity_ms: AtomicU64,
    last_input_ms: AtomicU64,
}

impl Activity {
    /// A browser that just started: its start is both its last activity and its last input
    /// (someone asked for it).
    pub(crate) fn new() -> Self {
        let now = now_epoch_ms();
        Self {
            clients: AtomicUsize::new(0),
            last_activity_ms: AtomicU64::new(now),
            last_input_ms: AtomicU64::new(now),
        }
    }

    /// Something happened, though not necessarily anyone using the browser.
    pub(crate) fn touch(&self) {
        self.last_activity_ms.store(now_epoch_ms(), Ordering::Relaxed);
    }

    /// Someone used the browser.
    pub(crate) fn record_input(&self) {
        let now = now_epoch_ms();
        self.last_activity_ms.store(now, Ordering::Relaxed);
        self.last_input_ms.store(now, Ordering::Relaxed);
    }

    /// Counts a connected client for as long as the returned guard lives.
    pub(crate) fn enter_client(self: &Arc<Self>) -> ClientGuard {
        self.clients.fetch_add(1, Ordering::AcqRel);
        self.touch();
        ClientGuard {
            activity: Arc::clone(self),
        }
    }

    /// The `/api/activity` answer, given when any tab last played audio.
    pub(crate) fn report(&self, last_audio_ms: u64) -> Value {
        let now = now_epoch_ms();
        let last_activity_ms = self.last_activity_ms.load(Ordering::Relaxed);
        let last_input_ms = self.last_input_ms.load(Ordering::Relaxed).max(last_audio_ms);
        json!({
            "active_clients": self.clients.load(Ordering::Acquire),
            "last_activity_ms": last_activity_ms,
            "idle_ms": now.saturating_sub(last_activity_ms),
            "last_input_ms": last_input_ms,
        })
    }
}

/// A connected client, counted until dropped.
pub(crate) struct ClientGuard {
    activity: Arc<Activity>,
}

impl Drop for ClientGuard {
    fn drop(&mut self) {
        self.activity.clients.fetch_sub(1, Ordering::AcqRel);
        self.activity.touch();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set_clocks(activity: &Activity, last_activity_ms: u64, last_input_ms: u64) {
        activity.last_activity_ms.store(last_activity_ms, Ordering::Relaxed);
        activity.last_input_ms.store(last_input_ms, Ordering::Relaxed);
    }

    #[test]
    fn clients_are_counted_while_their_guards_live() {
        let activity = Arc::new(Activity::new());
        let first = activity.enter_client();
        let second = activity.enter_client();
        assert_eq!(activity.report(0)["active_clients"], 2);
        drop(first);
        assert_eq!(activity.report(0)["active_clients"], 1);
        drop(second);
        assert_eq!(activity.report(0)["active_clients"], 0);
    }

    #[test]
    fn a_connected_viewer_is_activity_but_not_input() {
        let activity = Arc::new(Activity::new());
        set_clocks(&activity, 1, 1);
        let _viewer = activity.enter_client();
        activity.touch();
        let report = activity.report(0);
        assert!(report["last_activity_ms"].as_u64().unwrap() > 1);
        assert_eq!(report["last_input_ms"], 1);
    }

    #[test]
    fn input_is_also_activity() {
        let activity = Activity::new();
        set_clocks(&activity, 1, 1);
        activity.record_input();
        let report = activity.report(0);
        assert!(report["last_input_ms"].as_u64().unwrap() > 1);
        assert_eq!(report["last_input_ms"], report["last_activity_ms"]);
    }

    #[test]
    fn audio_more_recent_than_any_input_counts_as_input() {
        let activity = Activity::new();
        set_clocks(&activity, 10, 10);
        assert_eq!(activity.report(500)["last_input_ms"], 500);
        assert_eq!(activity.report(5)["last_input_ms"], 10);
    }
}
