//! Display lists sent as patches.
//!
//! A page repaints a layer by defining its display list again, and most of the new one is the
//! old one: a typed letter changes one glyph run of a thousand. To a viewer that takes patches,
//! a display list it already holds is therefore sent as the difference from the version last
//! sent to it, and whatever decodes the connection's messages puts the whole `DefineDisplayList`
//! together again ([`PatchBases::restore`]). Only recordings keep the patches as they came.
//!
//! The difference is what zstd makes of the new payload with the old one as its prefix. The web
//! client's decompressor knows no prefixes, but decodes the same blocks behind the old payload
//! in a frame of its own making (`client/src/bvs/patch.ts`); that needs a frame with no checksum
//! and no dictionary id, which is what [`encode_display_list_patch`] writes.
//!
//! Patches count on every frame arriving, in order, so only a single ordered stream (a
//! WebSocket) may carry them.

use std::collections::HashMap;

use zstd::zstd_safe::{CCtx, CParameter, DCtx, get_error_name};

use crate::codec::{
    DecodeError, FLAG_PATCH, MAX_SERVER_DECOMPRESSED_BYTES, MSG_DEFINE_DISPLAY_LIST,
    MSG_EVICT_RESOURCES, decode_server_envelope, decode_server_message, write_envelope,
};
use crate::types::ServerMessage;

/// `display_list_id: u64`, `base_checksum: u32`, `payload_len: u32`, then the zstd frame.
const PATCH_HEADER_LEN: usize = 16;
const ENVELOPE_HEADER_LEN: usize = 10;
const ZSTD_LEVEL: i32 = 3;

fn zstd_error(code: usize) -> DecodeError {
    DecodeError::DecompressFailed(std::io::Error::other(get_error_name(code)))
}

/// FNV-1a: tells a viewer that it holds another version than the patch was made against.
fn checksum(bytes: &[u8]) -> u32 {
    bytes.iter().fold(0x811c_9dc5, |hash, &b| {
        (hash ^ u32::from(b)).wrapping_mul(0x0100_0193)
    })
}

/// The id a `DefineDisplayList` payload starts with.
fn display_list_id(payload: &[u8]) -> Option<u64> {
    Some(u64::from_le_bytes(payload.get(..8)?.try_into().ok()?))
}

/// The frame that turns the `DefineDisplayList` payload `base` into `next`, another version of
/// the same display list. `None` if they are not, or zstd fails.
pub fn encode_display_list_patch(base: &[u8], next: &[u8]) -> Option<Vec<u8>> {
    let id = display_list_id(next)?;
    if display_list_id(base)? != id {
        return None;
    }
    let mut cctx = CCtx::create();
    cctx.set_parameter(CParameter::CompressionLevel(ZSTD_LEVEL))
        .ok()?;
    cctx.set_parameter(CParameter::ChecksumFlag(false)).ok()?;
    cctx.ref_prefix(base).ok()?;
    let mut difference = Vec::with_capacity(zstd::zstd_safe::compress_bound(next.len()));
    cctx.compress2(&mut difference, next).ok()?;

    let mut payload = Vec::with_capacity(PATCH_HEADER_LEN + difference.len());
    payload.extend_from_slice(&id.to_le_bytes());
    payload.extend_from_slice(&checksum(base).to_le_bytes());
    payload.extend_from_slice(&u32::try_from(next.len()).ok()?.to_le_bytes());
    payload.extend_from_slice(&difference);
    Some(write_envelope(
        MSG_DEFINE_DISPLAY_LIST,
        FLAG_PATCH,
        0,
        &payload,
    ))
}

/// What a connection has received that a patch may build on: the payload of the latest version of
/// each display list.
#[derive(Default)]
pub struct PatchBases {
    display_lists: HashMap<u64, Vec<u8>>,
}

impl PatchBases {
    /// Takes the next frame of the connection. If it is a patch, returns the whole frame it stands
    /// for, uncompressed; any other frame is whole as it is. After an error the connection has
    /// lost its place and must be made again.
    pub fn restore(&mut self, frame: &[u8]) -> Result<Option<Vec<u8>>, DecodeError> {
        match frame.get(3) {
            Some(&MSG_DEFINE_DISPLAY_LIST) => {
                let is_patch = frame.get(4).is_some_and(|flags| flags & FLAG_PATCH != 0);
                let payload = if is_patch {
                    self.patched(&frame[ENVELOPE_HEADER_LEN.min(frame.len())..])?
                } else {
                    decode_server_envelope(frame)?.1.into_owned()
                };
                let id = display_list_id(&payload).ok_or(DecodeError::UnexpectedEof)?;
                let whole =
                    is_patch.then(|| write_envelope(MSG_DEFINE_DISPLAY_LIST, 0, 0, &payload));
                self.display_lists.insert(id, payload);
                return Ok(whole);
            }
            Some(&MSG_EVICT_RESOURCES) => {
                if let ServerMessage::EvictResources { display_lists, .. } =
                    decode_server_message(frame)?
                {
                    for id in display_lists {
                        self.display_lists.remove(&id);
                    }
                }
            }
            _ => {}
        }
        Ok(None)
    }

    /// The payload `patch` turns the one held into.
    fn patched(&self, patch: &[u8]) -> Result<Vec<u8>, DecodeError> {
        let (header, difference) = patch
            .split_at_checked(PATCH_HEADER_LEN)
            .ok_or(DecodeError::UnexpectedEof)?;
        let id = display_list_id(header).ok_or(DecodeError::UnexpectedEof)?;
        let word = |at: usize| u32::from_le_bytes(header[at..at + 4].try_into().unwrap());
        let (base_checksum, len) = (word(8), word(12) as usize);
        if len > MAX_SERVER_DECOMPRESSED_BYTES {
            return Err(DecodeError::PayloadTooLarge {
                max: MAX_SERVER_DECOMPRESSED_BYTES,
            });
        }
        let base = self
            .display_lists
            .get(&id)
            .filter(|base| checksum(base) == base_checksum)
            .ok_or(DecodeError::PatchWithoutBase(id))?;

        let mut payload = Vec::with_capacity(len);
        let mut dctx = DCtx::create();
        dctx.ref_prefix(base).map_err(zstd_error)?;
        dctx.decompress(&mut payload, difference)
            .map_err(zstd_error)?;
        if payload.len() != len {
            return Err(DecodeError::LengthMismatch {
                expected: len,
                actual: payload.len(),
            });
        }
        Ok(payload)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codec::encode_server_message;
    use crate::types::{PaintOp, Rect};

    /// A display list of `rows` rows, the `edited` one moved.
    fn display_list(id: u64, rows: usize, edited: Option<usize>) -> Vec<u8> {
        let ops = (0..rows)
            .map(|row| PaintOp::Translate {
                // Irregular enough that the list does not compress to nothing by itself.
                dx: ((row * 7919) % 1009) as f32 / 7.0,
                dy: if edited == Some(row) {
                    -1.0
                } else {
                    row as f32 * 18.4
                },
            })
            .collect();
        encode_server_message(&ServerMessage::DefineDisplayList {
            display_list_id: id,
            bounds: Rect::new(0.0, 0.0, 800.0, 600.0),
            ops,
        })
    }

    fn payload(frame: &[u8]) -> Vec<u8> {
        decode_server_envelope(frame).unwrap().1.into_owned()
    }

    /// Patches made by [`encode_display_list_patch`], for the web client to be tested with too
    /// (`client/tests/patch.test.mjs`). A line is the size of a display list, the row edited,
    /// and the patch, in hex, from the line before, or from the unedited list for the first of a
    /// size. `UPDATE_FIXTURES=1` writes it anew.
    const FIXTURE: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/display_list_patches.txt"
    );

    /// From a list too small to be worth compressing to one of several zstd blocks.
    const SIZES: [usize; 3] = [2, 500, 40_000];

    fn edits(rows: usize) -> [usize; 3] {
        [0, rows / 2, rows - 1]
    }

    #[test]
    fn a_chain_of_patches_restores_every_version() {
        let mut fixture = String::new();
        for rows in SIZES {
            let mut held = display_list(7, rows, None);
            let mut bases = PatchBases::default();
            assert_eq!(bases.restore(&held).unwrap(), None);
            for row in edits(rows) {
                let next = display_list(7, rows, Some(row));
                let patch = encode_display_list_patch(&payload(&held), &payload(&next)).unwrap();
                assert!(
                    patch.len() < 120,
                    "{rows} rows: a patch of {} bytes",
                    patch.len()
                );
                assert!(matches!(
                    decode_server_message(&patch),
                    Err(DecodeError::PatchWithoutBase(7))
                ));
                let whole = bases.restore(&patch).unwrap().unwrap();
                assert_eq!(payload(&whole), payload(&next));
                let hex: String = patch.iter().map(|b| format!("{b:02x}")).collect();
                fixture.push_str(&format!("{rows} {row} {hex}\n"));
                held = next;
            }
        }
        if std::env::var_os("UPDATE_FIXTURES").is_some() {
            std::fs::create_dir_all(std::path::Path::new(FIXTURE).parent().unwrap()).unwrap();
            std::fs::write(FIXTURE, fixture).unwrap();
        }
    }

    #[test]
    fn restores_the_patches_the_web_client_is_tested_with() {
        let fixture = std::fs::read_to_string(FIXTURE).unwrap();
        let mut patches = fixture.lines();
        for rows in SIZES {
            let mut bases = PatchBases::default();
            bases.restore(&display_list(7, rows, None)).unwrap();
            for row in edits(rows) {
                let (label, hex) = patches.next().unwrap().rsplit_once(' ').unwrap();
                assert_eq!(label, format!("{rows} {row}"));
                let patch: Vec<u8> = (0..hex.len())
                    .step_by(2)
                    .map(|at| u8::from_str_radix(&hex[at..at + 2], 16).unwrap())
                    .collect();
                let restored = bases.restore(&patch).unwrap().unwrap();
                assert_eq!(
                    payload(&restored),
                    payload(&display_list(7, rows, Some(row)))
                );
            }
        }
    }

    #[test]
    fn a_patch_needs_the_version_it_was_made_against() {
        let (old, new, other) = (
            display_list(7, 50, None),
            display_list(7, 50, Some(3)),
            display_list(7, 50, Some(9)),
        );
        let patch = encode_display_list_patch(&payload(&old), &payload(&new)).unwrap();

        let mut bases = PatchBases::default();
        assert!(matches!(
            bases.restore(&patch),
            Err(DecodeError::PatchWithoutBase(7))
        ));
        bases.restore(&other).unwrap();
        assert!(matches!(
            bases.restore(&patch),
            Err(DecodeError::PatchWithoutBase(7))
        ));

        bases.restore(&old).unwrap();
        bases
            .restore(&encode_server_message(&ServerMessage::EvictResources {
                fonts: vec![],
                images: vec![],
                display_lists: vec![7],
            }))
            .unwrap();
        assert!(matches!(
            bases.restore(&patch),
            Err(DecodeError::PatchWithoutBase(7))
        ));
        assert!(
            encode_display_list_patch(&payload(&old), &payload(&display_list(8, 50, None)))
                .is_none()
        );
    }
}
