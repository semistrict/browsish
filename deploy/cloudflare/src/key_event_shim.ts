// TEMPORARY edge workaround for containers built before e702f6d.
//
// Those browsish servers derive Chromium's windowsVirtualKeyCode from the first byte of
// `key` for any `code` they do not know, so punctuation lands on navigation/editing keys
// (`.` = 0x2E = VK_DELETE and the character is swallowed). Blanking `key` on exactly those
// events makes the old server send virtual key 0 with the event's `text`, which Chromium
// inserts as typed. Remove this once every container image includes keys.rs.

const BVS_HEADER_LEN = 10;
const BVS_MSG_KEY_EVENT = 0x85;

/** `code`s the pre-e702f6d server maps itself; everything else hits the bad fallback. */
const SERVER_MAPPED_CODES = new Set([
  "Backspace", "Tab", "Enter", "NumpadEnter", "ShiftLeft", "ShiftRight", "ControlLeft",
  "ControlRight", "AltLeft", "AltRight", "Escape", "Space", "PageUp", "PageDown", "End",
  "Home", "ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown", "Delete",
]);

function serverMapsCode(code: string): boolean {
  return SERVER_MAPPED_CODES.has(code) || /^Key[A-Z]$/.test(code) || /^Digit[0-9]$/.test(code);
}

/** Whether the old fallback (uppercased first byte of `key`) yields the right virtual key. */
function fallbackIsCorrect(key: string): boolean {
  return /^[A-Za-z0-9]$/.test(key);
}

const decoder = new TextDecoder();

/**
 * Returns `frame` unchanged unless it is a BVS KeyEvent the old server would mistranslate,
 * in which case it returns a copy with an empty `key`.
 */
export function shimKeyEvent(frame: Uint8Array): Uint8Array {
  if (frame.byteLength < BVS_HEADER_LEN || frame[3] !== BVS_MSG_KEY_EVENT || frame[4] !== 0) {
    return frame;
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  // Payload: u64 seq, u8 kind, u8 modifiers, str code, str key, str text (str = u16le len + utf8).
  const codeAt = BVS_HEADER_LEN + 10;
  if (frame.byteLength < codeAt + 2) return frame;
  const codeLen = view.getUint16(codeAt, true);
  const keyAt = codeAt + 2 + codeLen;
  if (frame.byteLength < keyAt + 2) return frame;
  const keyLen = view.getUint16(keyAt, true);
  const keyEnd = keyAt + 2 + keyLen;
  if (keyLen === 0 || frame.byteLength < keyEnd) return frame;

  const code = decoder.decode(frame.subarray(codeAt + 2, keyAt));
  const key = decoder.decode(frame.subarray(keyAt + 2, keyEnd));
  if (serverMapsCode(code) || fallbackIsCorrect(key)) return frame;

  const out = new Uint8Array(frame.byteLength - keyLen);
  out.set(frame.subarray(0, keyAt));
  out.set(frame.subarray(keyEnd), keyAt + 2); // key length bytes become 0
  const outView = new DataView(out.buffer);
  outView.setUint16(keyAt, 0, true);
  outView.setUint32(6, view.getUint32(6, true) - keyLen, true);
  return out;
}
