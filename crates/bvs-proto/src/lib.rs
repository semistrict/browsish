pub mod codec;
pub mod types;

pub use codec::{DecodeError, decode_client_message, decode_server_message, encode_client_message, encode_server_message};
pub use types::*;

/// Compute a stable 64-bit content-addressed resource ID from raw bytes using BLAKE3.
pub fn content_id(bytes: &[u8]) -> u64 {
    let hash = blake3::hash(bytes);
    let b = hash.as_bytes();
    u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]])
}
