use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use bvs_proto::content_id;
use tokio::sync::mpsc;

static NEXT_SUBSCRIBER_ID: AtomicU64 = AtomicU64::new(1);

/// Tracks which content-addressed resources a connected WebSocket client already holds
/// across tab switches so switching tabs or re-attaching only sends the delta.
#[derive(Default)]
pub struct ClientKnownResources {
    pub fonts: HashMap<u64, u64>,
    pub images: HashSet<u64>,
    pub display_lists: HashMap<u64, u64>,
    pub external_textures: HashMap<u64, u64>,
}

struct ActiveSubscriber {
    id: u64,
    tx: mpsc::UnboundedSender<Vec<u8>>,
    known: Arc<Mutex<ClientKnownResources>>,
}

#[derive(Default)]
struct SessionSnapshot {
    fonts: HashMap<u64, (u64, Vec<u8>)>,
    images: HashMap<u64, Vec<u8>>,
    display_lists: HashMap<u64, (u64, Vec<u8>)>,
    external_textures: HashMap<u64, (u64, Vec<u8>)>,
    /// Keyframe-rooted GOPs for inter-frame video codecs (H.264/VP8/VP9) so
    /// reconnecting or tab-switching clients immediately decode a clean frame.
    external_texture_gops: HashMap<u64, (u64, Vec<Vec<u8>>)>,
    gop_clock: u64,
    latest_scene: Option<Vec<u8>>,
    latest_meta: Option<Vec<u8>>,
    latest_cursor_regions: Option<Vec<u8>>,
    latest_a11y: Option<Vec<u8>>,
}

/// Retains the latest resource snapshot of a live Chromium tab and fans out
/// live + delta-resynced BVS frames to all concurrently attached WebSocket clients.
pub struct SessionSink {
    state: Mutex<(SessionSnapshot, Vec<ActiveSubscriber>)>,
    on_meta_change: Option<mpsc::UnboundedSender<()>>,
}

impl SessionSink {
    pub fn new(on_meta_change: Option<mpsc::UnboundedSender<()>>) -> Self {
        Self {
            state: Mutex::new((SessionSnapshot::default(), Vec::new())),
            on_meta_change,
        }
    }

    /// Attaches a WebSocket client to this session and enqueues only the resources
    /// not already present in `known`, followed by the latest `SceneFrame` and `PageMeta`.
    /// Enqueuing under the lock guarantees strict FIFO ordering so live frames cannot
    /// overtake snapshot resource definitions. Existing subscribers remain attached.
    pub fn attach(
        &self,
        tx: mpsc::UnboundedSender<Vec<u8>>,
        known: Arc<Mutex<ClientKnownResources>>,
    ) -> u64 {
        let sub_id = NEXT_SUBSCRIBER_ID.fetch_add(1, Ordering::Relaxed);
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        subs.retain(|s| !s.tx.is_closed());

        let mut k = known.lock().unwrap();

        for (&font_id, (hash, frame)) in &snap.fonts {
            if k.fonts.get(&font_id) != Some(hash) {
                k.fonts.insert(font_id, *hash);
                let _ = tx.send(frame.clone());
            }
        }
        for (&image_id, frame) in &snap.images {
            if k.images.insert(image_id) {
                let _ = tx.send(frame.clone());
            }
        }
        // Send PictureShader child display lists (>= 0x5000...) before outer layer DLs (0x4000...).
        let mut dls: Vec<(u64, u64, &Vec<u8>)> = snap
            .display_lists
            .iter()
            .map(|(&id, (h, f))| (id, *h, f))
            .collect();
        dls.sort_by_key(|a| std::cmp::Reverse(a.0));
        for (dl_id, hash, frame) in dls {
            if k.display_lists.get(&dl_id) != Some(&hash) {
                k.display_lists.insert(dl_id, hash);
                let _ = tx.send(frame.clone());
            }
        }
        for (&surface_id, (hash, frame)) in &snap.external_textures {
            if k.external_textures.get(&surface_id) != Some(hash) {
                k.external_textures.insert(surface_id, *hash);
                let _ = tx.send(frame.clone());
            }
        }
        for (_, gop) in snap.external_texture_gops.values() {
            for frame in gop {
                let _ = tx.send(frame.clone());
            }
        }
        if let Some(scene) = &snap.latest_scene {
            let _ = tx.send(scene.clone());
        }
        if let Some(meta) = &snap.latest_meta {
            let _ = tx.send(meta.clone());
        }
        if let Some(regions) = &snap.latest_cursor_regions {
            let _ = tx.send(regions.clone());
        }
        if let Some(a11y) = &snap.latest_a11y {
            let _ = tx.send(a11y.clone());
        }
        drop(k);

        subs.push(ActiveSubscriber {
            id: sub_id,
            tx,
            known: Arc::clone(&known),
        });
        sub_id
    }

    pub fn detach(&self) {
        self.state.lock().unwrap().1.clear();
    }

    pub fn detach_if(&self, sub_id: u64) {
        let mut guard = self.state.lock().unwrap();
        guard.1.retain(|s| s.id != sub_id);
    }

    pub fn emit_font(&self, font_id: u64, frame: Vec<u8>) {
        let hash = content_id(&frame);
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        snap.fonts.insert(font_id, (hash, frame.clone()));
        subs.retain(|s| {
            let mut k = s.known.lock().unwrap();
            if k.fonts.get(&font_id) != Some(&hash) {
                k.fonts.insert(font_id, hash);
                s.tx.send(frame.clone()).is_ok()
            } else {
                !s.tx.is_closed()
            }
        });
    }

    pub fn emit_image(&self, image_id: u64, frame: Vec<u8>) {
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        snap.images.insert(image_id, frame.clone());
        subs.retain(|s| {
            let mut k = s.known.lock().unwrap();
            if k.images.insert(image_id) {
                s.tx.send(frame.clone()).is_ok()
            } else {
                !s.tx.is_closed()
            }
        });
    }

    pub fn emit_display_list(&self, dl_id: u64, frame: Vec<u8>) {
        let hash = content_id(&frame);
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        snap.display_lists.insert(dl_id, (hash, frame.clone()));
        subs.retain(|s| {
            let mut k = s.known.lock().unwrap();
            if k.display_lists.get(&dl_id) != Some(&hash) {
                k.display_lists.insert(dl_id, hash);
                s.tx.send(frame.clone()).is_ok()
            } else {
                !s.tx.is_closed()
            }
        });
    }

    pub fn emit_external_texture(
        &self,
        surface_id: u64,
        codec: u8,
        is_keyframe: bool,
        frame: Vec<u8>,
    ) {
        if codec >= 4 {
            // Inter-frame video bitstream (H.264/VP8/VP9): keep current keyframe-rooted
            // GOP for fast tab-switch/reconnect resync and always forward live frames.
            const MAX_GOP_FRAMES: usize = 90;
            const MAX_TRACKED_GOPS: usize = 8;
            let mut guard = self.state.lock().unwrap();
            let (snap, subs) = &mut *guard;
            snap.external_textures.remove(&surface_id);
            snap.gop_clock = snap.gop_clock.wrapping_add(1);
            let tick = snap.gop_clock;
            if is_keyframe {
                snap.external_texture_gops
                    .insert(surface_id, (tick, vec![frame.clone()]));
                if snap.external_texture_gops.len() > MAX_TRACKED_GOPS
                    && let Some(&oldest_id) = snap
                        .external_texture_gops
                        .iter()
                        .min_by_key(|(_, (t, _))| *t)
                        .map(|(id, _)| id)
                {
                    snap.external_texture_gops.remove(&oldest_id);
                }
            } else if let Some((last_tick, gop)) = snap.external_texture_gops.get_mut(&surface_id)
            {
                *last_tick = tick;
                if gop.len() < MAX_GOP_FRAMES {
                    gop.push(frame.clone());
                }
            }
            subs.retain(|s| s.tx.send(frame.clone()).is_ok());
            return;
        }

        let hash = content_id(&frame);
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        snap.external_texture_gops.remove(&surface_id);
        snap.external_textures
            .insert(surface_id, (hash, frame.clone()));
        subs.retain(|s| {
            let mut k = s.known.lock().unwrap();
            if k.external_textures.get(&surface_id) != Some(&hash) {
                k.external_textures.insert(surface_id, hash);
                s.tx.send(frame.clone()).is_ok()
            } else {
                !s.tx.is_closed()
            }
        });
    }

    pub fn emit_scene(&self, frame: Vec<u8>) {
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        snap.latest_scene = Some(frame.clone());
        subs.retain(|s| s.tx.send(frame.clone()).is_ok());
    }

    pub fn emit_meta(&self, frame: Vec<u8>) {
        self.emit_meta_silent(frame);
        if let Some(notify) = &self.on_meta_change {
            let _ = notify.send(());
        }
    }

    /// Updates `latest_meta` and forwards to all active subscribers without triggering
    /// `on_meta_change` (used for cursor-only changes that do not affect `TabList`).
    pub fn emit_meta_silent(&self, frame: Vec<u8>) {
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        snap.latest_meta = Some(frame.clone());
        subs.retain(|s| s.tx.send(frame.clone()).is_ok());
    }

    pub fn emit_cursor_regions(&self, frame: Vec<u8>) {
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        snap.latest_cursor_regions = Some(frame.clone());
        subs.retain(|s| s.tx.send(frame.clone()).is_ok());
    }

    pub fn emit_a11y(&self, frame: Vec<u8>) {
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        snap.latest_a11y = Some(frame.clone());
        subs.retain(|s| s.tx.send(frame.clone()).is_ok());
    }

    pub fn emit_transient(&self, frame: Vec<u8>) {
        let mut guard = self.state.lock().unwrap();
        guard.1.retain(|s| s.tx.send(frame.clone()).is_ok());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attach_skips_known_resources_and_orders_picture_shaders_first() {
        let sink = SessionSink::new(None);
        sink.emit_font(1, b"font-1".to_vec());
        sink.emit_image(2, b"img-2".to_vec());
        sink.emit_display_list(0x4000_0000_0000_0001, b"layer-dl".to_vec());
        sink.emit_display_list(0x5000_0000_0000_0001, b"shader-dl".to_vec());
        sink.emit_scene(b"scene-1".to_vec());
        sink.emit_meta(b"meta-1".to_vec());

        let known = Arc::new(Mutex::new(ClientKnownResources::default()));
        let (tx1, mut rx1) = mpsc::unbounded_channel();
        sink.attach(tx1, Arc::clone(&known));

        let mut first_batch = Vec::new();
        while let Ok(f) = rx1.try_recv() {
            first_batch.push(f);
        }
        assert_eq!(first_batch.len(), 6);
        let shader_pos = first_batch
            .iter()
            .position(|b| b == b"shader-dl")
            .unwrap();
        let layer_pos = first_batch
            .iter()
            .position(|b| b == b"layer-dl")
            .unwrap();
        assert!(shader_pos < layer_pos);

        // Detach and reattach with the same ClientKnownResources (tab switch back):
        // should send ZERO fonts/images/DLs — only SceneFrame + PageMeta!
        sink.detach();
        let (tx2, mut rx2) = mpsc::unbounded_channel();
        sink.attach(tx2, Arc::clone(&known));
        let mut delta_batch = Vec::new();
        while let Ok(f) = rx2.try_recv() {
            delta_batch.push(f);
        }
        assert_eq!(delta_batch, vec![b"scene-1".to_vec(), b"meta-1".to_vec()]);

        // Reconnect with a fresh client (empty ClientKnownResources) gets full snapshot!
        let fresh = Arc::new(Mutex::new(ClientKnownResources::default()));
        let (tx3, mut rx3) = mpsc::unbounded_channel();
        sink.attach(tx3, fresh);
        let mut reconnect_batch = Vec::new();
        while let Ok(f) = rx3.try_recv() {
            reconnect_batch.push(f);
        }
        assert_eq!(reconnect_batch.len(), 6);
    }

    #[test]
    fn multiple_concurrent_subscribers_all_receive_live_frames() {
        let sink = SessionSink::new(None);
        sink.emit_font(1, b"font-1".to_vec());
        sink.emit_scene(b"scene-0".to_vec());

        let known1 = Arc::new(Mutex::new(ClientKnownResources::default()));
        let (tx1, mut rx1) = mpsc::unbounded_channel();
        let sub1 = sink.attach(tx1, known1);

        let known2 = Arc::new(Mutex::new(ClientKnownResources::default()));
        let (tx2, mut rx2) = mpsc::unbounded_channel();
        let sub2 = sink.attach(tx2, known2);

        // Drain initial attach snapshots.
        while rx1.try_recv().is_ok() {}
        while rx2.try_recv().is_ok() {}

        // Emit live updates: BOTH subscribers must receive them.
        sink.emit_font(2, b"font-2".to_vec());
        sink.emit_scene(b"scene-1".to_vec());
        assert_eq!(rx1.try_recv().unwrap(), b"font-2");
        assert_eq!(rx1.try_recv().unwrap(), b"scene-1");
        assert_eq!(rx2.try_recv().unwrap(), b"font-2");
        assert_eq!(rx2.try_recv().unwrap(), b"scene-1");

        // Detaching sub2 must leave sub1 still receiving live frames.
        sink.detach_if(sub2);
        sink.emit_scene(b"scene-2".to_vec());
        assert_eq!(rx1.try_recv().unwrap(), b"scene-2");
        assert!(rx2.try_recv().is_err());

        sink.detach_if(sub1);
    }

    #[test]
    fn external_video_gop_replays_from_latest_keyframe_on_attach() {
        let sink = SessionSink::new(None);
        // Delta before any keyframe is ignored in snapshot.
        sink.emit_external_texture(42, 5, false, b"orphan-delta".to_vec());
        // First GOP
        sink.emit_external_texture(42, 5, true, b"kf-1".to_vec());
        sink.emit_external_texture(42, 5, false, b"d-1a".to_vec());
        // Second GOP replaces first
        sink.emit_external_texture(42, 5, true, b"kf-2".to_vec());
        sink.emit_external_texture(42, 5, false, b"d-2a".to_vec());
        sink.emit_external_texture(42, 5, false, b"d-2b".to_vec());

        let known = Arc::new(Mutex::new(ClientKnownResources::default()));
        let (tx, mut rx) = mpsc::unbounded_channel();
        sink.attach(tx, known);

        let mut out = Vec::new();
        while let Ok(f) = rx.try_recv() {
            out.push(f);
        }
        assert_eq!(
            out,
            vec![b"kf-2".to_vec(), b"d-2a".to_vec(), b"d-2b".to_vec()]
        );
    }
}
