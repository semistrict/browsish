//! Images on a stream of their own (`GET /image-stream`), so that a viewer on a slow link gets
//! what it typed without waiting for the pictures.
//!
//! A viewer that connects with `images=<key>`, a random string of its own making, is sent its
//! `DefineImage`s, and the `EvictResources` of images, on the `/image-stream?key=<key>` it then
//! opens. Both go through one queue, because an image is named after its content: one that is
//! evicted and later drawn again has the same id, and the client must see the three messages in
//! that order. An image evicted while it still waits in the queue is never sent.
//!
//! A viewer that does not open the stream in time (something between may hold back streamed
//! responses) is sent its images on the WebSocket after all.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bvs_proto::{
    MSG_DEFINE_IMAGE, MSG_EVICT_RESOURCES, ServerMessage, decode_server_envelope,
    decode_server_message, encode_server_message,
};
use tokio::sync::Notify;
use tokio::time::Instant;

/// How long images wait for the viewer to open its stream.
const OPEN_WITHIN: Duration = Duration::from_secs(10);
const MSG_TYPE_OFFSET: usize = 3;

/// The lanes of the viewers connected now, by key.
#[derive(Default)]
pub(crate) struct ImageLanes(Mutex<HashMap<String, Arc<ImageLane>>>);

impl ImageLanes {
    /// Gives a viewer that has just connected its lane. `None` if the key cannot be one, or is
    /// taken: that viewer gets its images on the WebSocket.
    pub(crate) fn connect(self: &Arc<Self>, key: &str) -> Option<ViewerLane> {
        if !(16..=64).contains(&key.len()) || !key.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return None;
        }
        let mut lanes = self.0.lock().unwrap();
        if lanes.contains_key(key) {
            return None;
        }
        let lane = Arc::new(ImageLane::default());
        lanes.insert(key.to_owned(), Arc::clone(&lane));
        Some(ViewerLane {
            lane,
            key: key.to_owned(),
            lanes: Arc::clone(self),
            open_by: Instant::now() + OPEN_WITHIN,
        })
    }

    /// The stream of the viewer with `key`, which only one request may have.
    pub(crate) fn open(&self, key: &str) -> Result<ImageStream, NoStream> {
        let lane = self.0.lock().unwrap().get(key).cloned().ok_or(NoStream::ImagesInline)?;
        let mut inner = lane.inner.lock().unwrap();
        match inner.phase {
            Phase::Waiting => inner.phase = Phase::Open,
            Phase::Open | Phase::Broken => return Err(NoStream::Taken),
            Phase::Closed => return Err(NoStream::ImagesInline),
        }
        drop(inner);
        Ok(ImageStream(lane))
    }
}

/// Why a request gets no stream.
#[derive(Debug, PartialEq)]
pub(crate) enum NoStream {
    /// No viewer with this key waits for its images here: they come on its WebSocket.
    ImagesInline,
    /// Another request had it (browsers and proxies repeat a GET that broke early), and with it
    /// images this one would miss.
    Taken,
}

#[derive(Clone, Copy, Default, PartialEq)]
enum Phase {
    /// The viewer has yet to open its stream.
    #[default]
    Waiting,
    Open,
    /// The stream broke, and lost what it carried: the viewer has to connect again.
    Broken,
    /// The viewer has gone, or gets its images on the WebSocket.
    Closed,
}

enum Queued {
    Image { id: u64, frame: Vec<u8> },
    Evict(Vec<u64>),
}

impl Queued {
    fn into_frame(self) -> Vec<u8> {
        match self {
            Self::Image { frame, .. } => frame,
            Self::Evict(images) => evict_frame(vec![], images, vec![]),
        }
    }
}

fn evict_frame(fonts: Vec<u64>, images: Vec<u64>, display_lists: Vec<u64>) -> Vec<u8> {
    encode_server_message(&ServerMessage::EvictResources { fonts, images, display_lists })
}

/// Separates the images from an `EvictResources` frame, for a connection that carries them apart:
/// what is left of the frame (`None` if it named only images), and the images.
pub(crate) fn split_eviction(frame: Vec<u8>) -> (Option<Vec<u8>>, Vec<u64>) {
    match decode_server_message(&frame) {
        Ok(ServerMessage::EvictResources { fonts, images, display_lists }) if !images.is_empty() => {
            let rest = (!fonts.is_empty() || !display_lists.is_empty())
                .then(|| evict_frame(fonts, vec![], display_lists));
            (rest, images)
        }
        _ => (Some(frame), vec![]),
    }
}

/// The frame that evicts `images` alone.
pub(crate) fn evict_images(images: Vec<u64>) -> Vec<u8> {
    Queued::Evict(images).into_frame()
}

fn image_id(frame: &[u8]) -> Option<u64> {
    let (_, payload) = decode_server_envelope(frame).ok()?;
    Some(u64::from_le_bytes(payload.get(..8)?.try_into().ok()?))
}

#[derive(Default)]
struct Inner {
    phase: Phase,
    queue: VecDeque<Queued>,
}

#[derive(Default)]
struct ImageLane {
    inner: Mutex<Inner>,
    changed: Notify,
}

impl ImageLane {
    /// Ends the lane in `phase`; returns what it had not delivered.
    fn end(&self, phase: Phase) -> VecDeque<Queued> {
        let mut inner = self.inner.lock().unwrap();
        inner.phase = phase;
        self.changed.notify_one();
        std::mem::take(&mut inner.queue)
    }
}

/// The end of a lane that the viewer's WebSocket feeds.
pub(crate) struct ViewerLane {
    lane: Arc<ImageLane>,
    key: String,
    lanes: Arc<ImageLanes>,
    open_by: Instant,
}

impl ViewerLane {
    /// Takes `frame`, or what of it concerns images; returns what goes on the WebSocket.
    pub(crate) fn route(&self, frame: Vec<u8>) -> Option<Vec<u8>> {
        let msg_type = frame.get(MSG_TYPE_OFFSET).copied();
        if !matches!(msg_type, Some(MSG_DEFINE_IMAGE | MSG_EVICT_RESOURCES)) {
            return Some(frame);
        }
        let mut inner = self.lane.inner.lock().unwrap();
        if matches!(inner.phase, Phase::Broken | Phase::Closed) {
            return Some(frame);
        }
        let rest = if msg_type == Some(MSG_DEFINE_IMAGE) {
            let Some(id) = image_id(&frame) else {
                return Some(frame);
            };
            inner.queue.push_back(Queued::Image { id, frame });
            None
        } else {
            let (rest, images) = split_eviction(frame);
            let mut evicted: HashSet<u64> = images.into_iter().collect();
            inner.queue.retain(|queued| match queued {
                Queued::Image { id, .. } => !evicted.remove(id),
                Queued::Evict(_) => true,
            });
            if !evicted.is_empty() {
                inner.queue.push_back(Queued::Evict(evicted.into_iter().collect()));
            }
            rest
        };
        self.lane.changed.notify_one();
        rest
    }

    /// Waits until the viewer is overdue to open its stream, for good if it has. Returns what
    /// has queued up, for the WebSocket, which carries the images from then on.
    pub(crate) async fn overdue(&self) -> Vec<Vec<u8>> {
        tokio::time::sleep_until(self.open_by).await;
        if self.lane.inner.lock().unwrap().phase != Phase::Waiting {
            std::future::pending::<()>().await;
        }
        tracing::warn!("the viewer opened no image stream: its images go on the WebSocket");
        self.lane.end(Phase::Closed).into_iter().map(Queued::into_frame).collect()
    }
}

impl Drop for ViewerLane {
    fn drop(&mut self) {
        self.lanes.0.lock().unwrap().remove(&self.key);
        self.lane.end(Phase::Closed);
    }
}

/// The end of a lane that the viewer's `/image-stream` drains, as fast as its link allows.
pub(crate) struct ImageStream(Arc<ImageLane>);

impl ImageStream {
    /// The next frame; `None` once the viewer's WebSocket has closed.
    pub(crate) async fn next(&self) -> Option<Vec<u8>> {
        loop {
            {
                let mut inner = self.0.inner.lock().unwrap();
                if let Some(queued) = inner.queue.pop_front() {
                    return Some(queued.into_frame());
                }
                if inner.phase != Phase::Open {
                    return None;
                }
            }
            self.0.changed.notified().await;
        }
    }
}

impl Drop for ImageStream {
    fn drop(&mut self) {
        // Unless the viewer went first, the stream broke.
        if self.0.inner.lock().unwrap().phase == Phase::Open {
            self.0.end(Phase::Broken);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bvs_proto::ImageEncoding;

    const KEY: &str = "0123456789abcdef";

    fn image(id: u64) -> Vec<u8> {
        encode_server_message(&ServerMessage::DefineImage {
            image_id: id,
            encoding: ImageEncoding::Png,
            width: 1,
            height: 1,
            data: vec![7; 32],
        })
    }

    #[tokio::test]
    async fn images_and_their_evictions_take_the_lane_in_order() {
        let lanes = Arc::new(ImageLanes::default());
        let viewer = lanes.connect(KEY).unwrap();
        let stream = lanes.open(KEY).unwrap();
        assert_eq!(lanes.open(KEY).err(), Some(NoStream::Taken), "one stream a viewer");

        let no_image = evict_frame(vec![9], vec![], vec![]);
        assert_eq!(viewer.route(no_image.clone()), Some(no_image));
        assert_eq!(viewer.route(image(1)), None);
        assert_eq!(stream.next().await, Some(image(1)));

        // Evicted and drawn again: the client is told both, in that order.
        assert_eq!(viewer.route(evict_frame(vec![9], vec![1], vec![8])), Some(evict_frame(vec![9], vec![], vec![8])));
        assert_eq!(viewer.route(image(1)), None);
        assert_eq!(stream.next().await, Some(evict_images(vec![1])));
        assert_eq!(stream.next().await, Some(image(1)));

        // Evicted before it was sent: neither message is.
        assert_eq!(viewer.route(image(2)), None);
        assert_eq!(viewer.route(image(3)), None);
        assert_eq!(viewer.route(evict_images(vec![2])), None);
        assert_eq!(stream.next().await, Some(image(3)));

        drop(viewer);
        assert_eq!(stream.next().await, None);
        assert_eq!(lanes.open(KEY).err(), Some(NoStream::ImagesInline));
    }

    #[tokio::test]
    async fn a_request_repeated_after_the_stream_broke_is_told_so() {
        let lanes = Arc::new(ImageLanes::default());
        let viewer = lanes.connect(KEY).unwrap();
        assert_eq!(viewer.route(image(1)), None);
        drop(lanes.open(KEY).unwrap());
        // It must not take this for a server that sends the images on the WebSocket: 1 is lost.
        assert_eq!(lanes.open(KEY).err(), Some(NoStream::Taken));
        assert_eq!(viewer.route(image(2)), Some(image(2)));
    }

    #[tokio::test(start_paused = true)]
    async fn a_viewer_that_opens_no_stream_gets_its_images_on_the_websocket() {
        let lanes = Arc::new(ImageLanes::default());
        assert!(lanes.connect("short").is_none());
        let viewer = lanes.connect(KEY).unwrap();
        assert!(lanes.connect(KEY).is_none(), "the key is taken");
        assert_eq!(viewer.route(image(1)), None);
        assert_eq!(viewer.overdue().await, vec![image(1)]);
        assert_eq!(viewer.route(image(2)), Some(image(2)));
        assert_eq!(lanes.open(KEY).err(), Some(NoStream::ImagesInline));
    }
}
