use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bvs_proto::{
    LayerQuad, LayerQuadKind, MSG_AUDIO_CHUNK, ServerMessage, content_id, decode_server_message,
    encode_server_message, is_media_message, stamp_media_server_time,
};

use crate::display_list_version::DisplayListVersion;
use crate::presses::Presses;
use crate::scene_resources::{SceneResources, scene_resources};
use tokio::sync::mpsc::error::TrySendError;
use tokio::sync::{mpsc, watch};

static NEXT_SUBSCRIBER_ID: AtomicU64 = AtomicU64::new(1);

const SCROLL_ACTIVE_WINDOW_MS: u64 = 350;
const LARGE_DL_THRESHOLD_BYTES: usize = 10_000;
const LARGE_DL_PACE_MS: u64 = 180;
const SMALL_DL_PACE_MS: u64 = 65;

fn send_required(tx: &mpsc::Sender<Vec<u8>>, frame: Vec<u8>) -> bool {
    tx.try_send(frame).is_ok()
}

fn send_droppable(tx: &mpsc::Sender<Vec<u8>>, frame: Vec<u8>) -> bool {
    match tx.try_send(frame) {
        Ok(()) | Err(TrySendError::Full(_)) => true,
        Err(TrySendError::Closed(_)) => false,
    }
}

fn since_epoch() -> Duration {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default()
}

pub(crate) fn now_epoch_ms() -> u64 {
    since_epoch().as_millis() as u64
}

/// Tracks which content-addressed resources a connected WebSocket client already holds
/// across tab switches so switching tabs or re-attaching only sends the delta.
#[derive(Default)]
pub struct ClientKnownResources {
    pub fonts: HashMap<u64, u64>,
    pub images: HashSet<u64>,
    pub display_lists: HashMap<u64, Arc<DisplayListVersion>>,
    pub external_textures: HashMap<u64, u64>,
    /// Alphabets by id, each with the hash of the frame that defined it.
    alphabets: HashMap<u64, u64>,
    understands: Understands,
}

/// The messages a client must ask for, since older ones do not know them.
#[derive(Debug, Clone, Copy, Default)]
pub struct Understands {
    /// A display list the client holds an older version of may come as a patch (see
    /// [`bvs_proto::patch`]).
    pub patches: bool,
    /// The client draws what its user types before the page does: `DefineAlphabet`.
    pub typing: bool,
}

impl ClientKnownResources {
    /// Those of a client that has just connected.
    pub fn new(understands: Understands) -> Self {
        Self { understands, ..Self::default() }
    }

    /// Enqueues an alphabet unless the client holds it or would not know what to do with it.
    /// Returns `false` if it could not be sent.
    fn send_alphabet(
        &mut self,
        tx: &mpsc::Sender<Vec<u8>>,
        alphabet_id: u64,
        alphabet: &Alphabet,
    ) -> bool {
        if !self.understands.typing || self.alphabets.get(&alphabet_id) == Some(&alphabet.hash) {
            return !tx.is_closed();
        }
        let sent = send_required(tx, alphabet.frame.clone());
        if sent {
            self.alphabets.insert(alphabet_id, alphabet.hash);
        }
        sent
    }

    /// Enqueues `version` of a display list unless the client holds it. Returns `false` if it
    /// could not be sent.
    fn send_display_list(
        &mut self,
        tx: &mpsc::Sender<Vec<u8>>,
        dl_id: u64,
        version: &Arc<DisplayListVersion>,
    ) -> bool {
        let held = self.display_lists.get(&dl_id);
        if held.is_some_and(|held| held.is(version)) {
            return !tx.is_closed();
        }
        let frame = match held {
            Some(held) if self.understands.patches => version.frame_after(held),
            _ => version.frame().to_vec(),
        };
        let sent = send_required(tx, frame);
        if sent {
            self.display_lists.insert(dl_id, Arc::clone(version));
        }
        sent
    }
}

/// Which traffic lanes a subscriber receives from a [`SessionSink`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubscriberFilter {
    /// Vector UI + inline media (legacy / WebTransport / desktop clients).
    All,
    /// Vector UI, fonts, images, scenes, input acks only (media travels on `/media-stream`).
    UiOnly,
    /// Compressed video configs, inter-frame video packets, present ticks, and audio only.
    MediaOnly,
    /// A viewer receiving sound directly, independently of video decoding and rendering.
    AudioOnly,
    VideoOnly,
    /// Native viewer taking UI and video inline, with sound on its own connection.
    AllExceptAudio,
}

impl SubscriberFilter {
    #[inline]
    fn wants_ui(self) -> bool {
        matches!(self, Self::All | Self::UiOnly | Self::AllExceptAudio)
    }

    #[inline]
    fn wants_video(self) -> bool {
        !matches!(self, Self::UiOnly | Self::AudioOnly)
    }

    fn wants_audio(self) -> bool {
        matches!(self, Self::All | Self::MediaOnly | Self::AudioOnly)
    }
}

/// The pages a subscriber may see, by URL (a tab link locked to a site). While the session shows
/// a page outside its scope, the subscriber is sent a `PageWithheld` and nothing of that page;
/// once a page within it shows, it is sent what the page draws, and never resources only
/// earlier pages drew.
pub type PageScope = Arc<dyn Fn(&str) -> bool + Send + Sync>;

struct ActiveSubscriber {
    id: u64,
    client_id: u64,
    tx: mpsc::Sender<Vec<u8>>,
    known: Arc<Mutex<ClientKnownResources>>,
    filter: SubscriberFilter,
    scope: Option<PageScope>,
    /// The page shown is outside `scope`.
    withheld: bool,
    /// The latest scene was drawn before a page within `scope` showed: only the next one is for it.
    awaiting_scene: bool,
    /// Resources came that it was not sent, because it did not see the page or because no scene
    /// drew them yet: the next scene comes with what it draws of them.
    lacks_resources: bool,
}

impl ActiveSubscriber {
    /// Withholds the page from it, or shows it again: either way resources pass it by.
    fn set_withheld(&mut self, withheld: bool) {
        self.withheld = withheld;
        self.lacks_resources = true;
    }

    fn wants_ui(&self) -> bool {
        !self.withheld && self.filter.wants_ui()
    }

    fn wants_video(&self) -> bool {
        !self.withheld && self.filter.wants_video()
    }

    fn in_scope(&self, url: &str) -> bool {
        self.scope.as_ref().is_none_or(|scope| scope(url))
    }
}

/// An encoded `DefineAlphabet`.
struct Alphabet {
    font_id: u64,
    hash: u64,
    frame: Vec<u8>,
}

/// Ten seconds of 60 fps passthrough. Keep the edge queue and the server's media
/// channels large enough to deliver a replay in one burst. Bound memory separately.
const MAX_GOP_FRAMES: usize = 600;
const MAX_GOP_BYTES: usize = 8 * 1024 * 1024;

#[derive(Default)]
struct VideoGop {
    last_seen: u64,
    bytes: usize,
    frames: Vec<Vec<u8>>,
}

impl VideoGop {
    fn push(&mut self, tick: u64, frame: &[u8]) {
        self.last_seen = tick;
        // Count even a discarded packet. Never append deltas after a hole.
        self.bytes = self.bytes.saturating_add(frame.len());
        if self.frames.len() < MAX_GOP_FRAMES && self.bytes <= MAX_GOP_BYTES {
            self.frames.push(frame.to_vec());
        }
    }
}

#[derive(Default)]
struct SessionSnapshot {
    fonts: HashMap<u64, (u64, Vec<u8>)>,
    alphabets: HashMap<u64, Alphabet>,
    images: HashMap<u64, Vec<u8>>,
    display_lists: HashMap<u64, Arc<DisplayListVersion>>,
    dl_last_sent_ms: HashMap<u64, u64>,
    deferred_dls: HashMap<u64, u64>,
    dl_flush_scheduled: bool,
    external_textures: HashMap<u64, (u64, Vec<u8>)>,
    /// Latest `ConfigureExternalVideo` frame per surface for passthrough WebCodecs streams.
    external_video_configs: HashMap<u64, Vec<u8>>,
    /// Keyframe-rooted GOPs for inter-frame video codecs (H.264/VP8/VP9/AV1) so
    /// reconnecting or tab-switching clients immediately decode a clean frame.
    external_texture_gops: HashMap<u64, VideoGop>,
    /// Latest `PresentExternalTexture` frame per surface so late-joining viewers display immediately.
    external_texture_presents: HashMap<u64, Vec<u8>>,
    gop_clock: u64,
    last_scene_topology: Option<Vec<(u32, u8, u64)>>,
    latest_scene: Option<Vec<u8>>,
    /// The page's URL when `latest_scene` came.
    scene_url: String,
    latest_meta: Option<Vec<u8>>,
    /// The URL of the page shown, from the latest `PageMeta`.
    page_url: String,
    latest_cursor_regions: Option<Vec<u8>>,
    latest_a11y: Option<Vec<u8>>,
    /// Per-client acknowledged scroll input sequence numbers so concurrent multiplayer
    /// scrollers reconcile independently without clobbering each other's `ack_input_seq`.
    client_scroll_acks: HashMap<u64, u64>,
    /// When each client's latest scroll acknowledgement came, if no scene has carried it since.
    unsent_scroll_acks: HashMap<u64, u64>,
    presses: Presses,
}

/// How long an acknowledged scroll waits for a scene to carry the acknowledgement before the
/// latest scene is sent again with it: a scroll that moved nothing (the page cancelled it)
/// draws nothing, and the viewer, which scrolled at once, must still learn where Chromium is.
pub const SCROLL_ACK_WITHOUT_SCENE_MS: u64 = 50;

/// The `frame_seq` of an encoded BVS `SceneFrame`.
fn scene_frame_seq(frame: &[u8]) -> Option<u64> {
    // Uncompressed SceneFrame envelope: [10-byte header][frame_seq:u64][ack_input_seq:u64]...
    if frame.len() >= 18 && frame[3] == 0x06 && (frame[4] & 1) == 0 {
        return Some(u64::from_le_bytes(frame[10..18].try_into().ok()?));
    }
    match decode_server_message(frame).ok()? {
        ServerMessage::SceneFrame { frame_seq, .. } => Some(frame_seq),
        _ => None,
    }
}

/// Stamps `ack_input_seq` into an encoded BVS `SceneFrame` envelope for a specific client.
fn stamp_scene_ack(frame: &[u8], ack: u64) -> Vec<u8> {
    // Uncompressed SceneFrame envelope: [10-byte header][frame_seq:u64][ack_input_seq:u64]...
    if frame.len() >= 26 && frame[3] == 0x06 && (frame[4] & 1) == 0 {
        let mut out = frame.to_vec();
        out[18..26].copy_from_slice(&ack.to_le_bytes());
        return out;
    }
    if let Ok(mut msg) = decode_server_message(frame)
        && let ServerMessage::SceneFrame { ack_input_seq, .. } = &mut msg
    {
        if *ack_input_seq == ack {
            return frame.to_vec();
        }
        *ack_input_seq = ack;
        return encode_server_message(&msg);
    }
    frame.to_vec()
}

/// Says in an encoded `SceneFrame`, if it has a text caret, which press of `client_id` is the last
/// it shows, in place of when the last of anyone's was made.
fn stamp_last_press(frame: Vec<u8>, presses: &Presses, client_id: u64) -> Vec<u8> {
    match decode_server_message(&frame) {
        Ok(mut scene @ ServerMessage::SceneFrame { text_caret: Some(_), .. }) => {
            if let ServerMessage::SceneFrame { text_caret: Some(caret), .. } = &mut scene {
                caret.last_press = presses.last_of(client_id, caret.last_press);
            }
            encode_server_message(&scene)
        }
        _ => frame,
    }
}

fn scene_for_subscriber(snap: &SessionSnapshot, sub: &ActiveSubscriber, frame: &[u8]) -> Vec<u8> {
    let frame = if sub.client_id == 0 {
        frame.to_vec()
    } else {
        let ack = snap.client_scroll_acks.get(&sub.client_id).copied().unwrap_or(0);
        stamp_scene_ack(frame, ack)
    };
    if sub.known.lock().unwrap().understands.typing {
        stamp_last_press(frame, &snap.presses, sub.client_id)
    } else {
        frame
    }
}

fn withheld_frame(withheld: bool) -> Vec<u8> {
    encode_server_message(&ServerMessage::PageWithheld { withheld })
}

impl SessionSnapshot {
    /// The resources the encoded `SceneFrame` `scene` needs.
    fn needed_by(&self, scene: &[u8]) -> SceneResources {
        let mut needed = scene_resources(scene, |id| {
            self.display_lists.get(&id).map(|version| version.frame())
        });
        if let Some(alphabet) = needed.alphabet.and_then(|id| self.alphabets.get(&id)) {
            needed.fonts.insert(alphabet.font_id);
        }
        needed
    }
}

/// Enqueues the snapshot's resources `sub` lacks: only those `only` names when given, else all.
fn send_resources(snap: &SessionSnapshot, sub: &ActiveSubscriber, only: Option<&SceneResources>) {
    let tx = &sub.tx;
    if sub.filter.wants_ui() {
        let mut k = sub.known.lock().unwrap();
        for (&font_id, (hash, frame)) in &snap.fonts {
            if only.is_none_or(|o| o.fonts.contains(&font_id))
                && k.fonts.get(&font_id) != Some(hash)
                && send_required(tx, frame.clone())
            {
                k.fonts.insert(font_id, *hash);
            }
        }
        for (&alphabet_id, alphabet) in &snap.alphabets {
            if only.is_none_or(|o| o.alphabet == Some(alphabet_id)) {
                k.send_alphabet(tx, alphabet_id, alphabet);
            }
        }
        for (&image_id, frame) in &snap.images {
            if only.is_none_or(|o| o.images.contains(&image_id))
                && !k.images.contains(&image_id)
                && send_required(tx, frame.clone())
            {
                k.images.insert(image_id);
            }
        }
        // Send PictureShader child display lists (>= 0x5000...) before outer layer DLs (0x4000...).
        let mut dls: Vec<_> = snap
            .display_lists
            .iter()
            .filter(|(id, _)| only.is_none_or(|o| o.display_lists.contains(id)))
            .collect();
        dls.sort_by_key(|(id, _)| std::cmp::Reverse(**id));
        for (&dl_id, version) in dls {
            k.send_display_list(tx, dl_id, version);
        }
        for (&surface_id, (hash, frame)) in &snap.external_textures {
            if only.is_none_or(|o| o.surfaces.contains(&surface_id))
                && k.external_textures.get(&surface_id) != Some(hash)
                && send_required(tx, frame.clone())
            {
                k.external_textures.insert(surface_id, *hash);
            }
        }
    }

    if sub.filter.wants_video() {
        let drawn = |surface_id: &u64| only.is_none_or(|o| o.surfaces.contains(surface_id));
        // Prioritize current players over old surfaces left by previous pages. Send each
        // presentation with its packets, before another surface can fill the channel.
        let mut video: Vec<_> = snap.external_texture_gops.iter().filter(|(id, _)| drawn(id)).collect();
        video.sort_unstable_by_key(|(_, gop)| std::cmp::Reverse(gop.last_seen));
        // Leave room for scene, meta, cursor and accessibility on an inline stream.
        let reserve = if sub.filter.wants_ui() { 4 } else { 0 };
        for (id, gop) in video {
            let config = snap.external_video_configs.get(id);
            let present = snap.external_texture_presents.get(id);
            let count = gop.frames.len() + usize::from(config.is_some()) + usize::from(present.is_some());
            // A partial replay can strand the decoder on the first frame. Send at
            // least the configuration so the next live keyframe can recover.
            if tx.capacity() <= reserve {
                break;
            }
            if tx.capacity() < count + reserve {
                if let Some(frame) = config {
                    let _ = send_droppable(tx, frame.clone());
                }
                continue;
            }
            for frame in config.into_iter().chain(&gop.frames).chain(present) {
                let _ = send_droppable(tx, frame.clone());
            }
        }
        for (id, frame) in &snap.external_video_configs {
            if tx.capacity() > reserve && drawn(id) && !snap.external_texture_gops.contains_key(id) {
                let _ = send_droppable(tx, frame.clone());
            }
        }
    }
}

/// Enqueues what `sub` needs to show the page: the resources it lacks (see [`send_resources`]),
/// then the latest scene, meta, cursor regions and accessibility tree.
fn send_snapshot(snap: &SessionSnapshot, sub: &ActiveSubscriber, only: Option<&SceneResources>) {
    send_resources(snap, sub, only);
    if !sub.filter.wants_ui() {
        return;
    }
    if let Some(scene) = &snap.latest_scene {
        let _ = send_droppable(&sub.tx, scene_for_subscriber(snap, sub, scene));
    }
    for frame in [&snap.latest_meta, &snap.latest_cursor_regions, &snap.latest_a11y]
        .into_iter()
        .flatten()
    {
        let _ = send_droppable(&sub.tx, frame.clone());
    }
}

pub fn scene_layer_topology(layers: &[LayerQuad]) -> Vec<(u32, u8, u64)> {
    layers
        .iter()
        .map(|l| match l.kind {
            LayerQuadKind::DisplayList { display_list_id } => (l.layer_id, 0, display_list_id),
            LayerQuadKind::SolidColor { .. } => (l.layer_id, 1, 0),
            LayerQuadKind::ExternalTexture { surface_id, .. } => (l.layer_id, 2, surface_id),
        })
        .collect()
}

/// Retains the latest resource snapshot of a live Chromium tab and fans out
/// live + delta-resynced BVS frames to all concurrently attached WebSocket clients.
pub struct SessionSink {
    state: Mutex<(SessionSnapshot, Vec<ActiveSubscriber>)>,
    on_meta_change: Option<mpsc::UnboundedSender<()>>,
    last_scroll_ms: AtomicU64,
    /// When the tab last streamed audio (epoch ms, 0 if never).
    last_audio_ms: AtomicU64,
    /// When the tab last streamed live audio or passthrough video (epoch ms, 0 if never).
    last_media_ms: AtomicU64,
    /// Monotonic anchor for shared server media clock timestamps (`server_time_us`).
    clock_epoch: Instant,
    /// The size, in CSS pixels, the tab last rendered at.
    rendered_viewport: watch::Sender<(u32, u32)>,
    /// `(viewport_h, root_content_h)` of the latest rendered scene.
    rendered_doc_metrics: Mutex<Option<(f32, f32)>>,
}

impl SessionSink {
    pub fn new(on_meta_change: Option<mpsc::UnboundedSender<()>>) -> Self {
        Self {
            state: Mutex::new((SessionSnapshot::default(), Vec::new())),
            on_meta_change,
            last_scroll_ms: AtomicU64::new(0),
            last_audio_ms: AtomicU64::new(0),
            last_media_ms: AtomicU64::new(0),
            clock_epoch: Instant::now(),
            rendered_viewport: watch::Sender::new((0, 0)),
            rendered_doc_metrics: Mutex::new(None),
        }
    }

    fn clock_us(&self) -> u64 {
        (self.clock_epoch.elapsed().as_micros() as u64).max(1)
    }

    /// Records the viewport size and root document content height of a scene the tab rendered.
    pub fn note_rendered_viewport(&self, width: f32, height: f32) {
        let size = (width.round() as u32, height.round() as u32);
        self.rendered_viewport.send_if_modified(|current| {
            let changed = *current != size;
            *current = size;
            changed
        });
    }

    pub fn note_scene_metrics(&self, width: f32, height: f32, content_h: f32) {
        self.note_rendered_viewport(width, height);
        if height.is_finite() && height > 0.0 {
            let doc_h = if content_h.is_finite() && content_h > 0.0 {
                content_h
            } else {
                height
            };
            *self.rendered_doc_metrics.lock().unwrap() = Some((height, doc_h));
        }
    }

    /// Returns `(viewport_h, root_content_h)` of the latest rendered scene, if any.
    pub fn rendered_scene_metrics(&self) -> Option<(f32, f32)> {
        *self.rendered_doc_metrics.lock().unwrap()
    }

    /// Follows the size the tab renders at, which changes when its window does.
    pub fn watch_rendered_viewport(&self) -> watch::Receiver<(u32, u32)> {
        self.rendered_viewport.subscribe()
    }

    pub fn note_scroll_activity(&self) {
        self.last_scroll_ms
            .store(now_epoch_ms(), Ordering::Relaxed);
    }

    /// Records that the tab streamed audio just now: someone may be listening, which is use
    /// of the browser even when nobody touches it.
    pub fn note_audio(&self) {
        let now = now_epoch_ms();
        self.last_audio_ms.store(now, Ordering::Relaxed);
        self.last_media_ms.store(now, Ordering::Relaxed);
    }

    /// When the tab last streamed audio (epoch ms), or 0 if it never has.
    pub fn last_audio_ms(&self) -> u64 {
        self.last_audio_ms.load(Ordering::Relaxed)
    }

    /// When the tab last streamed live audio or passthrough video (epoch ms), or 0.
    pub fn last_media_ms(&self) -> u64 {
        self.last_media_ms.load(Ordering::Relaxed)
    }

    /// Attaches a WebSocket client to this session and enqueues only the resources
    /// not already present in `known`, followed by the latest `SceneFrame` and `PageMeta`.
    /// Enqueuing under the lock guarantees strict FIFO ordering so live frames cannot
    /// overtake snapshot resource definitions. Existing subscribers remain attached.
    pub fn attach(
        &self,
        tx: mpsc::Sender<Vec<u8>>,
        known: Arc<Mutex<ClientKnownResources>>,
    ) -> u64 {
        self.attach_filtered(tx, known, SubscriberFilter::All)
    }

    /// Chromium has taken `client_id`'s scroll input `seq` (at `now_ms`): the next scene tells
    /// the client. Call [`Self::send_unsent_scroll_acks`] [`SCROLL_ACK_WITHOUT_SCENE_MS`] later,
    /// in case no scene comes.
    pub fn note_client_scroll_ack(&self, client_id: u64, seq: u64, now_ms: u64) {
        if client_id == 0 {
            return;
        }
        let mut guard = self.state.lock().unwrap();
        let snap = &mut guard.0;
        let entry = snap.client_scroll_acks.entry(client_id).or_insert(0);
        if seq > *entry {
            *entry = seq;
            snap.unsent_scroll_acks.insert(client_id, now_ms);
        }
    }

    /// Sends the latest scene again, with its acknowledgement, to each client whose scroll was
    /// acknowledged [`SCROLL_ACK_WITHOUT_SCENE_MS`] ago and no scene has carried since.
    pub fn send_unsent_scroll_acks(&self, now_ms: u64) {
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        let mut due = Vec::new();
        snap.unsent_scroll_acks.retain(|&client_id, &mut acked_ms| {
            let late = now_ms.saturating_sub(acked_ms) >= SCROLL_ACK_WITHOUT_SCENE_MS;
            if late {
                due.push(client_id);
            }
            !late
        });
        let Some(scene) = &snap.latest_scene else {
            return;
        };
        for sub in subs.iter() {
            if due.contains(&sub.client_id) && sub.wants_ui() && !sub.awaiting_scene {
                let _ = send_droppable(&sub.tx, scene_for_subscriber(snap, sub, scene));
            }
        }
    }

    pub fn clear_client_ack(&self, client_id: u64) {
        if client_id == 0 {
            return;
        }
        let mut guard = self.state.lock().unwrap();
        guard.0.client_scroll_acks.remove(&client_id);
        guard.0.unsent_scroll_acks.remove(&client_id);
    }

    pub fn attach_filtered(
        &self,
        tx: mpsc::Sender<Vec<u8>>,
        known: Arc<Mutex<ClientKnownResources>>,
        filter: SubscriberFilter,
    ) -> u64 {
        self.attach_client(0, tx, known, filter, None)
    }

    /// Attaches a subscriber that sees only the pages in `scope` (all when `None`) and enqueues
    /// what it needs to show the page: the resources not already in `known`, then the latest
    /// `SceneFrame` and `PageMeta`. Enqueuing under the lock guarantees strict FIFO ordering so
    /// live frames cannot overtake snapshot resource definitions. Existing subscribers remain
    /// attached.
    pub fn attach_client(
        &self,
        client_id: u64,
        tx: mpsc::Sender<Vec<u8>>,
        known: Arc<Mutex<ClientKnownResources>>,
        filter: SubscriberFilter,
        scope: Option<PageScope>,
    ) -> u64 {
        let sub_id = NEXT_SUBSCRIBER_ID.fetch_add(1, Ordering::Relaxed);
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        subs.retain(|s| !s.tx.is_closed());

        let lacks_resources = scope.is_some();
        let mut sub = ActiveSubscriber {
            id: sub_id,
            client_id,
            tx,
            known,
            filter,
            scope,
            withheld: false,
            awaiting_scene: false,
            lacks_resources,
        };
        if sub.scope.is_none() {
            send_snapshot(snap, &sub, None);
        } else if !sub.in_scope(&snap.page_url) {
            sub.set_withheld(true);
            if filter.wants_ui() {
                let _ = send_required(&sub.tx, withheld_frame(true));
            }
        } else if snap.latest_scene.is_some() && !sub.in_scope(&snap.scene_url) {
            // The page has not drawn since it showed.
            sub.awaiting_scene = filter.wants_ui();
            if filter.wants_ui()
                && let Some(meta) = &snap.latest_meta
            {
                let _ = send_droppable(&sub.tx, meta.clone());
            }
        } else {
            let drawn = snap
                .latest_scene
                .as_deref()
                .map(|scene| snap.needed_by(scene))
                .unwrap_or_default();
            send_snapshot(snap, &sub, Some(&drawn));
        }
        subs.push(sub);
        sub_id
    }

    pub fn detach(&self) {
        self.state.lock().unwrap().1.clear();
    }

    /// How many subscribers watch the page (not just its media): someone is looking.
    pub fn viewer_count(&self) -> usize {
        let guard = self.state.lock().unwrap();
        guard.1.iter().filter(|s| s.wants_ui() && !s.tx.is_closed()).count()
    }

    /// The `frame_seq` of the latest `SceneFrame` sent to viewers (0 before the first).
    pub fn latest_scene_seq(&self) -> u64 {
        let guard = self.state.lock().unwrap();
        guard.0.latest_scene.as_deref().and_then(scene_frame_seq).unwrap_or(0)
    }

    pub fn detach_if(&self, sub_id: u64) {
        let mut guard = self.state.lock().unwrap();
        guard.1.retain(|s| s.id != sub_id);
    }

    /// Re-evaluates every scoped subscriber against the current page URL after a dynamic
    /// allowlist changes (e.g. the owner approved sharing a new destination with guests).
    /// Subscribers transitioning out of `withheld` immediately receive `PageWithheld(false)`
    /// and a fresh snapshot of the current page so even static pages appear right away.
    pub fn refresh_scopes(&self) {
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        let page_url = snap.page_url.clone();
        let scene_url = snap.scene_url.clone();
        let mut drawn_cache = None;
        subs.retain_mut(|s| {
            if s.scope.is_none() {
                return !s.tx.is_closed();
            }
            let withheld = !s.in_scope(&page_url);
            if withheld == s.withheld {
                return !s.tx.is_closed();
            }
            s.set_withheld(withheld);
            if withheld {
                s.awaiting_scene = false;
                if s.filter.wants_ui() && !send_required(&s.tx, withheld_frame(true)) {
                    return false;
                }
                return !s.tx.is_closed();
            }
            if s.filter.wants_ui() && !send_required(&s.tx, withheld_frame(false)) {
                return false;
            }
            if snap.latest_scene.is_some() && s.in_scope(&scene_url) {
                s.awaiting_scene = false;
                let drawn = drawn_cache.get_or_insert_with(|| {
                    snap.latest_scene
                        .as_deref()
                        .map(|scene| snap.needed_by(scene))
                        .unwrap_or_default()
                });
                send_snapshot(snap, s, Some(drawn));
            } else {
                s.awaiting_scene = s.filter.wants_ui();
                if s.filter.wants_ui()
                    && let Some(meta) = &snap.latest_meta
                {
                    let _ = send_droppable(&s.tx, meta.clone());
                }
            }
            !s.tx.is_closed()
        });
    }

    pub fn emit_font(&self, font_id: u64, frame: Vec<u8>) {
        let hash = content_id(&frame);
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        snap.fonts.insert(font_id, (hash, frame.clone()));
        subs.retain(|s| {
            if !s.wants_ui() {
                return !s.tx.is_closed();
            }
            let mut k = s.known.lock().unwrap();
            if k.fonts.get(&font_id) != Some(&hash) {
                if send_required(&s.tx, frame.clone()) {
                    k.fonts.insert(font_id, hash);
                    true
                } else {
                    false
                }
            } else {
                !s.tx.is_closed()
            }
        });
    }

    /// The alphabet's font must have been emitted before.
    pub fn emit_alphabet(&self, alphabet_id: u64, font_id: u64, frame: Vec<u8>) {
        let alphabet = Alphabet { font_id, hash: content_id(&frame), frame };
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        subs.retain(|s| {
            if !s.wants_ui() {
                return !s.tx.is_closed();
            }
            s.known.lock().unwrap().send_alphabet(&s.tx, alphabet_id, &alphabet)
        });
        snap.alphabets.insert(alphabet_id, alphabet);
    }

    /// Records that `client_id` pressed a key or clicked, and returns the time to give Chromium for
    /// it, in seconds since the Unix epoch.
    pub fn note_press(&self, client_id: u64, seq: u64) -> f64 {
        let now_us = since_epoch().as_micros() as u64;
        let made_us = self.state.lock().unwrap().0.presses.note(client_id, seq, now_us);
        made_us as f64 / 1e6
    }

    pub fn emit_image(&self, image_id: u64, frame: Vec<u8>) {
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        snap.images.insert(image_id, frame.clone());
        subs.retain(|s| {
            if !s.wants_ui() {
                return !s.tx.is_closed();
            }
            let mut k = s.known.lock().unwrap();
            if !k.images.contains(&image_id) {
                if send_required(&s.tx, frame.clone()) {
                    k.images.insert(image_id);
                    true
                } else {
                    false
                }
            } else {
                !s.tx.is_closed()
            }
        });
    }

    pub fn evict_resources(
        &self,
        fonts: &[u64],
        images: &[u64],
        display_lists: &[u64],
        frame: Vec<u8>,
    ) {
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        for id in fonts {
            snap.fonts.remove(id);
        }
        for id in images {
            snap.images.remove(id);
        }
        for id in display_lists {
            snap.display_lists.remove(id);
            snap.dl_last_sent_ms.remove(id);
            snap.deferred_dls.remove(id);
        }
        // Withheld subscribers too: it names only ids, and frees what they hold.
        subs.retain(|s| {
            if !s.filter.wants_ui() {
                return !s.tx.is_closed();
            }
            let mut k = s.known.lock().unwrap();
            for id in fonts {
                k.fonts.remove(id);
            }
            for id in images {
                k.images.remove(id);
            }
            for id in display_lists {
                k.display_lists.remove(id);
            }
            send_required(&s.tx, frame.clone())
        });
    }

    pub fn emit_display_list(&self, dl_id: u64, frame: Vec<u8>) {
        let version = Arc::new(DisplayListVersion::new(frame));
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        if snap.display_lists.get(&dl_id).is_some_and(|latest| latest.is(&version)) {
            return;
        }
        snap.display_lists.insert(dl_id, Arc::clone(&version));
        snap.dl_last_sent_ms.insert(dl_id, now_epoch_ms());
        snap.deferred_dls.remove(&dl_id);
        Self::fanout_display_list(subs, dl_id, &version);
    }

    /// Emits a `DefineDisplayList`, applying trailing-edge coalescing for *updates* to
    /// already-cached display lists while the user is actively scrolling. Brand-new
    /// display lists (not yet cached) and idle updates are always sent immediately.
    pub fn emit_display_list_paced(self: &Arc<Self>, dl_id: u64, frame: Vec<u8>) {
        let version = Arc::new(DisplayListVersion::new(frame));
        let now = now_epoch_ms();
        let last_scroll = self.last_scroll_ms.load(Ordering::Relaxed);
        let scroll_active = last_scroll > 0 && now.saturating_sub(last_scroll) < SCROLL_ACTIVE_WINDOW_MS;

        let schedule_delay_ms: Option<u64> = {
            let mut guard = self.state.lock().unwrap();
            let (snap, subs) = &mut *guard;
            if snap.display_lists.get(&dl_id).is_some_and(|latest| latest.is(&version)) {
                return;
            }
            let is_update = snap.display_lists.insert(dl_id, Arc::clone(&version)).is_some();
            let frame_len = version.frame().len();

            if is_update && scroll_active && tokio::runtime::Handle::try_current().is_ok() {
                let pace_ms = if frame_len > LARGE_DL_THRESHOLD_BYTES {
                    LARGE_DL_PACE_MS
                } else {
                    SMALL_DL_PACE_MS
                };
                let last_sent = snap.dl_last_sent_ms.get(&dl_id).copied().unwrap_or(0);
                let elapsed = now.saturating_sub(last_sent);
                if elapsed < pace_ms {
                    let flush_at = last_sent.saturating_add(pace_ms);
                    snap.deferred_dls
                        .entry(dl_id)
                        .and_modify(|t| {
                            if flush_at < *t {
                                *t = flush_at;
                            }
                        })
                        .or_insert(flush_at);
                    if !snap.dl_flush_scheduled {
                        snap.dl_flush_scheduled = true;
                        let next_at = snap
                            .deferred_dls
                            .values()
                            .copied()
                            .min()
                            .unwrap_or(flush_at);
                        Some(next_at.saturating_sub(now).max(1))
                    } else {
                        None
                    }
                } else {
                    snap.dl_last_sent_ms.insert(dl_id, now);
                    snap.deferred_dls.remove(&dl_id);
                    Self::fanout_display_list(subs, dl_id, &version);
                    None
                }
            } else {
                snap.dl_last_sent_ms.insert(dl_id, now);
                snap.deferred_dls.remove(&dl_id);
                Self::fanout_display_list(subs, dl_id, &version);
                None
            }
        };

        if let Some(delay_ms) = schedule_delay_ms {
            Self::spawn_deferred_dl_flush(Arc::clone(self), delay_ms);
        }
    }

    fn spawn_deferred_dl_flush(sink: Arc<Self>, initial_delay_ms: u64) {
        tokio::spawn(async move {
            let mut delay_ms = initial_delay_ms;
            loop {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                let next_delay = sink.flush_due_display_lists();
                match next_delay {
                    Some(ms) => delay_ms = ms,
                    None => break,
                }
            }
        });
    }

    fn flush_due_display_lists(&self) -> Option<u64> {
        let now = now_epoch_ms();
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;

        let due_ids: Vec<u64> = snap
            .deferred_dls
            .iter()
            .filter_map(|(&dl_id, &flush_at)| (flush_at <= now).then_some(dl_id))
            .collect();

        for dl_id in due_ids {
            snap.deferred_dls.remove(&dl_id);
            if let Some(version) = snap.display_lists.get(&dl_id) {
                snap.dl_last_sent_ms.insert(dl_id, now);
                Self::fanout_display_list(subs, dl_id, version);
            }
        }

        if let Some(next_at) = snap.deferred_dls.values().copied().min() {
            Some(next_at.saturating_sub(now).max(1))
        } else {
            snap.dl_flush_scheduled = false;
            None
        }
    }

    fn fanout_display_list(
        subs: &mut Vec<ActiveSubscriber>,
        dl_id: u64,
        version: &Arc<DisplayListVersion>,
    ) {
        subs.retain(|s| {
            if !s.wants_ui() {
                return !s.tx.is_closed();
            }
            s.known.lock().unwrap().send_display_list(&s.tx, dl_id, version)
        });
    }

    pub fn emit_external_video_config(&self, surface_id: u64, frame: Vec<u8>) {
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        snap.external_textures.remove(&surface_id);
        snap.external_texture_gops.remove(&surface_id);
        snap.external_texture_presents.remove(&surface_id);
        snap.external_video_configs
            .insert(surface_id, frame.clone());
        subs.retain(|s| {
            if !s.wants_video() {
                return !s.tx.is_closed();
            }
            send_droppable(&s.tx, frame.clone())
        });
    }

    pub fn emit_external_texture_present(&self, surface_id: u64, frame: Vec<u8>) {
        self.last_media_ms.store(now_epoch_ms(), Ordering::Relaxed);
        let live = stamp_media_server_time(&frame, self.clock_us());
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        // Keep the snapshot unstamped so late-joining or tab-switching viewers display immediately.
        snap.external_texture_presents.insert(surface_id, frame);
        subs.retain(|s| {
            if !s.wants_video() {
                return !s.tx.is_closed();
            }
            send_droppable(&s.tx, live.clone())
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
            // Inter-frame video bitstream (H.264/VP8/VP9/AV1): keep current keyframe-rooted
            // GOP for fast tab-switch/reconnect resync and always forward live frames.
            const MAX_TRACKED_GOPS: usize = 8;
            let mut guard = self.state.lock().unwrap();
            let (snap, subs) = &mut *guard;
            snap.external_textures.remove(&surface_id);
            snap.gop_clock = snap.gop_clock.wrapping_add(1);
            let tick = snap.gop_clock;
            if is_keyframe {
                let mut gop = VideoGop::default();
                gop.push(tick, &frame);
                snap.external_texture_gops.insert(surface_id, gop);
                if snap.external_texture_gops.len() > MAX_TRACKED_GOPS
                    && let Some(&oldest_id) = snap
                        .external_texture_gops
                        .iter()
                        .min_by_key(|(_, gop)| gop.last_seen)
                        .map(|(id, _)| id)
                {
                    snap.external_texture_gops.remove(&oldest_id);
                    snap.external_video_configs.remove(&oldest_id);
                    snap.external_texture_presents.remove(&oldest_id);
                }
            } else if let Some(gop) = snap.external_texture_gops.get_mut(&surface_id) {
                gop.push(tick, &frame);
            }
            subs.retain(|s| {
                if !s.wants_video() {
                    return !s.tx.is_closed();
                }
                send_droppable(&s.tx, frame.clone())
            });
            return;
        }

        let hash = content_id(&frame);
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        snap.external_texture_gops.remove(&surface_id);
        snap.external_video_configs.remove(&surface_id);
        snap.external_texture_presents.remove(&surface_id);
        snap.external_textures
            .insert(surface_id, (hash, frame.clone()));
        subs.retain(|s| {
            if !s.wants_ui() {
                return !s.tx.is_closed();
            }
            let mut k = s.known.lock().unwrap();
            if k.external_textures.get(&surface_id) != Some(&hash) {
                if send_droppable(&s.tx, frame.clone()) {
                    k.external_textures.insert(surface_id, hash);
                    true
                } else {
                    false
                }
            } else {
                !s.tx.is_closed()
            }
        });
    }

    pub fn emit_scene(&self, frame: Vec<u8>) {
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        Self::fanout_scene(snap, subs, frame);
    }

    fn fanout_scene(snap: &mut SessionSnapshot, subs: &mut Vec<ActiveSubscriber>, frame: Vec<u8>) {
        snap.scene_url.clone_from(&snap.page_url);
        // This scene carries every acknowledgement so far.
        snap.unsent_scroll_acks.clear();
        let mut drawn: Option<SceneResources> = None;
        subs.retain_mut(|s| {
            if !s.wants_ui() {
                return !s.tx.is_closed();
            }
            s.awaiting_scene = false;
            if s.lacks_resources {
                let drawn = drawn.get_or_insert_with(|| snap.needed_by(&frame));
                send_resources(snap, s, Some(drawn));
                // A display list held back may draw more of them than this scene does.
                s.lacks_resources = !snap.deferred_dls.is_empty();
            }
            send_droppable(&s.tx, scene_for_subscriber(snap, s, &frame))
        });
        snap.latest_scene = Some(frame);
    }

    /// Emits a `SceneFrame` together with its ordered layer topology.
    ///
    /// Whenever the set or order of composited layers changes (for example a CSS
    /// `:hover` filter or `transition: transform` promoting a card or arrow out of
    /// the main scrolling `DisplayList` and demoting it back in), any deferred
    /// `DisplayList` updates are flushed *before* the `SceneFrame` is queued. This
    /// prevents torn frames where a demoted element vanishes or a promoted element
    /// double-draws against a stale parent `DisplayList`.
    pub fn emit_scene_with_topology(&self, frame: Vec<u8>, topology: Vec<(u32, u8, u64)>) {
        let now = now_epoch_ms();
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        let topology_changed = snap
            .last_scene_topology
            .as_ref()
            .is_some_and(|prev| prev != &topology);
        if topology_changed && !snap.deferred_dls.is_empty() {
            let mut deferred_ids: Vec<u64> = snap.deferred_dls.drain().map(|(id, _)| id).collect();
            // Flush PictureShader child DLs (>= 0x5000...) before outer layer DLs (0x4000...).
            deferred_ids.sort_by_key(|&id| std::cmp::Reverse(id));
            for dl_id in deferred_ids {
                if let Some(version) = snap.display_lists.get(&dl_id) {
                    snap.dl_last_sent_ms.insert(dl_id, now);
                    Self::fanout_display_list(subs, dl_id, version);
                }
            }
        }
        snap.last_scene_topology = Some(topology);
        Self::fanout_scene(snap, subs, frame);
    }

    /// Emits the `PageMeta` `frame` of the page at `url`.
    pub fn emit_meta(&self, url: &str, frame: Vec<u8>) {
        self.emit_meta_silent(url, frame);
        if let Some(notify) = &self.on_meta_change {
            let _ = notify.send(());
        }
    }

    /// Updates `latest_meta` and forwards to all active subscribers without triggering
    /// `on_meta_change` (used for cursor-only changes that do not affect `TabList`). A page
    /// leaving a subscriber's scope is withheld from it from here on, and one entering it is
    /// shown from the next scene.
    pub fn emit_meta_silent(&self, url: &str, frame: Vec<u8>) {
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        let url_changed = snap.page_url != url;
        if url_changed {
            snap.page_url = url.to_owned();
        }
        snap.latest_meta = Some(frame.clone());
        subs.retain_mut(|s| {
            if url_changed && s.scope.is_some() {
                let withheld = !s.in_scope(url);
                if withheld != s.withheld {
                    s.set_withheld(withheld);
                    s.awaiting_scene = !withheld && s.filter.wants_ui();
                    if s.filter.wants_ui() && !send_required(&s.tx, withheld_frame(withheld)) {
                        return false;
                    }
                }
            }
            if !s.wants_ui() {
                return !s.tx.is_closed();
            }
            send_droppable(&s.tx, frame.clone())
        });
    }

    pub fn emit_cursor_regions(&self, frame: Vec<u8>) {
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        snap.latest_cursor_regions = Some(frame.clone());
        subs.retain(|s| {
            if !s.wants_ui() {
                return !s.tx.is_closed();
            }
            send_droppable(&s.tx, frame.clone())
        });
    }

    pub fn emit_a11y(&self, frame: Vec<u8>) {
        let mut guard = self.state.lock().unwrap();
        let (snap, subs) = &mut *guard;
        snap.latest_a11y = Some(frame.clone());
        subs.retain(|s| {
            if !s.wants_ui() {
                return !s.tx.is_closed();
            }
            send_droppable(&s.tx, frame.clone())
        });
    }

    pub fn emit_transient(&self, frame: Vec<u8>) {
        let kind = frame.get(3).copied().unwrap_or_default();
        let frame = if kind == MSG_AUDIO_CHUNK {
            self.last_media_ms.store(now_epoch_ms(), Ordering::Relaxed);
            stamp_media_server_time(&frame, self.clock_us())
        } else {
            frame
        };
        let mut guard = self.state.lock().unwrap();
        guard.1.retain(|s| {
            let wanted = if kind == MSG_AUDIO_CHUNK {
                !s.withheld && s.filter.wants_audio()
            } else if is_media_message(kind) {
                s.wants_video()
            } else {
                s.wants_ui()
            };
            if !wanted {
                return !s.tx.is_closed();
            }
            send_droppable(&s.tx, frame.clone())
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bvs_proto::{Rect, TextCaret};

    #[test]
    fn a_client_that_takes_patches_is_sent_what_changed_since_the_version_it_holds() {
        use crate::scene_resources::tests::display_list_of;
        use bvs_proto::{PaintOp, PatchBases};

        const DL: u64 = 0x4000_0000_0000_0001;
        let version = |edit: f32| {
            let mut ops: Vec<PaintOp> = (0..400)
                .map(|i| PaintOp::Translate { dx: ((i * 7919) % 1009) as f32, dy: i as f32 })
                .collect();
            ops[200] = PaintOp::Translate { dx: edit, dy: edit };
            display_list_of(DL, ops)
        };
        let drawn = |frame: &[u8]| decode_server_message(frame).unwrap();
        let restored = |frame: &[u8], bases: &mut PatchBases| {
            bases.restore(frame).unwrap().unwrap_or_else(|| frame.to_vec())
        };

        let sink = SessionSink::new(None);
        let (patched_tx, mut patched_rx) = mpsc::channel(16);
        let (whole_tx, mut whole_rx) = mpsc::channel(16);
        let known = Arc::new(Mutex::new(ClientKnownResources::new(Understands { patches: true, ..Default::default() })));
        let mut bases = PatchBases::default();
        let sub = sink.attach(patched_tx.clone(), Arc::clone(&known));
        sink.attach(whole_tx, Arc::new(Mutex::new(ClientKnownResources::default())));

        for edit in [1.0, 2.0, 3.0] {
            sink.emit_display_list(DL, version(edit));
            assert_eq!(whole_rx.try_recv().unwrap(), version(edit));
            let frame = patched_rx.try_recv().unwrap();
            assert_eq!(edit > 1.0, frame.len() < 100, "{} bytes", frame.len());
            assert_eq!(drawn(&restored(&frame, &mut bases)), drawn(&version(edit)));
        }

        // Away on another tab the client misses a version; the patch starts from the one it holds.
        sink.detach_if(sub);
        sink.emit_display_list(DL, version(4.0));
        sink.emit_display_list(DL, version(5.0));
        sink.attach(patched_tx, known);
        let frame = patched_rx.try_recv().unwrap();
        assert!(frame.len() < 100);
        assert_eq!(drawn(&restored(&frame, &mut bases)), drawn(&version(5.0)));

        // Evicted, it comes whole again.
        let evict = encode_server_message(&ServerMessage::EvictResources {
            fonts: vec![],
            images: vec![],
            display_lists: vec![DL],
        });
        sink.evict_resources(&[], &[], &[DL], evict);
        bases.restore(&patched_rx.try_recv().unwrap()).unwrap();
        sink.emit_display_list(DL, version(6.0));
        assert_eq!(patched_rx.try_recv().unwrap(), version(6.0));
    }

    #[test]
    fn attach_skips_known_resources_and_orders_picture_shaders_first() {
        let sink = SessionSink::new(None);
        sink.emit_font(1, b"font-1".to_vec());
        sink.emit_image(2, b"img-2".to_vec());
        sink.emit_display_list(0x4000_0000_0000_0001, b"layer-dl".to_vec());
        sink.emit_display_list(0x5000_0000_0000_0001, b"shader-dl".to_vec());
        sink.emit_scene(b"scene-1".to_vec());
        sink.emit_meta("https://example.com/", b"meta-1".to_vec());

        let known = Arc::new(Mutex::new(ClientKnownResources::default()));
        let (tx1, mut rx1) = mpsc::channel(64);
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
        let (tx2, mut rx2) = mpsc::channel(64);
        sink.attach(tx2, Arc::clone(&known));
        let mut delta_batch = Vec::new();
        while let Ok(f) = rx2.try_recv() {
            delta_batch.push(f);
        }
        assert_eq!(delta_batch, vec![b"scene-1".to_vec(), b"meta-1".to_vec()]);

        // Reconnect with a fresh client (empty ClientKnownResources) gets full snapshot!
        let fresh = Arc::new(Mutex::new(ClientKnownResources::default()));
        let (tx3, mut rx3) = mpsc::channel(64);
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
        let (tx1, mut rx1) = mpsc::channel(64);
        let sub1 = sink.attach(tx1, known1);

        let known2 = Arc::new(Mutex::new(ClientKnownResources::default()));
        let (tx2, mut rx2) = mpsc::channel(64);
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
    fn paused_video_replays_through_the_presented_frame_after_a_long_keyframe_interval() {
        let sink = SessionSink::new(None);
        sink.emit_external_video_config(42, b"config".to_vec());
        for index in 0..600u32 {
            sink.emit_external_texture(42, 6, index == 0, index.to_le_bytes().to_vec());
        }
        sink.emit_external_texture_present(42, b"paused".to_vec());
        let (tx, mut rx) = mpsc::channel(1024);
        sink.attach_filtered(tx, Arc::default(), SubscriberFilter::MediaOnly);
        assert_eq!(rx.try_recv().unwrap(), b"config");
        for index in 0..600u32 {
            assert_eq!(rx.try_recv().unwrap(), index.to_le_bytes());
        }
        assert_eq!(rx.try_recv().unwrap(), b"paused");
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
        let (tx, mut rx) = mpsc::channel(64);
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

    #[tokio::test]
    async fn display_list_pacing_coalesces_updates_during_scroll_and_flushes_latest() {
        let sink = Arc::new(SessionSink::new(None));
        let known = Arc::new(Mutex::new(ClientKnownResources::default()));
        let (tx, mut rx) = mpsc::channel(64);
        sink.attach(tx, known);

        sink.note_scroll_activity();

        // Brand-new DL always emits immediately even during active scroll.
        sink.emit_display_list_paced(0x4000_0000_0000_0005, b"v1".to_vec());
        assert_eq!(rx.try_recv().unwrap(), b"v1");

        // Rapid burst of updates to the same DL during active scroll should be coalesced.
        sink.emit_display_list_paced(0x4000_0000_0000_0005, b"v2".to_vec());
        sink.emit_display_list_paced(0x4000_0000_0000_0005, b"v3".to_vec());
        sink.emit_display_list_paced(0x4000_0000_0000_0005, b"v4".to_vec());
        assert!(rx.try_recv().is_err());

        // Trailing-edge flush delivers only the latest version ("v4").
        let flushed = tokio::time::timeout(Duration::from_millis(300), rx.recv())
            .await
            .expect("trailing-edge flush timed out")
            .unwrap();
        assert_eq!(flushed, b"v4");
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn ui_only_and_media_only_subscribers_split_lanes_cleanly() {
        let sink = SessionSink::new(None);
        sink.emit_scene(b"scene-1".to_vec());
        sink.emit_external_video_config(99, b"cfg-99".to_vec());
        sink.emit_external_texture(99, 7, true, b"av1-kf".to_vec());
        sink.emit_external_texture(99, 7, false, b"av1-d1".to_vec());
        sink.emit_external_texture_present(99, b"pres-99".to_vec());

        let (ui_tx, mut ui_rx) = mpsc::channel(64);
        sink.attach_filtered(
            ui_tx,
            Arc::new(Mutex::new(ClientKnownResources::default())),
            SubscriberFilter::UiOnly,
        );
        let mut ui_out = Vec::new();
        while let Ok(f) = ui_rx.try_recv() {
            ui_out.push(f);
        }
        assert_eq!(ui_out, vec![b"scene-1".to_vec()]);

        let (media_tx, mut media_rx) = mpsc::channel(64);
        sink.attach_filtered(
            media_tx,
            Arc::new(Mutex::new(ClientKnownResources::default())),
            SubscriberFilter::MediaOnly,
        );
        let mut media_out = Vec::new();
        while let Ok(f) = media_rx.try_recv() {
            media_out.push(f);
        }
        assert_eq!(
            media_out,
            vec![
                b"cfg-99".to_vec(),
                b"av1-kf".to_vec(),
                b"av1-d1".to_vec(),
                b"pres-99".to_vec()
            ]
        );
    }

    #[tokio::test]
    async fn scene_topology_change_flushes_deferred_display_lists_before_scene() {
        let sink = Arc::new(SessionSink::new(None));
        let known = Arc::new(Mutex::new(ClientKnownResources::default()));
        let (tx, mut rx) = mpsc::channel(64);
        sink.attach(tx, known);

        let main_dl = 0x4000_0000_0000_0007;
        let hover_dl = 0x4000_0000_0000_0063;
        let shader_dl = 0x5000_0000_0000_0001;

        // Initial steady-state frame with only the main scrolling layer.
        sink.emit_display_list_paced(main_dl, b"main-full".to_vec());
        sink.emit_scene_with_topology(b"scene-0".to_vec(), vec![(7, 0, main_dl)]);
        assert_eq!(rx.try_recv().unwrap(), b"main-full");
        assert_eq!(rx.try_recv().unwrap(), b"scene-0");

        // User starts scrolling; an in-place repaint with unchanged topology stays paced.
        sink.note_scroll_activity();
        sink.emit_display_list_paced(main_dl, b"main-tick".to_vec());
        sink.emit_scene_with_topology(b"scene-1".to_vec(), vec![(7, 0, main_dl)]);
        assert_eq!(rx.try_recv().unwrap(), b"scene-1");
        assert!(rx.try_recv().is_err());

        // Cursor scrolls onto a card with `:hover { filter: brightness(0.97) }`:
        // Chromium carves the card out of `main_dl`, emits new `hover_dl`, and updates topology.
        sink.emit_display_list_paced(shader_dl, b"shader-v1".to_vec());
        assert_eq!(rx.try_recv().unwrap(), b"shader-v1");
        sink.emit_display_list_paced(shader_dl, b"shader-v2".to_vec()); // deferred update
        sink.emit_display_list_paced(main_dl, b"main-carved".to_vec()); // deferred update
        sink.emit_display_list_paced(hover_dl, b"hover-card".to_vec()); // brand-new -> immediate
        assert_eq!(rx.try_recv().unwrap(), b"hover-card");
        sink.emit_scene_with_topology(
            b"scene-2-promoted".to_vec(),
            vec![(7, 0, main_dl), (99, 0, hover_dl)],
        );

        // Deferred child shader + carved main DL must flush strictly before the promoted SceneFrame.
        assert_eq!(rx.try_recv().unwrap(), b"shader-v2");
        assert_eq!(rx.try_recv().unwrap(), b"main-carved");
        assert_eq!(rx.try_recv().unwrap(), b"scene-2-promoted");
        assert!(rx.try_recv().is_err());

        // Cursor scrolls off the card: Chromium restores the card into `main_dl` and drops `hover_dl`.
        sink.emit_display_list_paced(main_dl, b"main-restored".to_vec()); // would defer 180ms!
        assert!(rx.try_recv().is_err());
        sink.emit_scene_with_topology(b"scene-3-demoted".to_vec(), vec![(7, 0, main_dl)]);

        // Restored main DL must flush strictly before the demoted SceneFrame so the card never vanishes.
        assert_eq!(rx.try_recv().unwrap(), b"main-restored");
        assert_eq!(rx.try_recv().unwrap(), b"scene-3-demoted");
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn per_client_scroll_acks_are_stamped_independently_in_scene_frames() {
        let sink = SessionSink::new(None);
        let (tx1, mut rx1) = mpsc::channel(16);
        let (tx2, mut rx2) = mpsc::channel(16);
        sink.attach_client(
            1,
            tx1,
            Arc::new(Mutex::new(ClientKnownResources::default())),
            SubscriberFilter::All,
            None,
        );
        sink.attach_client(
            2,
            tx2,
            Arc::new(Mutex::new(ClientKnownResources::default())),
            SubscriberFilter::All,
            None,
        );
        sink.note_client_scroll_ack(1, 42, 0);
        sink.note_client_scroll_ack(2, 7, 0);

        let scene = ServerMessage::SceneFrame {
            frame_seq: 9,
            ack_input_seq: 999,
            viewport_w: 1920.0,
            viewport_h: 1080.0,
            dpr: 2.0,
            clear_color: 0xFFFF_FFFF,
            scroll_nodes: Vec::new(),
            layers: Vec::new(),
            text_caret: None,
        };
        sink.emit_scene(encode_server_message(&scene));

        let m1 = decode_server_message(&rx1.try_recv().unwrap()).unwrap();
        let m2 = decode_server_message(&rx2.try_recv().unwrap()).unwrap();
        let ServerMessage::SceneFrame { ack_input_seq: a1, .. } = m1 else {
            panic!("expected SceneFrame for client 1");
        };
        let ServerMessage::SceneFrame { ack_input_seq: a2, .. } = m2 else {
            panic!("expected SceneFrame for client 2");
        };
        assert_eq!(a1, 42);
        assert_eq!(a2, 7);
    }

    #[test]
    fn only_a_client_that_types_ahead_is_sent_alphabets() {
        let sink = SessionSink::new(None);
        let attach = |client_id, typing| {
            let (tx, rx) = mpsc::channel(16);
            let known = ClientKnownResources::new(Understands { typing, ..Default::default() });
            sink.attach_client(
                client_id,
                tx,
                Arc::new(Mutex::new(known)),
                SubscriberFilter::All,
                None,
            );
            rx
        };
        let mut typist = attach(1, true);
        let mut other_typist = attach(2, true);
        let mut old = attach(3, false);

        sink.emit_alphabet(7, 70, b"alphabet".to_vec());
        sink.emit_alphabet(7, 70, b"alphabet".to_vec());
        assert_eq!(typist.try_recv().unwrap(), b"alphabet");
        assert!(typist.try_recv().is_err(), "it already holds the alphabet");
        assert_eq!(other_typist.try_recv().unwrap(), b"alphabet");
        // The same letters in a font that was given more glyphs, or that of another tab.
        sink.emit_alphabet(7, 71, b"changed".to_vec());
        assert_eq!(typist.try_recv().unwrap(), b"changed");
        assert_eq!(other_typist.try_recv().unwrap(), b"changed");

        assert!(old.try_recv().is_err());

        assert_eq!(attach(4, true).try_recv().unwrap(), b"changed", "one that connects later");
    }

    fn scene_with_caret(last_press: u64) -> ServerMessage {
        ServerMessage::SceneFrame {
            frame_seq: 1,
            ack_input_seq: 0,
            viewport_w: 800.0,
            viewport_h: 600.0,
            dpr: 1.0,
            clear_color: 0xFFFF_FFFF,
            scroll_nodes: Vec::new(),
            layers: Vec::new(),
            text_caret: Some(TextCaret {
                field_id: 1,
                length: 0,
                room: u32::MAX,
                left: 10.0,
                x: 10.0,
                baseline: 22.0,
                top: 10.0,
                bottom: 26.0,
                clip: Rect::xywh(10.0, 8.0, 100.0, 20.0),
                color: 0xFF00_0000,
                caret_color: 0xFF00_0000,
                letter_spacing: 0.0,
                alphabet_id: 7,
                last_press,
            }),
        }
    }

    #[test]
    fn each_typist_is_told_which_of_its_own_presses_a_scene_shows() {
        let sink = SessionSink::new(None);
        let attach = |client_id| {
            let (tx, rx) = mpsc::channel(16);
            let known = ClientKnownResources::new(Understands { typing: true, ..Default::default() });
            let known = Arc::new(Mutex::new(known));
            sink.attach_client(client_id, tx, known, SubscriberFilter::All, None);
            rx
        };
        let last_press = |rx: &mut mpsc::Receiver<Vec<u8>>| {
            match decode_server_message(&rx.try_recv().unwrap()).unwrap() {
                ServerMessage::SceneFrame { text_caret: Some(caret), .. } => caret.last_press,
                other => panic!("expected a scene with a caret, not {other:?}"),
            }
        };
        let (mut one, mut two) = (attach(1), attach(2));
        sink.note_press(1, 10);
        let shown = sink.note_press(2, 70);
        sink.note_press(1, 11);

        let made_us = (shown * 1e6).round() as u64;
        sink.emit_scene(encode_server_message(&scene_with_caret(made_us)));
        assert_eq!((last_press(&mut one), last_press(&mut two)), (10, 70));
        assert_eq!(last_press(&mut attach(1)), 10, "one that connects later");
    }

    #[test]
    fn a_scene_needs_its_alphabet_and_the_font_of_it() {
        let mut snap = SessionSnapshot::default();
        for (id, font_id) in [(7, 70), (8, 80)] {
            snap.alphabets.insert(id, Alphabet { font_id, hash: id, frame: Vec::new() });
        }
        let scene = encode_server_message(&scene_with_caret(0));
        let needed = snap.needed_by(&scene);
        assert_eq!(needed.alphabet, Some(7));
        assert_eq!(needed.fonts, HashSet::from([70]));
    }

    #[test]
    fn an_acknowledged_scroll_no_scene_carries_is_sent_with_the_latest_scene_again() {
        let sink = SessionSink::new(None);
        let (tx, mut rx) = mpsc::channel(16);
        sink.attach_client(
            1,
            tx,
            Arc::new(Mutex::new(ClientKnownResources::default())),
            SubscriberFilter::All,
            None,
        );
        let scene = |frame_seq| {
            encode_server_message(&ServerMessage::SceneFrame {
                frame_seq,
                ack_input_seq: 0,
                viewport_w: 800.0,
                viewport_h: 600.0,
                dpr: 1.0,
                clear_color: 0xFFFF_FFFF,
                scroll_nodes: Vec::new(),
                layers: Vec::new(),
                text_caret: None,
            })
        };
        let ack_of = |frame: Vec<u8>| match decode_server_message(&frame).unwrap() {
            ServerMessage::SceneFrame { ack_input_seq, frame_seq, .. } => (frame_seq, ack_input_seq),
            other => panic!("expected a SceneFrame, got {other:?}"),
        };
        sink.emit_scene(scene(5));
        assert_eq!(ack_of(rx.try_recv().unwrap()), (5, 0));

        // A scene drawn after the acknowledgement carries it: nothing more is sent.
        sink.note_client_scroll_ack(1, 3, 1_000);
        sink.emit_scene(scene(6));
        assert_eq!(ack_of(rx.try_recv().unwrap()), (6, 3));
        sink.send_unsent_scroll_acks(1_000 + SCROLL_ACK_WITHOUT_SCENE_MS);
        assert!(rx.try_recv().is_err());

        // A scroll that draws nothing: the latest scene goes again, with the acknowledgement.
        sink.note_client_scroll_ack(1, 4, 2_000);
        sink.send_unsent_scroll_acks(2_000 + SCROLL_ACK_WITHOUT_SCENE_MS - 1);
        assert!(rx.try_recv().is_err(), "a scene may yet come");
        sink.send_unsent_scroll_acks(2_000 + SCROLL_ACK_WITHOUT_SCENE_MS);
        assert_eq!(ack_of(rx.try_recv().unwrap()), (6, 4));
        sink.send_unsent_scroll_acks(2_000 + 10 * SCROLL_ACK_WITHOUT_SCENE_MS);
        assert!(rx.try_recv().is_err(), "once");
    }

    #[test]
    fn the_sink_knows_who_watches_and_the_latest_scene_seq() {
        let sink = SessionSink::new(None);
        assert_eq!(sink.viewer_count(), 0);
        assert_eq!(sink.latest_scene_seq(), 0);
        let known = || Arc::new(Mutex::new(ClientKnownResources::default()));
        let (page_tx, page_rx) = mpsc::channel(16);
        let (media_tx, _media_rx) = mpsc::channel(16);
        sink.attach_filtered(page_tx, known(), SubscriberFilter::All);
        sink.attach_filtered(media_tx, known(), SubscriberFilter::MediaOnly);
        assert_eq!(sink.viewer_count(), 1, "a media-only subscriber is not looking");

        let scene = |frame_seq| ServerMessage::SceneFrame {
            frame_seq,
            ack_input_seq: 0,
            viewport_w: 800.0,
            viewport_h: 600.0,
            dpr: 1.0,
            clear_color: 0xFFFF_FFFF,
            scroll_nodes: Vec::new(),
            layers: Vec::new(),
            text_caret: None,
        };
        sink.emit_scene(encode_server_message(&scene(41)));
        sink.emit_scene(encode_server_message(&scene(42)));
        assert_eq!(sink.latest_scene_seq(), 42);

        drop(page_rx);
        assert_eq!(sink.viewer_count(), 0, "a viewer that went away does not count");
    }

    mod page_scopes {
        use super::*;
        use crate::scene_resources::tests::{display_list_of, glyphs, image, scene_of};

        const HOME: &str = "https://docs.example.com/";

        fn on_example(url: &str) -> bool {
            url.starts_with("https://docs.example.com/")
        }

        fn meta(url: &str) -> Vec<u8> {
            encode_server_message(&ServerMessage::PageMeta {
                url: url.to_owned(),
                title: url.to_owned(),
                cursor: bvs_proto::CursorKind::Default,
                can_go_back: true,
                can_go_forward: false,
                is_loading: false,
            })
        }

        fn font(id: u64) -> Vec<u8> {
            encode_server_message(&ServerMessage::DefineFont {
                font_id: id,
                ttc_index: 0,
                family_hint: format!("font-{id}"),
                axes: Vec::new(),
                data: vec![id as u8; 4],
            })
        }

        fn layer(id: u64) -> bvs_proto::LayerQuadKind {
            bvs_proto::LayerQuadKind::DisplayList { display_list_id: id }
        }

        fn attach_scoped(sink: &SessionSink, filter: SubscriberFilter) -> mpsc::Receiver<Vec<u8>> {
            let (tx, rx) = mpsc::channel(64);
            sink.attach_client(
                7,
                tx,
                Arc::new(Mutex::new(ClientKnownResources::default())),
                filter,
                Some(Arc::new(on_example)),
            );
            rx
        }

        fn drain(rx: &mut mpsc::Receiver<Vec<u8>>) -> Vec<Vec<u8>> {
            std::iter::from_fn(|| rx.try_recv().ok()).collect()
        }

        fn withheld(on: bool) -> Vec<u8> {
            withheld_frame(on)
        }

        #[test]
        fn separate_audio_skips_video_replay_and_follows_the_same_site_scope() {
            let sink = SessionSink::new(None);
            sink.emit_meta(HOME, meta(HOME));
            sink.emit_external_texture(42, 5, true, b"key".to_vec());
            sink.emit_scene(scene_of(vec![LayerQuadKind::ExternalTexture {
                surface_id: 42,
                dst_rect: bvs_proto::Rect::xywh(0.0, 0.0, 8.0, 8.0),
            }]));
            let mut audio = attach_scoped(&sink, SubscriberFilter::AudioOnly);
            let mut video = attach_scoped(&sink, SubscriberFilter::VideoOnly);
            let mut native = attach_scoped(&sink, SubscriberFilter::AllExceptAudio);
            assert_eq!(drain(&mut video), vec![b"key".to_vec()]);
            assert!(drain(&mut native).contains(&b"key".to_vec()));
            let packet = vec![0x56, 0x42, 1, MSG_AUDIO_CHUNK];
            sink.emit_transient(packet.clone());
            assert_eq!(drain(&mut audio), vec![packet.clone()]);
            assert!(drain(&mut video).is_empty());
            assert!(drain(&mut native).is_empty());

            let away = "https://other.com/";
            sink.emit_meta(away, meta(away));
            sink.emit_transient(packet);
            assert!(drain(&mut audio).is_empty());
        }

        #[test]
        fn a_scoped_subscriber_sees_its_pages_and_nothing_of_the_others() {
            let sink = SessionSink::new(None);
            let (dl_home, dl_away, dl_back) =
                (0x4000_0000_0000_0001, 0x4000_0000_0000_0002, 0x4000_0000_0000_0003);
            sink.emit_meta(HOME, meta(HOME));
            sink.emit_font(1, font(1));
            sink.emit_display_list(dl_home, display_list_of(dl_home, vec![glyphs(1)]));
            let home_scene = scene_of(vec![layer(dl_home)]);
            sink.emit_scene(home_scene.clone());

            let mut rx = attach_scoped(&sink, SubscriberFilter::All);
            let (all_tx, mut all_rx) = mpsc::channel(64);
            sink.attach(all_tx, Arc::new(Mutex::new(ClientKnownResources::default())));
            assert_eq!(
                drain(&mut rx),
                vec![
                    font(1),
                    display_list_of(dl_home, vec![glyphs(1)]),
                    home_scene.clone(),
                    meta(HOME)
                ]
            );
            drain(&mut all_rx);

            // The tab leaves the site: everything of the page there is withheld.
            let away = "https://mail.other.com/inbox";
            sink.emit_meta(away, meta(away));
            sink.emit_font(2, font(2));
            sink.emit_image(3, b"away-image".to_vec());
            sink.emit_display_list(dl_away, display_list_of(dl_away, vec![glyphs(2), image(3)]));
            sink.emit_scene(scene_of(vec![layer(dl_away)]));
            sink.emit_a11y(b"away-a11y".to_vec());
            sink.emit_cursor_regions(b"away-regions".to_vec());
            sink.emit_transient(b"away-transient".to_vec());
            assert_eq!(drain(&mut rx), vec![withheld(true)]);
            assert_eq!(drain(&mut all_rx).len(), 8, "other viewers see the page");

            // Back on the site: shown again, from the page's first scene, with only what it draws.
            let back = "https://docs.example.com/next";
            sink.emit_meta(back, meta(back));
            assert_eq!(drain(&mut rx), vec![withheld(false), meta(back)]);
            let back_list = display_list_of(dl_back, vec![glyphs(2)]);
            sink.emit_display_list(dl_back, back_list.clone());
            let back_scene = scene_of(vec![layer(dl_back)]);
            sink.emit_scene(back_scene.clone());
            assert_eq!(drain(&mut rx), vec![back_list, font(2), back_scene]);
        }

        #[test]
        fn a_scoped_subscriber_attaching_between_an_image_and_its_scene_gets_the_image() {
            let sink = SessionSink::new(None);
            let dl = 0x4000_0000_0000_0001;
            sink.emit_meta(HOME, meta(HOME));
            sink.emit_scene(scene_of(Vec::new()));
            sink.emit_image(3, b"image".to_vec());

            let mut rx = attach_scoped(&sink, SubscriberFilter::All);
            assert!(!drain(&mut rx).contains(&b"image".to_vec()), "the page does not draw it yet");
            sink.emit_display_list(dl, display_list_of(dl, vec![image(3)]));
            let scene = scene_of(vec![layer(dl)]);
            sink.emit_scene(scene.clone());
            assert_eq!(
                drain(&mut rx),
                vec![display_list_of(dl, vec![image(3)]), b"image".to_vec(), scene]
            );
        }

        #[test]
        fn a_scoped_subscriber_attaching_elsewhere_is_withheld_until_its_site_draws() {
            let sink = SessionSink::new(None);
            let away = "https://other.com/";
            sink.emit_meta(away, meta(away));
            sink.emit_image(3, b"away-image".to_vec());
            sink.emit_scene(scene_of(Vec::new()));

            let mut rx = attach_scoped(&sink, SubscriberFilter::All);
            let mut media_rx = attach_scoped(&sink, SubscriberFilter::MediaOnly);
            assert_eq!(drain(&mut rx), vec![withheld(true)]);
            sink.emit_external_texture(9, 5, true, b"away-video".to_vec());
            assert!(drain(&mut media_rx).is_empty());

            // The site shows but has not drawn yet: its last scene is still the other page's.
            sink.emit_meta(HOME, meta(HOME));
            let mut late = attach_scoped(&sink, SubscriberFilter::All);
            assert_eq!(drain(&mut late), vec![meta(HOME)]);
            assert_eq!(drain(&mut rx), vec![withheld(false), meta(HOME)]);

            sink.emit_external_texture(9, 5, true, b"home-video".to_vec());
            assert_eq!(drain(&mut media_rx), vec![b"home-video".to_vec()]);
            let home_scene = scene_of(Vec::new());
            sink.emit_scene(home_scene.clone());
            for rx in [&mut late, &mut rx] {
                assert_eq!(drain(rx), vec![b"home-video".to_vec(), home_scene.clone()]);
            }
        }

        #[test]
        fn refresh_scopes_unwithholds_and_replays_static_scene_when_allowlist_expands() {
            let sink = SessionSink::new(None);
            let away = "https://other.com/";
            let away_scene = scene_of(Vec::new());
            sink.emit_meta(away, meta(away));
            sink.emit_scene(away_scene.clone());

            let allowed = Arc::new(std::sync::RwLock::new(vec![HOME.to_owned()]));
            let allowed_clone = Arc::clone(&allowed);
            let scope: PageScope = Arc::new(move |url| {
                allowed_clone.read().unwrap().iter().any(|u| u == url)
            });

            let (tx, mut rx) = mpsc::channel(16);
            let known = Arc::new(Mutex::new(ClientKnownResources::default()));
            sink.attach_client(1, tx, known, SubscriberFilter::All, Some(scope));
            assert_eq!(drain(&mut rx), vec![withheld(true)]);

            allowed.write().unwrap().push(away.to_owned());
            sink.refresh_scopes();
            assert_eq!(
                drain(&mut rx),
                vec![withheld(false), away_scene, meta(away)]
            );
        }
    }
}
