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
    /// `glyph_id -> char` lookup table from:
    /// 1. Its Unicode `cmap` subtables (present on full / unsubsetted fonts), AND
    /// 2. Its `post` glyph names via Adobe Glyph List + `uniXXXX` / `uXXXXX` decoding
    ///    (preserved by `bvs-producer-chromium`'s `subsetter` crate even after `cmap` is stripped!).
    pub fn from_sfnt(data: &[u8], ttc_index: u32, family_hint: String) -> Self {
        let mut glyph_to_char: HashMap<u16, char> = HashMap::new();
        let mut is_bold = false;
        let mut is_italic = false;

        let face = ttf_parser::Face::parse(data, ttc_index)
            .or_else(|_| ttf_parser::Face::parse(data, 0));

        if let Ok(face) = face {
            is_bold = face.is_bold() || face.weight().to_number() >= 600;
            is_italic = face.is_italic() || face.is_oblique();

            // Tier 1: Unicode cmap subtables (when present).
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

            // Tier 2: PostScript `post` glyph names (kept by `subsetter` when `cmap` is stripped).
            let num_glyphs = face.number_of_glyphs();
            for gid in 0..num_glyphs {
                if glyph_to_char.contains_key(&gid) {
                    continue;
                }
                if let Some(name) = face.glyph_name(ttf_parser::GlyphId(gid)) {
                    if let Some(ch) = glyph_name_to_char(name) {
                        glyph_to_char.insert(gid, ch);
                    }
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

    #[inline]
    pub fn has_mappings(&self) -> bool {
        !self.glyph_to_char.is_empty()
    }
}

/// Maps a PostScript / Adobe Glyph List name (from an SFNT `post` or CFF table) back to Unicode.
pub fn glyph_name_to_char(raw_name: &str) -> Option<char> {
    if raw_name.is_empty() || raw_name == ".notdef" || raw_name == ".null" {
        return None;
    }
    // Strip OpenType feature suffixes like `a.sc`, `one.tnum`, `g.alt`.
    let name = raw_name.split('.').next().unwrap_or(raw_name);
    if name.len() == 1 {
        let ch = name.chars().next()?;
        if ch.is_ascii_graphic() {
            return Some(ch);
        }
    }
    if let Some(ch) = agl_lookup(name) {
        return Some(ch);
    }
    // `uniXXXX` (4 uppercase hex digits)
    if let Some(hex) = name.strip_prefix("uni") {
        if hex.len() >= 4 && hex[..4].bytes().all(|b| b.is_ascii_hexdigit()) {
            if let Ok(cp) = u32::from_str_radix(&hex[..4], 16) {
                if let Some(ch) = char::from_u32(cp) {
                    if !ch.is_control() {
                        return Some(ch);
                    }
                }
            }
        }
    }
    // `uXXXX` / `uXXXXX` / `uXXXXXX`
    if let Some(hex) = name.strip_prefix('u') {
        if (4..=6).contains(&hex.len()) && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            if let Ok(cp) = u32::from_str_radix(hex, 16) {
                if let Some(ch) = char::from_u32(cp) {
                    if !ch.is_control() {
                        return Some(ch);
                    }
                }
            }
        }
    }
    None
}

fn agl_lookup(name: &str) -> Option<char> {
    Some(match name {
        "space" | "nbspace" | "nonbreakingspace" => ' ',
        "exclam" => '!',
        "quotedbl" => '"',
        "numbersign" => '#',
        "dollar" => '$',
        "percent" => '%',
        "ampersand" => '&',
        "quotesingle" => '\'',
        "parenleft" => '(',
        "parenright" => ')',
        "asterisk" => '*',
        "plus" => '+',
        "comma" => ',',
        "hyphen" | "minus" | "sfthyphen" => '-',
        "period" => '.',
        "slash" | "fraction" => '/',
        "zero" => '0',
        "one" => '1',
        "two" => '2',
        "three" => '3',
        "four" => '4',
        "five" => '5',
        "six" => '6',
        "seven" => '7',
        "eight" => '8',
        "nine" => '9',
        "colon" => ':',
        "semicolon" => ';',
        "less" => '<',
        "equal" => '=',
        "greater" => '>',
        "question" => '?',
        "at" => '@',
        "bracketleft" => '[',
        "backslash" => '\\',
        "bracketright" => ']',
        "asciicircum" => '^',
        "underscore" => '_',
        "grave" => '`',
        "braceleft" => '{',
        "bar" => '|',
        "braceright" => '}',
        "asciitilde" => '~',
        // Common Latin & typography glyphs
        "exclamdown" => '¡',
        "cent" => '¢',
        "sterling" => '£',
        "Euro" => '€',
        "yen" => '¥',
        "section" => '§',
        "copyright" => '©',
        "registered" => '®',
        "trademark" => '™',
        "degree" => '°',
        "plusminus" => '±',
        "periodcentered" => '·',
        "bullet" => '•',
        "ellipsis" => '…',
        "endash" => '–',
        "emdash" => '—',
        "quoteleft" => '‘',
        "quoteright" => '’',
        "quotedblleft" => '“',
        "quotedblright" => '”',
        "guillemotleft" => '«',
        "guillemotright" => '»',
        "multiply" => '×',
        "divide" => '÷',
        "questiondown" => '¿',
        "dagger" => '†',
        "daggerdbl" => '‡',
        "arrowleft" => '←',
        "arrowup" => '↑',
        "arrowright" => '→',
        "arrowdown" => '↓',
        "Agrave" => 'À',
        "Aacute" => 'Á',
        "Acircumflex" => 'Â',
        "Atilde" => 'Ã',
        "Adieresis" => 'Ä',
        "Aring" => 'Å',
        "AE" => 'Æ',
        "Ccedilla" => 'Ç',
        "Egrave" => 'È',
        "Eacute" => 'É',
        "Ecircumflex" => 'Ê',
        "Edieresis" => 'Ë',
        "Igrave" => 'Ì',
        "Iacute" => 'Í',
        "Icircumflex" => 'Î',
        "Idieresis" => 'Ï',
        "Ntilde" => 'Ñ',
        "Ograve" => 'Ò',
        "Oacute" => 'Ó',
        "Ocircumflex" => 'Ô',
        "Otilde" => 'Õ',
        "Odieresis" => 'Ö',
        "Oslash" => 'Ø',
        "Ugrave" => 'Ù',
        "Uacute" => 'Ú',
        "Ucircumflex" => 'Û',
        "Udieresis" => 'Ü',
        "Yacute" => 'Ý',
        "germandbls" => 'ß',
        "agrave" => 'à',
        "aacute" => 'á',
        "acircumflex" => 'â',
        "atilde" => 'ã',
        "adieresis" => 'ä',
        "aring" => 'å',
        "ae" => 'æ',
        "ccedilla" => 'ç',
        "egrave" => 'è',
        "eacute" => 'é',
        "ecircumflex" => 'ê',
        "edieresis" => 'ë',
        "igrave" => 'ì',
        "iacute" => 'í',
        "icircumflex" => 'î',
        "idieresis" => 'ï',
        "ntilde" => 'ñ',
        "ograve" => 'ò',
        "oacute" => 'ó',
        "ocircumflex" => 'ô',
        "otilde" => 'õ',
        "odieresis" => 'ö',
        "oslash" => 'ø',
        "ugrave" => 'ù',
        "uacute" => 'ú',
        "ucircumflex" => 'û',
        "udieresis" => 'ü',
        "yacute" => 'ý',
        "ydieresis" => 'ÿ',
        // Common ligatures fallback to first char
        "fi" | "fl" => 'f',
        _ => return None,
    })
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
    fn maps_postscript_glyph_names_to_unicode() {
        assert_eq!(glyph_name_to_char("A"), Some('A'));
        assert_eq!(glyph_name_to_char("a.sc"), Some('a'));
        assert_eq!(glyph_name_to_char("space"), Some(' '));
        assert_eq!(glyph_name_to_char("one.tnum"), Some('1'));
        assert_eq!(glyph_name_to_char("parenleft"), Some('('));
        assert_eq!(glyph_name_to_char("uni00E9"), Some('é'));
        assert_eq!(glyph_name_to_char("u1F600"), Some('😀'));
        assert_eq!(glyph_name_to_char(".notdef"), None);
    }

    #[test]
    fn detects_bold_and_italic_from_family_hint_when_empty() {
        let cmap = FontCmap::fallback("Inter Bold Italic".to_owned());
        assert!(cmap.is_bold);
        assert!(cmap.is_italic);
        assert_eq!(cmap.glyph_char(1), None);
    }
}
