pub mod bridge;
pub mod codec;
pub mod exit_tunnel;
pub mod patch;
pub mod types;

pub use codec::{
    BorrowedPaint, BorrowedPaintOp, DecodeError, MSG_ACCESSIBILITY_TREE, MSG_AUDIO_CHUNK,
    MSG_CLIPBOARD_COPY, MSG_CONFIGURE_EXTERNAL_VIDEO, MSG_CONTEXT_MENU, MSG_CURSOR_REGIONS,
    MSG_DEFINE_ALPHABET, MSG_DEFINE_DISPLAY_LIST, MSG_DEFINE_FONT, MSG_DEFINE_IMAGE, MSG_DOWNLOAD_READY,
    MSG_EVICT_RESOURCES, MSG_FILE_CHOOSER_OPENED, MSG_FIND_RESULT, MSG_HELLO_ACK, MSG_PAGE_META,
    MSG_PRESENT_EXTERNAL_TEXTURE, MSG_SCENE_FRAME, MSG_SELECT_POPUP, MSG_TAB_LIST,
    MSG_UPDATE_EXTERNAL_TEXTURE, decode_client_message, decode_ops_slice, decode_server_envelope,
    decode_server_message, decode_server_messages_batch, encode_client_message,
    encode_multiplayer_state_uncompressed, encode_server_message, is_media_message,
    stamp_media_server_time, visit_display_list_payload,
};
pub use patch::{PatchBases, encode_display_list_patch};
pub use types::*;

/// Compute a stable 64-bit content-addressed resource ID from raw bytes using BLAKE3.
pub fn content_id(bytes: &[u8]) -> u64 {
    let hash = blake3::hash(bytes);
    let b = hash.as_bytes();
    u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]])
}

/// Compute a stable 64-bit canonical font ID from `(ttc_index, axes, sfnt_bytes)`.
pub fn font_content_id(ttc_index: u32, axes: &[FontAxis], data: &[u8]) -> u64 {
    let mut hasher = blake3::Hasher::new();
    hasher.update(&ttc_index.to_le_bytes());
    hasher.update(&(axes.len() as u32).to_le_bytes());
    for a in axes {
        hasher.update(&a.tag.to_le_bytes());
        hasher.update(&a.value.to_bits().to_le_bytes());
    }
    hasher.update(data);
    let hash = hasher.finalize();
    let b = hash.as_bytes();
    u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]])
}
