//! Rolling `.brec` (`BRC1`) flight recorder for native macOS & iOS Metal sessions.
//!
//! Keeps the last 5–10 seconds of received BVS binary frames (by `Arc<[u8]>` reference,
//! zero copies), redacted viewer commands, flings, and drawn frames, cutting periodic
//! keyframes backed by a `ResourceMirror` (mirroring `client/src/recorder/`).
//!
//! Exports `BRC1` binary recordings that play back directly inside `ReportDialog`'s
//! `ReplayPlayer` and the admin `replay.html` viewer.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use bvs_proto::{ServerMessage, TextureCodec};
use serde_json::{Value, json};

const MAGIC: &[u8; 4] = b"BRC1";
const RECORDING_VERSION: u32 = 1;
const KEYFRAME_INTERVAL_MS: f64 = 5_000.0;
const MAX_GOP_FRAMES: usize = 120;

pub const DEFAULT_RECORDER_MAX_BYTES: usize = 64 * 1024 * 1024;
pub const IOS_RECORDER_MAX_BYTES: usize = 32 * 1024 * 1024;

/// Commands whose string arguments carry user-typed text and are blanked before recording.
const TEXT_COMMANDS: &[&str] = &[
    "key",
    "clipboardPaste",
    "findInPage",
    "a11yAction",
    "presenceUpdate",
    "sendCollabAction",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u8)]
enum Rank {
    Font = 0,
    Image = 1,
    ExternalTexture = 2,
    DisplayList = 3,
    VideoConfig = 4,
    VideoGop = 5,
    VideoPresent = 6,
    Scene = 7,
    Meta = 8,
    Tabs = 9,
    CursorRegions = 10,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum SlotKey {
    Font(u64),
    Image(u64),
    DisplayList(u64),
    ExternalTexture(u64),
    VideoConfig(u64),
    VideoGop(u64),
    VideoPresent(u64),
    Scene,
    Meta,
    Tabs,
    CursorRegions,
}

#[derive(Clone)]
struct Slot {
    rank: Rank,
    /// Ordering within a rank. For display lists, higher ids come first (shader children first).
    order_desc: bool,
    order_id: u64,
    frames: Vec<Arc<[u8]>>,
}

/// Counts each unique `Arc<[u8]>` frame once across the mirror, keyframes, and log.
#[derive(Default)]
struct BufferRefs {
    counts: HashMap<usize, (usize, usize)>, // ptr -> (refcount, byte_len)
    total_bytes: usize,
}

impl BufferRefs {
    fn retain(&mut self, frame: &Arc<[u8]>) {
        let key = Arc::as_ptr(frame) as *const u8 as usize;
        let len = frame.len();
        let entry = self.counts.entry(key).or_insert_with(|| {
            self.total_bytes = self.total_bytes.saturating_add(len);
            (0, len)
        });
        entry.0 += 1;
    }

    fn release(&mut self, frame: &Arc<[u8]>) {
        let key = Arc::as_ptr(frame) as *const u8 as usize;
        if let Some(entry) = self.counts.get_mut(&key) {
            entry.0 = entry.0.saturating_sub(1);
            if entry.0 == 0 {
                let len = entry.1;
                self.counts.remove(&key);
                self.total_bytes = self.total_bytes.saturating_sub(len);
            }
        }
    }

    fn bytes(&self) -> usize {
        self.total_bytes
    }

    fn clear(&mut self) {
        self.counts.clear();
        self.total_bytes = 0;
    }
}

#[derive(Default)]
struct ResourceMirror {
    slots: HashMap<SlotKey, Slot>,
    held_bytes: usize,
}

impl ResourceMirror {
    fn set(
        &mut self,
        key: SlotKey,
        rank: Rank,
        order_id: u64,
        order_desc: bool,
        frame: Arc<[u8]>,
        refs: &mut BufferRefs,
    ) {
        self.delete(&key, refs);
        self.held_bytes = self.held_bytes.saturating_add(frame.len());
        refs.retain(&frame);
        self.slots.insert(
            key,
            Slot {
                rank,
                order_desc,
                order_id,
                frames: vec![frame],
            },
        );
    }

    fn delete(&mut self, key: &SlotKey, refs: &mut BufferRefs) {
        if let Some(old) = self.slots.remove(key) {
            for f in &old.frames {
                self.held_bytes = self.held_bytes.saturating_sub(f.len());
                refs.release(f);
            }
        }
    }

    fn drop_surface(&mut self, surface_id: u64, refs: &mut BufferRefs) {
        self.delete(&SlotKey::ExternalTexture(surface_id), refs);
        self.delete(&SlotKey::VideoConfig(surface_id), refs);
        self.delete(&SlotKey::VideoGop(surface_id), refs);
        self.delete(&SlotKey::VideoPresent(surface_id), refs);
    }

    fn observe_display_list(&mut self, dl_id: u64, frame: Arc<[u8]>, refs: &mut BufferRefs) {
        self.set(
            SlotKey::DisplayList(dl_id),
            Rank::DisplayList,
            dl_id,
            true,
            frame,
            refs,
        );
    }

    fn observe_image(&mut self, image_id: u64, frame: Arc<[u8]>, refs: &mut BufferRefs) {
        self.set(
            SlotKey::Image(image_id),
            Rank::Image,
            image_id,
            false,
            frame,
            refs,
        );
    }

    fn observe_message(&mut self, msg: &ServerMessage, frame: Arc<[u8]>, refs: &mut BufferRefs) {
        match msg {
            ServerMessage::DefineFont { font_id, .. } => {
                self.set(SlotKey::Font(*font_id), Rank::Font, *font_id, false, frame, refs);
            }
            ServerMessage::DefineImage { image_id, .. } => {
                self.observe_image(*image_id, frame, refs);
            }
            ServerMessage::DefineDisplayList { display_list_id, .. } => {
                self.observe_display_list(*display_list_id, frame, refs);
            }
            ServerMessage::EvictResources {
                fonts,
                images,
                display_lists,
            } => {
                for &id in fonts {
                    self.delete(&SlotKey::Font(id), refs);
                }
                for &id in images {
                    self.delete(&SlotKey::Image(id), refs);
                }
                for &id in display_lists {
                    self.delete(&SlotKey::DisplayList(id), refs);
                }
            }
            ServerMessage::ConfigureExternalVideo { surface_id, .. } => {
                self.drop_surface(*surface_id, refs);
                self.set(
                    SlotKey::VideoConfig(*surface_id),
                    Rank::VideoConfig,
                    *surface_id,
                    false,
                    frame,
                    refs,
                );
            }
            ServerMessage::UpdateExternalTexture {
                surface_id,
                codec,
                is_keyframe,
                ..
            } => {
                let is_still = matches!(
                    codec,
                    TextureCodec::Jpeg | TextureCodec::Webp | TextureCodec::Png | TextureCodec::Rgba8888
                );
                if is_still {
                    self.drop_surface(*surface_id, refs);
                    self.set(
                        SlotKey::ExternalTexture(*surface_id),
                        Rank::ExternalTexture,
                        *surface_id,
                        false,
                        frame,
                        refs,
                    );
                } else if *is_keyframe {
                    self.delete(&SlotKey::ExternalTexture(*surface_id), refs);
                    self.set(
                        SlotKey::VideoGop(*surface_id),
                        Rank::VideoGop,
                        *surface_id,
                        false,
                        frame,
                        refs,
                    );
                } else if let Some(gop) = self.slots.get_mut(&SlotKey::VideoGop(*surface_id)) {
                    if gop.frames.len() < MAX_GOP_FRAMES {
                        self.held_bytes = self.held_bytes.saturating_add(frame.len());
                        refs.retain(&frame);
                        gop.frames.push(frame);
                    }
                }
            }
            ServerMessage::PresentExternalTexture { surface_id, .. } => {
                self.set(
                    SlotKey::VideoPresent(*surface_id),
                    Rank::VideoPresent,
                    *surface_id,
                    false,
                    frame,
                    refs,
                );
            }
            ServerMessage::SceneFrame { .. } => {
                self.set(SlotKey::Scene, Rank::Scene, 0, false, frame, refs);
            }
            ServerMessage::PageMeta { .. } => {
                self.set(SlotKey::Meta, Rank::Meta, 0, false, frame, refs);
            }
            ServerMessage::TabList { .. } => {
                self.set(SlotKey::Tabs, Rank::Tabs, 0, false, frame, refs);
            }
            ServerMessage::CursorRegions { .. } => {
                self.set(
                    SlotKey::CursorRegions,
                    Rank::CursorRegions,
                    0,
                    false,
                    frame,
                    refs,
                );
            }
            _ => {}
        }
    }

    fn snapshot(&self, refs: &mut BufferRefs) -> Vec<Slot> {
        let mut out = Vec::with_capacity(self.slots.len());
        for slot in self.slots.values() {
            for f in &slot.frames {
                refs.retain(f);
            }
            out.push(slot.clone());
        }
        out
    }

    fn clear(&mut self, refs: &mut BufferRefs) {
        for slot in self.slots.values() {
            for f in &slot.frames {
                refs.release(f);
            }
        }
        self.slots.clear();
        self.held_bytes = 0;
    }
}

enum RecordedEntry {
    ServerFrame {
        t_ms: f64,
        frame: Arc<[u8]>,
    },
    Command {
        t_ms: f64,
        name: String,
        args: Vec<Value>,
    },
    Fling {
        t_ms: f64,
        x: f32,
        y: f32,
        vx: f32,
        vy: f32,
    },
    Draw {
        t_ms: f64,
        frame_seq: u64,
        scroll_x: f32,
        scroll_y: f32,
    },
}

struct HeldKeyframe {
    t_ms: f64,
    state: Value,
    settled: bool,
    slots: Vec<Slot>,
    log_index: usize,
}

pub struct FlightRecorder {
    started_at: Instant,
    max_bytes: usize,
    user_agent: String,
    refs: BufferRefs,
    mirror: ResourceMirror,
    log: Vec<RecordedEntry>,
    keyframes: Vec<HeldKeyframe>,
    stopped_reason: Option<String>,
}

impl FlightRecorder {
    pub fn new(max_bytes: usize, user_agent: impl Into<String>) -> Self {
        Self {
            started_at: Instant::now(),
            max_bytes: max_bytes.max(4 * 1024 * 1024),
            user_agent: user_agent.into(),
            refs: BufferRefs::default(),
            mirror: ResourceMirror::default(),
            log: Vec::new(),
            keyframes: Vec::new(),
            stopped_reason: None,
        }
    }

    pub fn started_at(&self) -> Instant {
        self.started_at
    }

    pub fn elapsed_ms(&self, now: Instant) -> f64 {
        now.saturating_duration_since(self.started_at)
            .as_secs_f64()
            * 1000.0
    }

    pub fn reset(&mut self) {
        self.mirror.clear(&mut self.refs);
        for kf in self.keyframes.drain(..) {
            for slot in &kf.slots {
                for f in &slot.frames {
                    self.refs.release(f);
                }
            }
        }
        for entry in self.log.drain(..) {
            if let RecordedEntry::ServerFrame { frame, .. } = entry {
                self.refs.release(&frame);
            }
        }
        self.refs.clear();
        self.stopped_reason = None;
    }

    /// Records a `DefineDisplayList` as it came; if it came as a patch, `restored` is the frame of
    /// the whole display list, which a keyframe needs.
    pub fn record_raw_display_list(
        &mut self,
        dl_id: u64,
        frame: Arc<[u8]>,
        restored: Option<Arc<[u8]>>,
        now: Instant,
    ) {
        if self.stopped_reason.is_some() {
            return;
        }
        let whole = restored.unwrap_or_else(|| Arc::clone(&frame));
        self.mirror.observe_display_list(dl_id, whole, &mut self.refs);
        self.push_server_frame(frame, now);
    }

    pub fn record_decoded_image(&mut self, image_id: u64, frame: Arc<[u8]>, now: Instant) {
        if self.stopped_reason.is_some() {
            return;
        }
        self.mirror
            .observe_image(image_id, Arc::clone(&frame), &mut self.refs);
        self.push_server_frame(frame, now);
    }

    pub fn record_server_message(
        &mut self,
        msg: &ServerMessage,
        frame: Arc<[u8]>,
        now: Instant,
    ) {
        if self.stopped_reason.is_some() {
            return;
        }
        self.mirror
            .observe_message(msg, Arc::clone(&frame), &mut self.refs);
        self.push_server_frame(frame, now);
    }

    fn push_server_frame(&mut self, frame: Arc<[u8]>, now: Instant) {
        if !self.keyframes.is_empty() {
            self.refs.retain(&frame);
            self.log.push(RecordedEntry::ServerFrame {
                t_ms: self.elapsed_ms(now),
                frame,
            });
        }
        self.enforce_budget();
    }

    pub fn record_command(&mut self, name: &str, args: &[Value], now: Instant) {
        if self.stopped_reason.is_some() || self.keyframes.is_empty() {
            return;
        }
        let redacted_args: Vec<Value> = if TEXT_COMMANDS.contains(&name) {
            args.iter()
                .map(|a| {
                    if a.is_string() {
                        Value::String(String::new())
                    } else {
                        a.clone()
                    }
                })
                .collect()
        } else {
            args.to_vec()
        };
        self.log.push(RecordedEntry::Command {
            t_ms: self.elapsed_ms(now),
            name: name.to_owned(),
            args: redacted_args,
        });
    }

    pub fn record_fling(&mut self, x: f32, y: f32, vx: f32, vy: f32, now: Instant) {
        if self.stopped_reason.is_some() || self.keyframes.is_empty() {
            return;
        }
        self.log.push(RecordedEntry::Fling {
            t_ms: self.elapsed_ms(now),
            x,
            y,
            vx,
            vy,
        });
    }

    pub fn record_draw(
        &mut self,
        frame_seq: u64,
        scroll_x: f32,
        scroll_y: f32,
        settled: bool,
        now: Instant,
        capture_state: impl FnOnce(f64) -> Value,
    ) {
        if self.stopped_reason.is_some() {
            return;
        }
        let t_ms = self.elapsed_ms(now);
        if !self.keyframes.is_empty() {
            self.log.push(RecordedEntry::Draw {
                t_ms,
                frame_seq,
                scroll_x,
                scroll_y,
            });
        }

        let need_keyframe = match self.keyframes.last() {
            None => true,
            Some(last) => {
                let age = t_ms - last.t_ms;
                (age >= KEYFRAME_INTERVAL_MS && settled) || age >= KEYFRAME_INTERVAL_MS * 2.0
            }
        };
        if need_keyframe {
            self.cut_keyframe(t_ms, settled, capture_state(t_ms));
        }
    }

    fn cut_keyframe(&mut self, t_ms: f64, settled: bool, state: Value) {
        let slots = self.mirror.snapshot(&mut self.refs);
        let log_index = self.log.len();
        self.keyframes.push(HeldKeyframe {
            t_ms,
            state,
            settled,
            slots,
            log_index,
        });
        while self.keyframes.len() > 2 {
            self.drop_oldest_keyframe();
        }
        self.enforce_budget();
    }

    fn drop_oldest_keyframe(&mut self) {
        if self.keyframes.is_empty() {
            return;
        }
        let removed = self.keyframes.remove(0);
        for slot in &removed.slots {
            for f in &slot.frames {
                self.refs.release(f);
            }
        }
        let keep_from = self
            .keyframes
            .first()
            .map_or(self.log.len(), |kf| kf.log_index);
        if keep_from > 0 {
            let drained = self.log.drain(0..keep_from.min(self.log.len()));
            for entry in drained {
                if let RecordedEntry::ServerFrame { frame, .. } = entry {
                    self.refs.release(&frame);
                }
            }
            for kf in &mut self.keyframes {
                kf.log_index = kf.log_index.saturating_sub(keep_from);
            }
        }
    }

    fn enforce_budget(&mut self) {
        if self.mirror.held_bytes > self.max_bytes / 2 {
            self.reset();
            self.stopped_reason = Some(format!(
                "page resources exceeded {:.0} MB recording limit",
                self.max_bytes as f64 / (1024.0 * 1024.0)
            ));
            return;
        }
        while self.refs.bytes() > self.max_bytes && self.keyframes.len() > 1 {
            self.drop_oldest_keyframe();
        }
        if self.refs.bytes() > self.max_bytes && !self.keyframes.is_empty() {
            // Single interval grew too big: drop it and start fresh on the next draw.
            while !self.keyframes.is_empty() {
                self.drop_oldest_keyframe();
            }
        }
    }

    /// Exports the current rolling window as a `BRC1` binary recording (`client/src/recorder/recording.ts`).
    pub fn export_brec(&self, now: Instant) -> Result<Vec<u8>, String> {
        if let Some(reason) = &self.stopped_reason {
            return Err(reason.clone());
        }
        let Some(kf) = self.keyframes.first() else {
            return Err("nothing recorded yet".to_owned());
        };

        let mut blobs: Vec<Arc<[u8]>> = Vec::new();
        let mut blob_index: HashMap<usize, usize> = HashMap::new();
        let mut intern = |frame: &Arc<[u8]>| -> Value {
            let ptr = Arc::as_ptr(frame) as *const u8 as usize;
            let idx = *blob_index.entry(ptr).or_insert_with(|| {
                let i = blobs.len();
                blobs.push(Arc::clone(frame));
                i
            });
            json!({ "$b": idx })
        };

        // Put keyframe mirror slots in exact ResourceMirror apply order.
        let mut sorted_slots: Vec<&Slot> = kf.slots.iter().collect();
        sorted_slots.sort_by(|a, b| {
            a.rank.cmp(&b.rank).then_with(|| {
                if a.order_desc {
                    b.order_id.cmp(&a.order_id)
                } else {
                    a.order_id.cmp(&b.order_id)
                }
            })
        });
        let mut kf_frames = Vec::new();
        for slot in sorted_slots {
            for f in &slot.frames {
                kf_frames.push(intern(f));
            }
        }

        let mut log_json = Vec::with_capacity(self.log.len().saturating_sub(kf.log_index));
        for entry in self.log.iter().skip(kf.log_index) {
            match entry {
                RecordedEntry::ServerFrame { t_ms, frame } => {
                    log_json.push(json!({
                        "t": t_ms,
                        "kind": "input",
                        "input": {
                            "kind": "server",
                            "frame": intern(frame),
                        }
                    }));
                }
                RecordedEntry::Command { t_ms, name, args } => {
                    log_json.push(json!({
                        "t": t_ms,
                        "kind": "input",
                        "input": {
                            "kind": "command",
                            "name": name,
                            "args": args,
                        }
                    }));
                }
                RecordedEntry::Fling { t_ms, x, y, vx, vy } => {
                    log_json.push(json!({
                        "t": t_ms,
                        "kind": "input",
                        "input": {
                            "kind": "fling",
                            "x": x,
                            "y": y,
                            "vx": vx,
                            "vy": vy,
                        }
                    }));
                }
                RecordedEntry::Draw {
                    t_ms,
                    frame_seq,
                    scroll_x,
                    scroll_y,
                } => {
                    log_json.push(json!({
                        "t": t_ms,
                        "kind": "draw",
                        "print": {
                            "frameSeq": frame_seq,
                            "scrollX": scroll_x,
                            "scrollY": scroll_y,
                            "cameraY": 0.0,
                        }
                    }));
                }
            }
        }

        let exported_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs_f64() * 1000.0)
            .unwrap_or(0.0);

        let manifest = json!({
            "meta": {
                "version": RECORDING_VERSION,
                "exportedAtMs": exported_at_ms,
                "exportedAtPerfMs": self.elapsed_ms(now),
                "mode": "MainThread",
                "backend": "WebGL2",
                "nativeImageDecode": false,
                "forceSoftware": false,
                "userAgent": self.user_agent,
            },
            "keyframe": {
                "t": kf.t_ms,
                "frames": kf_frames,
                "state": kf.state,
                "nextOp": 1,
                "settled": kf.settled,
            },
            "log": log_json,
        });

        let manifest_bytes = serde_json::to_vec(&manifest)
            .map_err(|e| format!("failed to encode recording manifest: {e}"))?;
        let total_blob_bytes: usize = blobs.iter().map(|b| b.len()).sum();
        let mut out =
            Vec::with_capacity(4 + 4 + manifest_bytes.len() + 4 + blobs.len() * 4 + total_blob_bytes);
        out.extend_from_slice(MAGIC);
        out.extend_from_slice(&(manifest_bytes.len() as u32).to_le_bytes());
        out.extend_from_slice(&manifest_bytes);
        out.extend_from_slice(&(blobs.len() as u32).to_le_bytes());
        for b in &blobs {
            out.extend_from_slice(&(b.len() as u32).to_le_bytes());
        }
        for b in &blobs {
            out.extend_from_slice(b);
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bvs_proto::{LayerQuad, LayerQuadKind, Rect, encode_server_message};

    #[test]
    fn encodes_valid_brc1_with_keyframe_redacted_commands_and_deduped_blobs() {
        let mut rec = FlightRecorder::new(DEFAULT_RECORDER_MAX_BYTES, "Browsish-ios/0.2");
        let t0 = Instant::now();

        let dl_msg = ServerMessage::DefineDisplayList {
            display_list_id: 10,
            bounds: Rect::xywh(0.0, 0.0, 100.0, 100.0),
            ops: vec![],
        };
        let dl_frame: Arc<[u8]> = Arc::from(encode_server_message(&dl_msg));
        // It came as a patch: the log keeps the patch, a keyframe the whole display list.
        let patch: Arc<[u8]> = Arc::from(vec![0x42u8; 16]);
        rec.record_raw_display_list(10, Arc::clone(&patch), Some(Arc::clone(&dl_frame)), t0);

        let scene_msg = ServerMessage::SceneFrame {
            frame_seq: 1,
            ack_input_seq: 0,
            viewport_w: 390.0,
            viewport_h: 844.0,
            dpr: 3.0,
            clear_color: 0xffff_ffff,
            scroll_nodes: vec![],
            layers: vec![LayerQuad {
                layer_id: 1,
                kind: LayerQuadKind::DisplayList { display_list_id: 10 },
                transform: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
                scroll_id: 0,
                clip_scroll_id: 0,
                clip_rect: None,
                opacity: 1.0,
                blend_mode: bvs_proto::BlendMode::SrcOver,
                filter_blur_sigma: 0.0,
                backdrop_blur_sigma: 0.0,
                sticky: None,
            }],
            text_caret: None,
        };
        let scene_frame: Arc<[u8]> = Arc::from(encode_server_message(&scene_msg));
        rec.record_server_message(&scene_msg, Arc::clone(&scene_frame), t0);

        rec.record_draw(1, 0.0, 0.0, true, t0, |_| json!({ "viewport": { "w": 390, "h": 844, "dpr": 3 } }));
        rec.record_command("key", &[json!(0), json!(0), json!("KeyA"), json!("a"), json!("secret")], t0);
        rec.record_command("wheel", &[json!(100.0), json!(200.0), json!(0.0), json!(40.0)], t0);
        rec.record_fling(100.0, 200.0, 0.0, 1.5, t0);
        rec.record_draw(1, 0.0, 40.0, true, t0, |_| json!({}));

        let bytes = rec.export_brec(t0).expect("export_brec should succeed");
        assert_eq!(&bytes[0..4], b"BRC1");
        let manifest_len = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
        let manifest: Value = serde_json::from_slice(&bytes[8..8 + manifest_len]).unwrap();
        assert_eq!(manifest["meta"]["version"], 1);
        assert_eq!(manifest["meta"]["nativeImageDecode"], false);
        assert_eq!(manifest["keyframe"]["frames"].as_array().unwrap().len(), 2);
        // Key command string arguments must be blanked out.
        let log = manifest["log"].as_array().unwrap();
        assert_eq!(log[0]["input"]["name"], "key");
        assert_eq!(log[0]["input"]["args"][4], "");
        // Wheel + fling + draw follow in order.
        assert_eq!(log[1]["input"]["name"], "wheel");
        assert_eq!(log[2]["input"]["kind"], "fling");
        assert_eq!(log[3]["kind"], "draw");
        assert_eq!(log[3]["print"]["scrollY"], 40.0);
    }
}
