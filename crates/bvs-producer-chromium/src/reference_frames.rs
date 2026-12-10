//! Chromium's side of what a viewer saw: a ring of small JPEGs of the tab, as Chromium
//! rendered it, taken while a viewer watches (`ChromiumSession::run_reference_frames`).
//! Each is tagged with the `frame_seq` of the latest `SceneFrame` the viewers had been sent,
//! which is what a viewer's flight recording logs per display frame, so the two line up
//! (docs/RECORDING.md).
//!
//! When a viewer presses Report, `freeze` keeps what the ring holds and captures at full rate
//! for `BURST` more; once that is over the frozen frames wait, under an id, for the report to
//! fetch them. Nothing here runs without a viewer.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use serde_json::json;

use crate::cdp::Cdp;
use crate::session_sink::{SessionSink, now_epoch_ms};

/// How often the ring takes a frame while a viewer watches a changing page.
const INTERVAL: Duration = Duration::from_millis(333);
const JPEG_QUALITY: u32 = 50;
/// Taking a screenshot makes Chromium draw a frame or two of its own: the page counts as
/// changing only when more scenes than that came since the last capture, so a still page is
/// left alone.
const SCENES_A_CAPTURE_DRAWS: u64 = 3;

/// How far back the ring reaches.
pub const WINDOW_MS: u64 = 12_000;
/// What the ring holds at most.
const MAX_BYTES: usize = 8 << 20;
/// How long a report's freeze keeps capturing after the press.
pub const BURST_MS: u64 = 3_000;
/// How long frozen frames wait for their report.
const FROZEN_TTL_MS: u64 = 15 * 60_000;
/// Frozen sets kept at once (reports are rate-limited well below this).
const MAX_FROZEN: usize = 4;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReferenceFrame {
    /// When it was captured (epoch ms).
    pub at_ms: u64,
    /// The latest `SceneFrame` sent to viewers when it was captured.
    pub scene_seq: u64,
    pub width: u32,
    pub height: u32,
    pub jpeg: Vec<u8>,
}

/// The frames of one report, and Chromium's full-size screenshot from the press.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Frozen {
    pub id: String,
    pub pressed_ms: u64,
    pub frames: Vec<ReferenceFrame>,
    pub reference_png: Option<Vec<u8>>,
}

#[derive(Debug)]
struct Freeze {
    set: Frozen,
    /// Captures until then (epoch ms), then the set is complete.
    until_ms: u64,
}

#[derive(Debug, Default)]
pub struct ReferenceFrames {
    ring: VecDeque<ReferenceFrame>,
    bytes: usize,
    freezes: Vec<Freeze>,
}

/// What a report's fetch of frozen frames finds.
#[derive(Debug, PartialEq)]
pub enum FrozenLookup<'a> {
    Ready(&'a Frozen),
    /// Still capturing for `remaining_ms`.
    Capturing { remaining_ms: u64 },
    Unknown,
}

impl ReferenceFrames {
    pub fn push(&mut self, frame: ReferenceFrame) {
        let now = frame.at_ms;
        self.bytes += frame.jpeg.len();
        self.ring.push_back(frame);
        while let Some(front) = self.ring.front() {
            if self.bytes <= MAX_BYTES && now.saturating_sub(front.at_ms) <= WINDOW_MS {
                break;
            }
            self.bytes -= front.jpeg.len();
            self.ring.pop_front();
        }
    }

    /// Whether a freeze is capturing at full rate now.
    pub fn bursting(&self, now_ms: u64) -> bool {
        self.freezes.iter().any(|f| now_ms < f.until_ms)
    }

    /// Starts a report's freeze: what the ring holds now and what comes in the next `BURST_MS`.
    pub fn freeze(&mut self, id: String, now_ms: u64, reference_png: Option<Vec<u8>>) {
        self.expire(now_ms);
        if self.freezes.len() >= MAX_FROZEN {
            self.freezes.remove(0);
        }
        self.freezes.push(Freeze {
            set: Frozen {
                id,
                pressed_ms: now_ms,
                frames: Vec::new(),
                reference_png,
            },
            until_ms: now_ms + BURST_MS,
        });
    }

    /// Completes the freezes whose burst is over, as of `now_ms`.
    pub fn settle(&mut self, now_ms: u64) {
        for f in &mut self.freezes {
            if f.set.frames.is_empty() && now_ms >= f.until_ms {
                let from = f.set.pressed_ms.saturating_sub(WINDOW_MS);
                f.set.frames = self
                    .ring
                    .iter()
                    .filter(|r| r.at_ms >= from && r.at_ms <= f.until_ms)
                    .cloned()
                    .collect();
            }
        }
        self.expire(now_ms);
    }

    pub fn lookup(&self, id: &str, now_ms: u64) -> FrozenLookup<'_> {
        match self.freezes.iter().find(|f| f.set.id == id) {
            Some(f) if now_ms < f.until_ms => FrozenLookup::Capturing {
                remaining_ms: f.until_ms - now_ms,
            },
            Some(f) => FrozenLookup::Ready(&f.set),
            None => FrozenLookup::Unknown,
        }
    }

    fn expire(&mut self, now_ms: u64) {
        self.freezes
            .retain(|f| now_ms.saturating_sub(f.set.pressed_ms) < FROZEN_TTL_MS);
    }
}

/// Takes the ring's frames for as long as the session lives: a few a second while a viewer
/// watches and the page changes, back to back while a report's freeze lasts, none otherwise.
/// `BROWSISH_REFERENCE_FRAMES=0` keeps none (to measure what keeping them costs, or to stop it),
/// and neither does a Chromium that does not rasterize (`chromium_rasterizes`).
pub(crate) async fn run(cdp: Cdp, sink: Arc<SessionSink>, frames: Arc<Mutex<ReferenceFrames>>) {
    if std::env::var("BROWSISH_REFERENCE_FRAMES").is_ok_and(|v| v == "0") || !chromium_rasterizes() {
        return;
    }
    // The scene seq once the last capture was over; captures draw scenes of their own.
    let mut seq_after_capture = 0u64;
    loop {
        let bursting = frames.lock().unwrap().bursting(now_epoch_ms());
        if !bursting {
            tokio::time::sleep(INTERVAL).await;
        }
        let bursting = bursting || frames.lock().unwrap().bursting(now_epoch_ms());
        let seq = sink.latest_scene_seq();
        // A count that went back started over (another renderer): that is a change too.
        let changed = seq < seq_after_capture || seq >= seq_after_capture + SCENES_A_CAPTURE_DRAWS;
        if bursting || (changed && sink.viewer_count() > 0) {
            match capture_frame(&cdp).await {
                Ok((width, height, jpeg)) => {
                    seq_after_capture = sink.latest_scene_seq();
                    frames.lock().unwrap().push(ReferenceFrame {
                        at_ms: now_epoch_ms(),
                        scene_seq: seq_after_capture,
                        width,
                        height,
                        jpeg,
                    });
                }
                Err(err) => {
                    tracing::debug!(%err, "reference frame capture failed");
                    tokio::time::sleep(INTERVAL).await;
                }
            }
        }
        frames.lock().unwrap().settle(now_epoch_ms());
    }
}

/// Whether Chromium draws pixels at all. Browsish streams pages as display lists, so Chromium
/// skips rasterizing unless `BROWSISH_ENABLE_RASTER=1` (chromium/browsish_capture/browsish_main.cc
/// sets `BROWSISH_SKIP_RASTER` otherwise; the Cloudflare container enables it): without it every
/// screenshot is blank.
pub fn chromium_rasterizes() -> bool {
    !std::env::var("BROWSISH_SKIP_RASTER").is_ok_and(|v| v == "1")
}

/// A JPEG of the tab's viewport as Chromium renders it: `(width, height, jpeg)`.
///
/// At Chromium's own size, never scaled or clipped: a screenshot with a `clip` (and its
/// `scale`) makes Chromium draw the page at that size, and Browsish streams what Chromium
/// draws, so every viewer would see the page flash small. Those who want it smaller scale it.
pub(crate) async fn capture_frame(cdp: &Cdp) -> Result<(u32, u32, Vec<u8>), crate::ChromiumError> {
    let shot = cdp
        .call(
            "Page.captureScreenshot",
            json!({
                "format": "jpeg",
                "quality": JPEG_QUALITY,
                "optimizeForSpeed": true,
                "captureBeyondViewport": false,
            }),
        )
        .await?;
    let data = shot["data"]
        .as_str()
        .ok_or_else(|| crate::ChromiumError::Cdp("Page.captureScreenshot missing data".into()))?;
    let jpeg = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| crate::ChromiumError::Cdp(format!("invalid screenshot base64: {e}")))?;
    let (width, height) =
        jpeg_size(&jpeg).ok_or_else(|| crate::ChromiumError::Cdp("the screenshot is not a JPEG".into()))?;
    Ok((width, height, jpeg))
}

/// A JPEG's `(width, height)`, from its start-of-frame segment.
fn jpeg_size(jpeg: &[u8]) -> Option<(u32, u32)> {
    if jpeg.get(..2)? != [0xFF, 0xD8] {
        return None;
    }
    let mut at = 2;
    while at + 9 < jpeg.len() {
        if jpeg[at] != 0xFF {
            return None;
        }
        let marker = jpeg[at + 1];
        let len = usize::from(u16::from_be_bytes([jpeg[at + 2], jpeg[at + 3]]));
        // SOF0..SOF15, but not DHT (C4), JPG (C8) or DAC (CC).
        if (0xC0..=0xCF).contains(&marker) && !matches!(marker, 0xC4 | 0xC8 | 0xCC) {
            let h = u16::from_be_bytes([jpeg[at + 5], jpeg[at + 6]]);
            let w = u16::from_be_bytes([jpeg[at + 7], jpeg[at + 8]]);
            return Some((u32::from(w), u32::from(h)));
        }
        at += 2 + len;
    }
    None
}

/// Frozen frames as a report stores them (`chromium.brf`):
/// `"BRF1"` | u32 manifest length | manifest (UTF-8 JSON) | the JPEGs, in order.
/// The manifest: `{ "pressedAtMs", "frames": [{ "atMs", "sceneSeq", "width", "height", "bytes" }] }`.
pub fn encode_frozen(set: &Frozen) -> Vec<u8> {
    let frames: Vec<serde_json::Value> = set
        .frames
        .iter()
        .map(|f| {
            serde_json::json!({
                "atMs": f.at_ms,
                "sceneSeq": f.scene_seq,
                "width": f.width,
                "height": f.height,
                "bytes": f.jpeg.len(),
            })
        })
        .collect();
    let manifest = serde_json::json!({ "pressedAtMs": set.pressed_ms, "frames": frames }).to_string();
    let jpeg_bytes: usize = set.frames.iter().map(|f| f.jpeg.len()).sum();
    let mut out = Vec::with_capacity(8 + manifest.len() + jpeg_bytes);
    out.extend_from_slice(b"BRF1");
    out.extend_from_slice(&(manifest.len() as u32).to_le_bytes());
    out.extend_from_slice(manifest.as_bytes());
    for f in &set.frames {
        out.extend_from_slice(&f.jpeg);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(at_ms: u64, seq: u64, size: usize) -> ReferenceFrame {
        ReferenceFrame {
            at_ms,
            scene_seq: seq,
            width: 640,
            height: 400,
            jpeg: vec![seq as u8; size],
        }
    }

    #[test]
    fn the_ring_keeps_its_window_and_its_size() {
        let mut r = ReferenceFrames::default();
        for i in 0..100u64 {
            r.push(frame(i * 250, i, 1000));
        }
        let first = r.ring.front().unwrap().at_ms;
        assert!(99 * 250 - first <= WINDOW_MS, "only the last {WINDOW_MS} ms");
        assert_eq!(r.ring.len(), (WINDOW_MS / 250) as usize + 1);

        let mut big = ReferenceFrames::default();
        for i in 0..20u64 {
            big.push(frame(i, i, 1 << 20));
        }
        assert!(big.bytes <= MAX_BYTES);
        assert_eq!(big.ring.back().unwrap().scene_seq, 19, "the newest stays");
    }

    #[test]
    fn a_freeze_keeps_the_seconds_before_and_the_burst_after() {
        let mut r = ReferenceFrames::default();
        r.push(frame(1_000, 1, 10)); // older than the window at the press
        for i in 0..10u64 {
            r.push(frame(10_000 + i * 500, 10 + i, 10));
        }
        r.freeze("a".into(), 14_000, Some(vec![1, 2, 3]));
        assert!(r.bursting(14_500));
        assert_eq!(r.lookup("a", 15_000), FrozenLookup::Capturing { remaining_ms: 2_000 });
        r.push(frame(16_000, 30, 10)); // the burst
        r.push(frame(17_500, 31, 10)); // after it
        r.settle(17_500);
        assert!(!r.bursting(17_500));
        let FrozenLookup::Ready(set) = r.lookup("a", 17_500) else {
            panic!("the freeze is complete");
        };
        let seqs: Vec<u64> = set.frames.iter().map(|f| f.scene_seq).collect();
        assert_eq!(seqs, vec![10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 30]);
        assert_eq!(set.reference_png.as_deref(), Some(&[1, 2, 3][..]));
        assert_eq!(r.lookup("b", 17_500), FrozenLookup::Unknown);

        r.settle(14_000 + FROZEN_TTL_MS);
        assert_eq!(r.lookup("a", 14_000 + FROZEN_TTL_MS), FrozenLookup::Unknown, "it expires");
    }

    #[test]
    fn a_jpegs_size_comes_from_its_frame_header() {
        // SOI, an APP0 segment, then SOF0 for 1403x824.
        let mut jpeg = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00];
        jpeg.extend_from_slice(&[0xFF, 0xC0, 0x00, 0x11, 0x08, 0x03, 0x38, 0x05, 0x7B, 0x03]);
        jpeg.extend_from_slice(&[0; 12]);
        assert_eq!(jpeg_size(&jpeg), Some((1403, 824)));
        assert_eq!(jpeg_size(b"not a jpeg"), None);
    }

    #[test]
    fn frozen_frames_encode_with_a_manifest() {
        let set = Frozen {
            id: "a".into(),
            pressed_ms: 7,
            frames: vec![frame(5, 3, 2), frame(6, 4, 3)],
            reference_png: None,
        };
        let out = encode_frozen(&set);
        assert_eq!(&out[..4], b"BRF1");
        let len = u32::from_le_bytes(out[4..8].try_into().unwrap()) as usize;
        let manifest: serde_json::Value = serde_json::from_slice(&out[8..8 + len]).unwrap();
        assert_eq!(manifest["pressedAtMs"], 7);
        assert_eq!(manifest["frames"][1]["sceneSeq"], 4);
        assert_eq!(manifest["frames"][1]["bytes"], 3);
        assert_eq!(&out[8 + len..], &[3, 3, 4, 4, 4]);
    }
}
