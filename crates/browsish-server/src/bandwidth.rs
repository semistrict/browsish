//! The remote player measures segment downloads in Chromium. Limit them to what every
//! viewer of that tab can receive, including spectators. The fallback encoder is shared
//! by the browser, so it gets the minimum across tabs.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use bvs_producer_chromium::ChromiumSession;
use serde_json::json;

use crate::chrome_api::ChromeBridge;

#[derive(Default)]
pub(crate) struct ViewerLinks(Mutex<HashMap<u32, (u32, u32)>>);

impl ViewerLinks {
    /// Slowest measured viewer downlink across all open tabs (kbps), or 0 when unmeasured.
    pub(crate) fn browser_kbps(&self) -> u32 {
        rates(&self.0.lock().unwrap()).browser
    }
}

#[derive(Default, Debug, PartialEq)]
struct Rates {
    browser: u32,
    tabs: HashMap<u32, u32>,
}

fn rates(links: &HashMap<u32, (u32, u32)>) -> Rates {
    let mut result = Rates::default();
    for &(tab, kbps) in links.values() {
        if kbps == 0 {
            continue;
        }
        let rate = result.tabs.entry(tab).or_insert(kbps);
        *rate = (*rate).min(kbps);
    }
    result.browser = result.tabs.values().min().copied().unwrap_or_default();
    result
}

/// A connection's report follows it across tab switches and goes away even on cancellation.
pub(crate) struct ViewerLink<'a> {
    peer: u32,
    links: &'a ViewerLinks,
    bridge: &'a ChromeBridge,
    tab: Option<(u32, Arc<ChromiumSession>)>,
    kbps: u32,
}

impl<'a> ViewerLink<'a> {
    pub(crate) fn new(peer: u32, state: &'a crate::AppState) -> Self {
        Self {
            peer,
            links: &state.viewer_links,
            bridge: &state.chrome_bridge,
            tab: None,
            kbps: 0,
        }
    }

    pub(crate) fn watching(&mut self, next: Option<(u32, &Arc<ChromiumSession>)>) {
        if self.tab.as_ref().map(|t| t.0) == next.map(|t| t.0) {
            return;
        }
        let previous = self.tab.take();
        self.tab = next.map(|(id, session)| (id, session.clone()));
        self.publish(previous.as_ref(), 0, 0);
    }

    pub(crate) fn report(&mut self, kbps: u32, codecs: u8, keyframe: u64) {
        // Zero means unknown. A keyframe request is not a link measurement.
        if keyframe == 0 {
            self.kbps = if kbps == 0 {
                0
            } else {
                kbps.clamp(256, 100_000)
            };
        }
        self.publish(None, codecs, keyframe);
    }

    fn publish(&self, previous: Option<&(u32, Arc<ChromiumSession>)>, codecs: u8, keyframe: u64) {
        // Keep the sends under the same lock as the change. Otherwise concurrent viewers
        // can deliver the old rate after the new one. Both queues are non-blocking.
        let mut links = self.links.0.lock().unwrap();
        let before = rates(&links);
        if let Some((id, _)) = &self.tab {
            links.insert(self.peer, (*id, self.kbps));
        } else {
            links.remove(&self.peer);
        }
        let after = rates(&links);
        for (id, session) in previous.into_iter().chain(&self.tab) {
            if before.tabs.get(id) != after.tabs.get(id) {
                session.apply_last_mile_kbps(after.tabs.get(id).copied().unwrap_or(0));
            }
        }
        if before.browser != after.browser || codecs != 0 || keyframe != 0 {
            self.bridge.send_fire_and_forget(json!({
                "cmd": "media_hints",
                "target_kbps": after.browser,
                "supported_codecs": codecs,
                "request_keyframe_surface_id": keyframe as f64,
            }));
        }
    }
}

impl Drop for ViewerLink<'_> {
    fn drop(&mut self) {
        self.watching(None);
    }
}

/// A short back-to-back transfer. No caches, compression or retries at the application layer.
pub(crate) async fn probe() -> impl axum::response::IntoResponse {
    static BODY: [u8; 192 * 1024] = [0; 192 * 1024];
    (
        [
            ("content-type", "application/octet-stream"),
            ("content-encoding", "identity"),
            ("cache-control", "no-store, no-transform"),
        ],
        &BODY[..],
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slowest_measured_viewer_follows_tab_changes_and_disconnects() {
        let mut links = HashMap::from([(1, (10, 2000)), (2, (10, 18000)), (3, (10, 0))]);
        assert_eq!(rates(&links).tabs[&10], 2000);
        links.insert(1, (11, 1000));
        assert_eq!(rates(&links).tabs, HashMap::from([(10, 18000), (11, 1000)]));
        assert_eq!(rates(&links).browser, 1000);
        links.remove(&1);
        assert_eq!(rates(&links).browser, 18000);
        links.remove(&2);
        assert_eq!(rates(&links), Rates::default());
    }
}
