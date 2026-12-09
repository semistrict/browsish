use bvs_proto::{ClientMessage, KeyKind, NavActionKind, PointerKind};

/// High-level terminal input events parsed from raw SSH PTY bytes.
#[derive(Debug, Clone, PartialEq)]
pub enum TermEvent {
    Char(char),
    Ctrl(char),
    Alt(char),
    Enter,
    Backspace,
    Tab,
    BackTab,
    Escape,
    Up,
    Down,
    Left,
    Right,
    AltLeft,
    AltRight,
    Home,
    End,
    PageUp,
    PageDown,
    Delete,
    Mouse(MouseEvent),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MouseKind {
    Down(u8),
    Up(u8),
    Drag(u8),
    Move,
    WheelUp,
    WheelDown,
    WheelLeft,
    WheelRight,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MouseEvent {
    pub kind: MouseKind,
    /// 0-based terminal column.
    pub col: u16,
    /// 0-based terminal row.
    pub row: u16,
    /// Modifier bitmask matching BVS (`1=Shift, 2=Ctrl, 4=Alt`).
    pub modifiers: u8,
}

/// Incremental VT/ANSI + SGR 1006 mouse input parser.
#[derive(Debug, Default)]
pub struct InputParser {
    buf: Vec<u8>,
}

impl InputParser {
    pub fn new() -> Self {
        Self { buf: Vec::new() }
    }

    pub fn push(&mut self, bytes: &[u8]) -> Vec<TermEvent> {
        self.buf.extend_from_slice(bytes);
        let mut out = Vec::new();
        while !self.buf.is_empty() {
            match self.try_parse_one() {
                ParseStep::Event(ev, consumed) => {
                    self.buf.drain(..consumed);
                    out.push(ev);
                }
                ParseStep::Drop(consumed) => {
                    self.buf.drain(..consumed);
                }
                ParseStep::NeedMore => break,
            }
        }
        out
    }

    fn try_parse_one(&self) -> ParseStep {
        let b0 = self.buf[0];
        if b0 == 0x1b {
            return self.parse_escape();
        }
        match b0 {
            b'\r' | b'\n' => ParseStep::Event(TermEvent::Enter, 1),
            0x09 => ParseStep::Event(TermEvent::Tab, 1),
            0x7f | 0x08 => ParseStep::Event(TermEvent::Backspace, 1),
            1..=26 => {
                let ch = (b'a' + (b0 - 1)) as char;
                ParseStep::Event(TermEvent::Ctrl(ch), 1)
            }
            0x00..=0x1f => ParseStep::Drop(1),
            _ => {
                // UTF-8 decode.
                let expected = utf8_char_len(b0);
                if expected == 0 {
                    return ParseStep::Drop(1);
                }
                if self.buf.len() < expected {
                    return ParseStep::NeedMore;
                }
                match std::str::from_utf8(&self.buf[..expected]) {
                    Ok(s) => match s.chars().next() {
                        Some(ch) => ParseStep::Event(TermEvent::Char(ch), expected),
                        None => ParseStep::Drop(expected),
                    },
                    Err(_) => ParseStep::Drop(1),
                }
            }
        }
    }

    fn parse_escape(&self) -> ParseStep {
        if self.buf.len() == 1 {
            // Treat bare ESC as Escape right away (SSH sends full escape sequences in one packet).
            return ParseStep::Event(TermEvent::Escape, 1);
        }
        match self.buf[1] {
            b'[' => self.parse_csi(),
            b'O' => {
                if self.buf.len() < 3 {
                    return ParseStep::NeedMore;
                }
                let ev = match self.buf[2] {
                    b'A' => Some(TermEvent::Up),
                    b'B' => Some(TermEvent::Down),
                    b'C' => Some(TermEvent::Right),
                    b'D' => Some(TermEvent::Left),
                    b'H' => Some(TermEvent::Home),
                    b'F' => Some(TermEvent::End),
                    _ => None,
                };
                match ev {
                    Some(e) => ParseStep::Event(e, 3),
                    None => ParseStep::Drop(3),
                }
            }
            0x1b => ParseStep::Event(TermEvent::Escape, 2),
            c if c.is_ascii_graphic() => {
                ParseStep::Event(TermEvent::Alt((c as char).to_ascii_lowercase()), 2)
            }
            _ => ParseStep::Drop(2),
        }
    }

    fn parse_csi(&self) -> ParseStep {
        // Need at least ESC [ <final>.
        if self.buf.len() < 3 {
            return ParseStep::NeedMore;
        }
        // Legacy X10/normal mouse: ESC [ M Cb Cx Cy (each offset by 32)
        if self.buf[2] == b'M' {
            if self.buf.len() < 6 {
                return ParseStep::NeedMore;
            }
            let cb = self.buf[3].saturating_sub(32) as u16;
            let col = self.buf[4].saturating_sub(33) as u16;
            let row = self.buf[5].saturating_sub(33) as u16;
            let modifiers = (if cb & 4 != 0 { 1 } else { 0 })
                | (if cb & 16 != 0 { 2 } else { 0 })
                | (if cb & 8 != 0 { 4 } else { 0 });
            let is_motion = cb & 32 != 0;
            let is_wheel = cb & 64 != 0;
            let btn = (cb & 3) as u8;
            let kind = if is_wheel {
                match btn {
                    0 => MouseKind::WheelUp,
                    1 => MouseKind::WheelDown,
                    2 => MouseKind::WheelLeft,
                    _ => MouseKind::WheelRight,
                }
            } else if is_motion {
                if btn == 3 {
                    MouseKind::Move
                } else {
                    MouseKind::Drag(btn)
                }
            } else if btn == 3 {
                MouseKind::Up(0)
            } else {
                MouseKind::Down(btn)
            };
            return ParseStep::Event(
                TermEvent::Mouse(MouseEvent {
                    kind,
                    col,
                    row,
                    modifiers,
                }),
                6,
            );
        }

        // SGR 1006 mouse: ESC [ < Cb ; Cx ; Cy M|m
        if self.buf[2] == b'<' {
            let mut end = None;
            for i in 3..self.buf.len() {
                if self.buf[i] == b'M' || self.buf[i] == b'm' {
                    end = Some(i);
                    break;
                }
                if i > 32 {
                    return ParseStep::Drop(i);
                }
            }
            let Some(end_idx) = end else {
                return ParseStep::NeedMore;
            };
            let final_byte = self.buf[end_idx];
            let body = std::str::from_utf8(&self.buf[3..end_idx]).unwrap_or("");
            let mut parts = body.split(';');
            let cb = parts.next().and_then(|s| s.parse::<u16>().ok());
            let cx = parts.next().and_then(|s| s.parse::<u16>().ok());
            let cy = parts.next().and_then(|s| s.parse::<u16>().ok());
            if let (Some(cb), Some(cx), Some(cy)) = (cb, cx, cy) {
                let col = cx.saturating_sub(1);
                let row = cy.saturating_sub(1);
                let modifiers = (if cb & 4 != 0 { 1 } else { 0 })
                    | (if cb & 16 != 0 { 2 } else { 0 })
                    | (if cb & 8 != 0 { 4 } else { 0 });
                let is_motion = cb & 32 != 0;
                let is_wheel = cb & 64 != 0;
                let btn = (cb & 3) as u8;
                let kind = if is_wheel {
                    match btn {
                        0 => MouseKind::WheelUp,
                        1 => MouseKind::WheelDown,
                        2 => MouseKind::WheelLeft,
                        _ => MouseKind::WheelRight,
                    }
                } else if is_motion {
                    if btn == 3 {
                        MouseKind::Move
                    } else {
                        MouseKind::Drag(btn)
                    }
                } else if final_byte == b'm' {
                    MouseKind::Up(btn)
                } else if btn == 3 {
                    MouseKind::Up(0)
                } else {
                    MouseKind::Down(btn)
                };
                return ParseStep::Event(
                    TermEvent::Mouse(MouseEvent {
                        kind,
                        col,
                        row,
                        modifiers,
                    }),
                    end_idx + 1,
                );
            }
            return ParseStep::Drop(end_idx + 1);
        }

        // Standard CSI: collect until final byte in 0x40..=0x7E.
        let mut end = None;
        for i in 2..self.buf.len() {
            if (0x40..=0x7E).contains(&self.buf[i]) {
                end = Some(i);
                break;
            }
            if i > 32 {
                return ParseStep::Drop(i);
            }
        }
        let Some(end_idx) = end else {
            return ParseStep::NeedMore;
        };
        let params = std::str::from_utf8(&self.buf[2..end_idx]).unwrap_or("");
        let final_ch = self.buf[end_idx] as char;

        let ev = match (params, final_ch) {
            ("", 'A') => Some(TermEvent::Up),
            ("", 'B') => Some(TermEvent::Down),
            ("", 'C') => Some(TermEvent::Right),
            ("", 'D') => Some(TermEvent::Left),
            ("", 'H') | ("1", '~') => Some(TermEvent::Home),
            ("", 'F') | ("4", '~') => Some(TermEvent::End),
            ("", 'Z') => Some(TermEvent::BackTab),
            ("3", '~') => Some(TermEvent::Delete),
            ("5", '~') => Some(TermEvent::PageUp),
            ("6", '~') => Some(TermEvent::PageDown),
            ("1;3", 'D') | ("1;9", 'D') => Some(TermEvent::AltLeft),
            ("1;3", 'C') | ("1;9", 'C') => Some(TermEvent::AltRight),
            _ => None,
        };
        match ev {
            Some(e) => ParseStep::Event(e, end_idx + 1),
            None => ParseStep::Drop(end_idx + 1),
        }
    }
}

enum ParseStep {
    Event(TermEvent, usize),
    Drop(usize),
    NeedMore,
}

fn utf8_char_len(b0: u8) -> usize {
    if b0 < 0x80 {
        1
    } else if (b0 & 0xE0) == 0xC0 {
        2
    } else if (b0 & 0xF0) == 0xE0 {
        3
    } else if (b0 & 0xF8) == 0xF0 {
        4
    } else {
        0
    }
}

/// Converts a terminal key event into BVS `KeyEvent` Down+Up messages for Chromium.
pub fn key_event_to_bvs(seq: &mut u64, ev: &TermEvent) -> Vec<ClientMessage> {
    let (code, key, text, modifiers): (String, String, String, u8) = match ev {
        TermEvent::Char(ch) => {
            let s = ch.to_string();
            let code = char_to_dom_code(*ch);
            (code, s.clone(), s, 0)
        }
        TermEvent::Enter => ("Enter".into(), "Enter".into(), "\r".into(), 0),
        TermEvent::Backspace => ("Backspace".into(), "Backspace".into(), String::new(), 0),
        TermEvent::Tab => ("Tab".into(), "Tab".into(), String::new(), 0),
        TermEvent::BackTab => ("Tab".into(), "Tab".into(), String::new(), 1),
        TermEvent::Escape => ("Escape".into(), "Escape".into(), String::new(), 0),
        TermEvent::Up => ("ArrowUp".into(), "ArrowUp".into(), String::new(), 0),
        TermEvent::Down => ("ArrowDown".into(), "ArrowDown".into(), String::new(), 0),
        TermEvent::Left => ("ArrowLeft".into(), "ArrowLeft".into(), String::new(), 0),
        TermEvent::Right => ("ArrowRight".into(), "ArrowRight".into(), String::new(), 0),
        TermEvent::Home => ("Home".into(), "Home".into(), String::new(), 0),
        TermEvent::End => ("End".into(), "End".into(), String::new(), 0),
        TermEvent::PageUp => ("PageUp".into(), "PageUp".into(), String::new(), 0),
        TermEvent::PageDown => ("PageDown".into(), "PageDown".into(), String::new(), 0),
        TermEvent::Delete => ("Delete".into(), "Delete".into(), String::new(), 0),
        TermEvent::Ctrl(ch) => {
            let code = char_to_dom_code(*ch);
            (code, ch.to_string(), String::new(), 2)
        }
        TermEvent::AltLeft => {
            return vec![ClientMessage::NavAction {
                action: NavActionKind::Back,
            }];
        }
        TermEvent::AltRight => {
            return vec![ClientMessage::NavAction {
                action: NavActionKind::Forward,
            }];
        }
        TermEvent::Alt(_) | TermEvent::Mouse(_) => return Vec::new(),
    };

    *seq += 1;
    let down_seq = *seq;
    *seq += 1;
    let up_seq = *seq;

    vec![
        ClientMessage::KeyEvent {
            seq: down_seq,
            kind: KeyKind::Down,
            modifiers,
            code: code.clone(),
            key: key.clone(),
            text,
        },
        ClientMessage::KeyEvent {
            seq: up_seq,
            kind: KeyKind::Up,
            modifiers,
            code,
            key,
            text: String::new(),
        },
    ]
}

pub fn pointer_to_bvs(
    seq: &mut u64,
    kind: PointerKind,
    button: u8,
    x: f32,
    y: f32,
    modifiers: u8,
) -> ClientMessage {
    *seq += 1;
    ClientMessage::PointerEvent {
        seq: *seq,
        kind,
        button,
        x,
        y,
        modifiers,
    }
}

fn char_to_dom_code(ch: char) -> String {
    match ch {
        'a'..='z' => format!("Key{}", ch.to_ascii_uppercase()),
        'A'..='Z' => format!("Key{ch}"),
        '0'..='9' => format!("Digit{ch}"),
        ' ' => "Space".into(),
        '-' | '_' => "Minus".into(),
        '=' | '+' => "Equal".into(),
        '[' | '{' => "BracketLeft".into(),
        ']' | '}' => "BracketRight".into(),
        '\\' | '|' => "Backslash".into(),
        ';' | ':' => "Semicolon".into(),
        '\'' | '"' => "Quote".into(),
        ',' | '<' => "Comma".into(),
        '.' | '>' => "Period".into(),
        '/' | '?' => "Slash".into(),
        '`' | '~' => "Backquote".into(),
        _ => String::new(),
    }
}

/// Normalizes a user-typed URL bar string into an absolute URL (or Google search).
pub fn normalize_user_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.starts_with("about:")
        || trimmed.starts_with("chrome://")
    {
        return trimmed.to_owned();
    }
    if !trimmed.contains(' ')
        && (trimmed.contains('.') || trimmed.starts_with("localhost"))
    {
        return format!("https://{trimmed}");
    }
    let encoded: String = url::form_urlencoded::byte_serialize(trimmed.as_bytes()).collect();
    format!("https://www.google.com/search?q={encoded}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_sgr_mouse_click_and_wheel() {
        let mut parser = InputParser::new();
        let events = parser.push(b"\x1b[<0;15;8M\x1b[<0;15;8m\x1b[<64;10;5M");
        assert_eq!(
            events,
            vec![
                TermEvent::Mouse(MouseEvent {
                    kind: MouseKind::Down(0),
                    col: 14,
                    row: 7,
                    modifiers: 0,
                }),
                TermEvent::Mouse(MouseEvent {
                    kind: MouseKind::Up(0),
                    col: 14,
                    row: 7,
                    modifiers: 0,
                }),
                TermEvent::Mouse(MouseEvent {
                    kind: MouseKind::WheelUp,
                    col: 9,
                    row: 4,
                    modifiers: 0,
                }),
            ]
        );
    }

    #[test]
    fn parses_shortcuts_and_utf8() {
        let mut parser = InputParser::new();
        let events = parser.push("\x0c\x1bm\x1b[Aé".as_bytes());
        assert_eq!(
            events,
            vec![
                TermEvent::Ctrl('l'),
                TermEvent::Alt('m'),
                TermEvent::Up,
                TermEvent::Char('é'),
            ]
        );
    }

    #[test]
    fn normalizes_urls_and_queries() {
        assert_eq!(normalize_user_url("news.ycombinator.com"), "https://news.ycombinator.com");
        assert_eq!(normalize_user_url("https://example.com"), "https://example.com");
        assert_eq!(
            normalize_user_url("rust ssh browser"),
            "https://www.google.com/search?q=rust+ssh+browser"
        );
    }
}
