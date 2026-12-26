//! Translation of client DOM `KeyboardEvent` fields into CDP `Input.dispatchKeyEvent` fields.
//!
//! Chromium derives the editing behaviour of a key press from `windowsVirtualKeyCode`, not from
//! `code`/`key`/`text`: a `.` sent with VK 0x2E is treated as Delete and the character is lost.
//! Every printable key therefore needs its real Windows virtual-key code.

/// What a key press types: the client's `text`, and for Enter, which no client gives a text, a
/// carriage return. Without one Chromium only sees the key go down, and adds no line to a text area.
pub(crate) fn typed_text<'a>(key: &str, text: &'a str) -> &'a str {
    if text.is_empty() && key == "Enter" { "\r" } else { text }
}

/// Windows virtual-key code for a DOM key event, or 0 when the key has none (e.g. non-ASCII
/// text from a soft keyboard, which Chromium inserts from `text` alone).
///
/// `code` (the physical key) wins; `key` is the fallback for events without one, such as
/// mobile soft-keyboard taps, and is interpreted against the US layout.
pub(crate) fn virtual_key_code(code: &str, key: &str) -> u32 {
    code_virtual_key(code)
        .or_else(|| key_virtual_key(key))
        .unwrap_or(0)
}

/// Virtual-key code for a DOM `KeyboardEvent.code`, matching Chromium's US-layout
/// `DomCode` → `KeyboardCode` table.
fn code_virtual_key(code: &str) -> Option<u32> {
    let vk = match code {
        "Backspace" => 0x08,
        "Tab" => 0x09,
        "Enter" | "NumpadEnter" => 0x0D,
        "ShiftLeft" | "ShiftRight" => 0x10,
        "ControlLeft" | "ControlRight" => 0x11,
        "AltLeft" | "AltRight" => 0x12,
        "Pause" => 0x13,
        "CapsLock" => 0x14,
        "Escape" => 0x1B,
        "Space" => 0x20,
        "PageUp" => 0x21,
        "PageDown" => 0x22,
        "End" => 0x23,
        "Home" => 0x24,
        "ArrowLeft" => 0x25,
        "ArrowUp" => 0x26,
        "ArrowRight" => 0x27,
        "ArrowDown" => 0x28,
        "PrintScreen" => 0x2C,
        "Insert" => 0x2D,
        "Delete" => 0x2E,
        "MetaLeft" => 0x5B,
        "MetaRight" => 0x5C,
        "ContextMenu" => 0x5D,
        "NumpadMultiply" => 0x6A,
        "NumpadAdd" => 0x6B,
        "NumpadSubtract" => 0x6D,
        "NumpadDecimal" => 0x6E,
        "NumpadDivide" => 0x6F,
        "NumLock" => 0x90,
        "ScrollLock" => 0x91,
        "Semicolon" => 0xBA,
        "Equal" => 0xBB,
        "Comma" => 0xBC,
        "Minus" => 0xBD,
        "Period" => 0xBE,
        "Slash" => 0xBF,
        "Backquote" => 0xC0,
        "BracketLeft" => 0xDB,
        "Backslash" => 0xDC,
        "BracketRight" => 0xDD,
        "Quote" => 0xDE,
        "IntlBackslash" => 0xE2,
        _ => return indexed_code_virtual_key(code),
    };
    Some(vk)
}

/// Virtual-key codes for the `KeyA`–`KeyZ`, `Digit0`–`Digit9`, `Numpad0`–`Numpad9` and
/// `F1`–`F24` families.
fn indexed_code_virtual_key(code: &str) -> Option<u32> {
    let single_byte = |rest: &str| match rest.as_bytes() {
        [b] => Some(*b),
        _ => None,
    };
    if let Some(b) = code.strip_prefix("Key").and_then(single_byte)
        && b.is_ascii_uppercase()
    {
        return Some(u32::from(b));
    }
    if let Some(b) = code.strip_prefix("Digit").and_then(single_byte)
        && b.is_ascii_digit()
    {
        return Some(u32::from(b));
    }
    if let Some(b) = code.strip_prefix("Numpad").and_then(single_byte)
        && b.is_ascii_digit()
    {
        return Some(0x60 + u32::from(b - b'0'));
    }
    if let Some(n) = code.strip_prefix('F').and_then(|n| n.parse::<u32>().ok())
        && (1..=24).contains(&n)
    {
        return Some(0x70 + n - 1);
    }
    None
}

/// Virtual-key code for a DOM `KeyboardEvent.key` when no `code` is available.
fn key_virtual_key(key: &str) -> Option<u32> {
    let mut chars = key.chars();
    let (Some(c), None) = (chars.next(), chars.next()) else {
        // Named keys ("Backspace", "ArrowLeft", "F5", …) share their name with their `code`.
        return code_virtual_key(key);
    };
    if c.is_ascii_alphanumeric() {
        return Some(u32::from(c.to_ascii_uppercase()));
    }
    code_virtual_key(us_layout_code(c)?)
}

/// Physical key producing a printable ASCII symbol on the US layout, shifted or not.
fn us_layout_code(c: char) -> Option<&'static str> {
    let code = match c {
        ' ' => "Space",
        ';' | ':' => "Semicolon",
        '=' | '+' => "Equal",
        ',' | '<' => "Comma",
        '-' | '_' => "Minus",
        '.' | '>' => "Period",
        '/' | '?' => "Slash",
        '`' | '~' => "Backquote",
        '[' | '{' => "BracketLeft",
        '\\' | '|' => "Backslash",
        ']' | '}' => "BracketRight",
        '\'' | '"' => "Quote",
        ')' => "Digit0",
        '!' => "Digit1",
        '@' => "Digit2",
        '#' => "Digit3",
        '$' => "Digit4",
        '%' => "Digit5",
        '^' => "Digit6",
        '&' => "Digit7",
        '*' => "Digit8",
        '(' => "Digit9",
        _ => return None,
    };
    Some(code)
}

/// CDP `modifiers` bitmask from BVS key modifiers.
///
/// BVS: bit 0 = Shift, 1 = Ctrl, 2 = Alt, 3 = Meta. CDP: 1 = Alt, 2 = Ctrl, 4 = Meta, 8 = Shift.
pub(crate) fn cdp_modifiers(m: u8) -> u32 {
    const MAP: [(u8, u32); 4] = [(1, 8), (2, 2), (4, 1), (8, 4)];
    MAP.iter()
        .filter(|(bvs, _)| m & bvs != 0)
        .fold(0, |out, (_, cdp)| out | cdp)
}

#[cfg(test)]
mod tests {
    use super::*;

    const VK_DELETE: u32 = 0x2E;

    #[test]
    fn punctuation_codes_map_to_oem_keys_not_navigation_keys() {
        // Regression: these used to fall back to the ASCII byte of `key`, which collides with
        // Delete (`.`), ArrowRight (`'`), Insert (`-`), PrintScreen (`,`), End (`#`), Home (`$`).
        let cases = [
            ("Period", ".", 0xBE),
            ("Period", ">", 0xBE),
            ("Comma", ",", 0xBC),
            ("Minus", "-", 0xBD),
            ("Minus", "_", 0xBD),
            ("Equal", "=", 0xBB),
            ("Semicolon", ";", 0xBA),
            ("Slash", "/", 0xBF),
            ("Backquote", "`", 0xC0),
            ("BracketLeft", "[", 0xDB),
            ("Backslash", "\\", 0xDC),
            ("BracketRight", "]", 0xDD),
            ("Quote", "'", 0xDE),
            ("Quote", "\"", 0xDE),
            ("Digit3", "#", 0x33),
            ("Digit4", "$", 0x34),
            ("Digit9", "(", 0x39),
        ];
        for (code, key, vk) in cases {
            assert_eq!(virtual_key_code(code, key), vk, "code={code} key={key}");
        }
    }

    #[test]
    fn keyless_code_events_use_us_layout_fallback() {
        // Mobile soft-keyboard taps arrive with an empty `code`.
        let cases = [
            (".", 0xBE),
            ("'", 0xDE),
            ("-", 0xBD),
            (",", 0xBC),
            ("@", 0x32),
            ("#", 0x33),
            ("a", 0x41),
            ("Z", 0x5A),
            ("7", 0x37),
            (" ", 0x20),
            ("Backspace", 0x08),
            ("ArrowLeft", 0x25),
            ("Enter", 0x0D),
        ];
        for (key, vk) in cases {
            assert_eq!(virtual_key_code("", key), vk, "key={key}");
        }
    }

    #[test]
    fn text_without_a_key_has_no_virtual_key() {
        assert_eq!(virtual_key_code("", "é"), 0);
        assert_eq!(virtual_key_code("", "€"), 0);
        assert_eq!(virtual_key_code("", ""), 0);
        assert_eq!(virtual_key_code("", "Dead"), 0);
    }

    #[test]
    fn layout_independent_code_wins_over_key() {
        // AZERTY: the `KeyQ` position types "a"; the virtual key follows the physical key.
        assert_eq!(virtual_key_code("KeyQ", "a"), 0x51);
        assert_eq!(virtual_key_code("Delete", "Delete"), VK_DELETE);
    }

    #[test]
    fn enter_types_a_new_line() {
        assert_eq!(typed_text("Enter", ""), "\r");
        assert_eq!(typed_text("a", "a"), "a");
        assert_eq!(typed_text("Tab", ""), "");
    }

    #[test]
    fn indexed_families() {
        assert_eq!(virtual_key_code("KeyA", "a"), 0x41);
        assert_eq!(virtual_key_code("Digit0", "0"), 0x30);
        assert_eq!(virtual_key_code("Numpad0", "0"), 0x60);
        assert_eq!(virtual_key_code("Numpad9", "9"), 0x69);
        assert_eq!(virtual_key_code("NumpadDecimal", "."), 0x6E);
        assert_eq!(virtual_key_code("F1", "F1"), 0x70);
        assert_eq!(virtual_key_code("F8", "F8"), 0x77);
        assert_eq!(virtual_key_code("F24", "F24"), 0x87);
        assert_eq!(virtual_key_code("F25", ""), 0);
        assert_eq!(virtual_key_code("KeyAB", ""), 0);
    }

    #[test]
    fn modifiers_translate_bit_by_bit() {
        assert_eq!(cdp_modifiers(0), 0);
        assert_eq!(cdp_modifiers(1), 8);
        assert_eq!(cdp_modifiers(2), 2);
        assert_eq!(cdp_modifiers(4), 1);
        assert_eq!(cdp_modifiers(8), 4);
        assert_eq!(cdp_modifiers(0b1111), 0b1111);
    }
}
