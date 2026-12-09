use std::collections::HashMap;

/// Parsed font metadata extracted from a BVS `DefineFont` SFNT payload.
#[derive(Debug, Clone)]
pub struct FontCmap {
    pub family_hint: String,
    pub is_bold: bool,
    pub is_italic: bool,
    glyph_to_char: HashMap<u16, char>,
}

impl FontCmap {
    /// Parses a TrueType / OpenType font (or `.ttc` face at `ttc_index`) and builds a reverse
    /// `glyph_id -> char` lookup table from its `cmap` subtables.
    pub fn from_sfnt(data: &[u8], ttc_index: u32, family_hint: String) -> Self {
        let mut glyph_to_char: HashMap<u16, char> = HashMap::new();
        let mut is_bold = false;
        let mut is_italic = false;

        let face = ttf_parser::Face::parse(data, ttc_index)
            .or_else(|_| ttf_parser::Face::parse(data, 0));

        if let Ok(face) = face {
            is_bold = face.is_bold() || face.weight().to_number() >= 600;
            is_italic = face.is_italic() || face.is_oblique();

            if let Some(cmap) = face.tables().cmap {
                for subtable in cmap.subtables {
                    if !subtable.is_unicode() {
                        continue;
                    }
                    subtable.codepoints(|cp| {
                        let Some(ch) = char::from_u32(cp) else {
                            return;
                        };
                        if ch.is_control() {
                            return;
                        }
                        if let Some(gid) = subtable.glyph_index(cp) {
                            let gid_u16 = gid.0;
                            match glyph_to_char.get(&gid_u16).copied() {
                                None => {
                                    glyph_to_char.insert(gid_u16, ch);
                                }
                                Some(existing) => {
                                    if char_priority(ch) > char_priority(existing) {
                                        glyph_to_char.insert(gid_u16, ch);
                                    }
                                }
                            }
                        }
                    });
                }
            }
        }

        // Fall back to family hint naming for synthetic / stripped fonts.
        let lower = family_hint.to_ascii_lowercase();
        if !is_bold && (lower.contains("bold") || lower.contains("semibold") || lower.contains("heavy"))
        {
            is_bold = true;
        }
        if !is_italic && (lower.contains("italic") || lower.contains("oblique")) {
            is_italic = true;
        }

        Self {
            family_hint,
            is_bold,
            is_italic,
            glyph_to_char,
        }
    }

    pub fn fallback(family_hint: String) -> Self {
        Self::from_sfnt(&[], 0, family_hint)
    }

    #[inline]
    pub fn glyph_char(&self, glyph_id: u16) -> Option<char> {
        self.glyph_to_char.get(&glyph_id).copied()
    }
}

/// Prefers plain printable ASCII over Latin-1/BMP over non-breaking space or PUA characters when
/// multiple Unicode codepoints map to the same glyph ID (e.g. U+0020 SPACE vs U+00A0 NBSP).
fn char_priority(ch: char) -> u8 {
    let cp = ch as u32;
    if (0x20..=0x7E).contains(&cp) {
        4
    } else if (0x00A1..=0x024F).contains(&cp) {
        3
    } else if cp == 0x00A0 {
        2
    } else if (0xE000..=0xF8FF).contains(&cp) || cp >= 0xF0000 {
        0
    } else {
        2
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefers_ascii_space_over_nbsp() {
        assert!(char_priority(' ') > char_priority('\u{00A0}'));
        assert!(char_priority('A') > char_priority('\u{E001}'));
    }

    #[test]
    fn detects_bold_and_italic_from_family_hint_when_empty() {
        let cmap = FontCmap::fallback("Inter Bold Italic".to_owned());
        assert!(cmap.is_bold);
        assert!(cmap.is_italic);
        assert_eq!(cmap.glyph_char(1), None);
    }
}
