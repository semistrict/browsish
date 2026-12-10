/// Maps macOS virtual hardware keycodes (`NSEvent::keyCode`) to Web `KeyboardEvent.code`
/// and fallback `KeyboardEvent.key` values expected by Chromium/BVS.
pub fn macos_keycode_to_web(keycode: u16, chars: &str) -> (&'static str, String) {
    let code = match keycode {
        0x00 => "KeyA",
        0x01 => "KeyS",
        0x02 => "KeyD",
        0x03 => "KeyF",
        0x04 => "KeyH",
        0x05 => "KeyG",
        0x06 => "KeyZ",
        0x07 => "KeyX",
        0x08 => "KeyC",
        0x09 => "KeyV",
        0x0B => "KeyB",
        0x0C => "KeyQ",
        0x0D => "KeyW",
        0x0E => "KeyE",
        0x0F => "KeyR",
        0x10 => "KeyY",
        0x11 => "KeyT",
        0x12 => "Digit1",
        0x13 => "Digit2",
        0x14 => "Digit3",
        0x15 => "Digit4",
        0x16 => "Digit6",
        0x17 => "Digit5",
        0x18 => "Equal",
        0x19 => "Digit9",
        0x1A => "Digit7",
        0x1B => "Minus",
        0x1C => "Digit8",
        0x1D => "Digit0",
        0x1E => "BracketRight",
        0x1F => "KeyO",
        0x20 => "KeyU",
        0x21 => "BracketLeft",
        0x22 => "KeyI",
        0x23 => "KeyP",
        0x24 => "Enter",
        0x25 => "KeyL",
        0x26 => "KeyJ",
        0x27 => "Quote",
        0x28 => "KeyK",
        0x29 => "Semicolon",
        0x2A => "Backslash",
        0x2B => "Comma",
        0x2C => "Slash",
        0x2D => "KeyN",
        0x2E => "KeyM",
        0x2F => "Period",
        0x30 => "Tab",
        0x31 => "Space",
        0x32 => "Backquote",
        0x33 => "Backspace",
        0x35 => "Escape",
        0x36 => "MetaRight",
        0x37 => "MetaLeft",
        0x38 => "ShiftLeft",
        0x39 => "CapsLock",
        0x3A => "AltLeft",
        0x3B => "ControlLeft",
        0x3C => "ShiftRight",
        0x3D => "AltRight",
        0x3E => "ControlRight",
        0x4C => "NumpadEnter",
        0x60 => "F5",
        0x61 => "F6",
        0x62 => "F7",
        0x63 => "F3",
        0x64 => "F8",
        0x65 => "F9",
        0x67 => "F11",
        0x6D => "F10",
        0x6F => "F12",
        0x72 => "Insert",
        0x73 => "Home",
        0x74 => "PageUp",
        0x75 => "Delete",
        0x76 => "F4",
        0x77 => "End",
        0x78 => "F2",
        0x79 => "PageDown",
        0x7A => "F1",
        0x7B => "ArrowLeft",
        0x7C => "ArrowRight",
        0x7D => "ArrowDown",
        0x7E => "ArrowUp",
        _ => "",
    };

    let special_key = match code {
        "Enter" | "NumpadEnter" => Some("Enter"),
        "Tab" => Some("Tab"),
        "Backspace" => Some("Backspace"),
        "Delete" => Some("Delete"),
        "Escape" => Some("Escape"),
        "ArrowLeft" => Some("ArrowLeft"),
        "ArrowRight" => Some("ArrowRight"),
        "ArrowUp" => Some("ArrowUp"),
        "ArrowDown" => Some("ArrowDown"),
        "Home" => Some("Home"),
        "End" => Some("End"),
        "PageUp" => Some("PageUp"),
        "PageDown" => Some("PageDown"),
        "Space" => Some(" "),
        "F1" | "F2" | "F3" | "F4" | "F5" | "F6" | "F7" | "F8" | "F9" | "F10" | "F11" | "F12" => {
            Some(code)
        }
        "ShiftLeft" | "ShiftRight" => Some("Shift"),
        "ControlLeft" | "ControlRight" => Some("Control"),
        "AltLeft" | "AltRight" => Some("Alt"),
        "MetaLeft" | "MetaRight" => Some("Meta"),
        "CapsLock" => Some("CapsLock"),
        _ => None,
    };

    let key = if let Some(s) = special_key {
        s.to_owned()
    } else if !chars.is_empty() && !chars.chars().all(|c| c.is_control()) {
        chars.to_owned()
    } else {
        code.to_owned()
    };

    (code, key)
}

/// Filter printable text for `KeyEvent.text` (strips control chars and macOS Private Use Area
/// function keys like `0xF700..=0xF8FF`).
pub fn printable_key_text(chars: &str, modifiers: u8) -> String {
    // Do not send text when Cmd (8) or Ctrl (2) is held.
    if (modifiers & (2 | 8)) != 0 {
        return String::new();
    }
    let filtered: String = chars
        .chars()
        .filter(|&c| !c.is_control() && !(0xF700..=0xF8FF).contains(&(c as u32)))
        .collect();
    filtered
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_common_keys() {
        assert_eq!(macos_keycode_to_web(0x00, "a"), ("KeyA", "a".to_owned()));
        assert_eq!(
            macos_keycode_to_web(0x24, "\r"),
            ("Enter", "Enter".to_owned())
        );
        assert_eq!(
            macos_keycode_to_web(0x7B, "\u{F702}"),
            ("ArrowLeft", "ArrowLeft".to_owned())
        );
        assert_eq!(printable_key_text("a", 0), "a");
        assert_eq!(printable_key_text("a", 8), "");
        assert_eq!(printable_key_text("\u{F702}", 0), "");
    }
}
