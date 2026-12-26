//! One version of a display list, and the cheapest way to bring a viewer to it.

use std::sync::{Mutex, OnceLock};

use bvs_proto::{content_id, decode_server_envelope, encode_display_list_patch};

/// Frames this small are sent whole: a patch has a header of its own.
const SMALLEST_PATCHED_BYTES: usize = 128;

/// A version of a display list: its `DefineDisplayList` frame, kept while the page draws it or
/// a viewer holds it.
pub struct DisplayListVersion {
    hash: u64,
    frame: Vec<u8>,
    payload: OnceLock<Option<Vec<u8>>>,
    /// The patch last made to this version, by the hash of the version it starts from: viewers
    /// that keep up all start from the same one.
    patch: Mutex<Option<(u64, Option<Vec<u8>>)>>,
}

impl DisplayListVersion {
    pub fn new(frame: Vec<u8>) -> Self {
        Self {
            hash: content_id(&frame),
            frame,
            payload: OnceLock::new(),
            patch: Mutex::new(None),
        }
    }

    pub fn is(&self, other: &Self) -> bool {
        self.hash == other.hash
    }

    /// The whole `DefineDisplayList` frame.
    pub fn frame(&self) -> &[u8] {
        &self.frame
    }

    /// What to send a viewer that holds `held` and takes patches: a patch, or the whole frame if
    /// that is no larger.
    pub fn frame_after(&self, held: &Self) -> Vec<u8> {
        if self.frame.len() < SMALLEST_PATCHED_BYTES {
            return self.frame.clone();
        }
        let mut latest = self.patch.lock().unwrap();
        if latest.as_ref().is_none_or(|(from, _)| *from != held.hash) {
            let patch = held
                .payload()
                .zip(self.payload())
                .and_then(|(from, to)| encode_display_list_patch(from, to))
                .filter(|patch| patch.len() < self.frame.len());
            *latest = Some((held.hash, patch));
        }
        let patch = latest.as_ref().and_then(|(_, patch)| patch.as_ref());
        patch.unwrap_or(&self.frame).clone()
    }

    fn payload(&self) -> Option<&[u8]> {
        self.payload
            .get_or_init(|| Some(decode_server_envelope(&self.frame).ok()?.1.into_owned()))
            .as_deref()
    }
}
