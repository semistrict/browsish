use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

use bvs_proto::{FontAxis, PaintOp, ServerMessage, font_content_id};
use subsetter::{GlyphRemapper, Tag, subset_with_variations};

static NEXT_FONT_SUBSETTER_SALT: AtomicU64 = AtomicU64::new(1);

fn session_font_id(session_salt: u64, ttc_index: u32, axes: &[FontAxis], raw_data: &[u8]) -> u64 {
    let base = font_content_id(ttc_index, axes, raw_data);
    let mut x = base ^ session_salt.wrapping_mul(0x9E37_79B9_7F4A_7C15);
    x ^= x >> 30;
    x = x.wrapping_mul(0xBF58_476D_1CE4_E5B9);
    x ^= x >> 27;
    x = x.wrapping_mul(0x94D0_49BB_1331_11EB);
    x ^= x >> 31;
    if x == 0 { 1 } else { x }
}

/// Per-session dynamic font subsetter, content deduplicator, and `.ttc` face extractor.
///
/// Chromium emits full SFNT/TTC streams per `SkTypeface::uniqueID()` (Blink often
/// creates many `SkTypeface` handles pointing to the exact same font file).
/// We deduplicate faces by content hash `(ttc_index, axes, raw_bytes)` into a
/// session-scoped canonical `font_id`, retain the raw bytes, and lazily emit minimal
/// single-face, variation-instantiated subsets containing only the glyphs actually
/// referenced by `DefineDisplayList` ops. Because `GlyphRemapper` assigns IDs
/// monotonically (never renumbering previously emitted glyphs), earlier cached display
/// lists on the client remain valid whenever new glyphs are added later, and salting
/// canonical IDs per session prevents distinct tabs' independent remappers from
/// colliding in a shared client typeface cache.
pub struct FontSubsetter {
    session_salt: u64,
    strict_invariants: bool,
    /// Maps `(conn_id, raw_font_id)` from each renderer process to the session's
    /// canonical content-addressed `font_id`. Scoping by `conn_id` prevents
    /// cross-origin OOPIF renderer processes (whose `SkTypeface::uniqueID()`
    /// counters each start at 1) from overwriting each other's font aliases.
    alias_to_canonical: HashMap<(u64, u64), u64>,
    fonts: HashMap<u64, FontEntry>,
}

impl Default for FontSubsetter {
    fn default() -> Self {
        Self::new()
    }
}

struct FontEntry {
    ttc_index: u32,
    family_hint: String,
    axes: Vec<FontAxis>,
    raw_data: Vec<u8>,
    remapper: GlyphRemapper,
    sent_glyph_count: u16,
    fallback_raw: bool,
    raw_sent: bool,
}

impl FontSubsetter {
    pub fn new() -> Self {
        let strict_invariants = std::env::var_os("BROWSISH_STRICT_INVARIANTS").as_deref()
            == Some(std::ffi::OsStr::new("1"));
        Self::with_strict_invariants(strict_invariants)
    }

    fn with_strict_invariants(strict_invariants: bool) -> Self {
        Self {
            session_salt: NEXT_FONT_SUBSETTER_SALT.fetch_add(1, Ordering::Relaxed),
            strict_invariants,
            alias_to_canonical: HashMap::new(),
            fonts: HashMap::new(),
        }
    }

    pub fn register_font(
        &mut self,
        conn_id: u64,
        raw_font_id: u64,
        ttc_index: u32,
        family_hint: String,
        axes: Vec<FontAxis>,
        raw_data: Vec<u8>,
    ) {
        let canonical_id = session_font_id(self.session_salt, ttc_index, &axes, &raw_data);
        if let Some(prev_canonical) = self
            .alias_to_canonical
            .insert((conn_id, raw_font_id), canonical_id)
            && prev_canonical != canonical_id
        {
            let prev_family = self
                .fonts
                .get(&prev_canonical)
                .map(|e| e.family_hint.as_str())
                .unwrap_or("<unknown>");
            tracing::error!(
                conn_id,
                raw_font_id = format!("0x{raw_font_id:016x}"),
                prev_canonical = format!("0x{prev_canonical:016x}"),
                prev_family,
                canonical_id = format!("0x{canonical_id:016x}"),
                family = %family_hint,
                "font alias collision: (conn_id, raw_font_id) overwritten with a different typeface"
            );
            assert!(
                !self.strict_invariants,
                "font alias collision for conn_id={conn_id} raw_font_id=0x{raw_font_id:016x}: \
                 {prev_family} (0x{prev_canonical:016x}) overwritten by {family_hint} (0x{canonical_id:016x})"
            );
        }
        self.fonts.entry(canonical_id).or_insert_with(|| FontEntry {
            ttc_index,
            family_hint,
            axes,
            raw_data,
            remapper: GlyphRemapper::new(),
            sent_glyph_count: 0,
            fallback_raw: false,
            raw_sent: false,
        });
    }

    pub fn evict_fonts(&mut self, conn_id: u64, font_ids: &[u64]) {
        for raw_id in font_ids {
            self.alias_to_canonical.remove(&(conn_id, *raw_id));
        }
    }

    /// Rewrites `PaintOp::DrawGlyphs` `font_id`s to canonical content IDs and glyph IDs
    /// to compact subsetted GIDs, returning any `DefineFont` updates that must be sent
    /// to the client before the display list.
    pub fn process_display_list(
        &mut self,
        conn_id: u64,
        ops: &mut [PaintOp],
    ) -> Vec<ServerMessage> {
        let mut referenced_order: Vec<u64> = Vec::new();
        let mut referenced_glyphs: HashMap<u64, Vec<u16>> = HashMap::new();

        for op in ops.iter_mut() {
            if let PaintOp::DrawGlyphs {
                font_id, glyphs, ..
            } = op
            {
                let canonical = match self.alias_to_canonical.get(&(conn_id, *font_id)).copied() {
                    Some(id) => id,
                    None => {
                        if *font_id != 0 && !self.fonts.contains_key(font_id) {
                            tracing::error!(
                                conn_id,
                                raw_font_id = format!("0x{:016x}", *font_id),
                                "DrawGlyphs references unregistered font_id"
                            );
                            assert!(
                                !self.strict_invariants,
                                "DrawGlyphs references unregistered font_id=0x{:016x} on conn_id={conn_id}",
                                *font_id
                            );
                        }
                        *font_id
                    }
                };
                *font_id = canonical;
                if !referenced_glyphs.contains_key(&canonical) {
                    referenced_order.push(canonical);
                }
                referenced_glyphs
                    .entry(canonical)
                    .or_default()
                    .extend_from_slice(glyphs);
            }
        }

        let mut font_updates = Vec::new();

        for font_id in referenced_order {
            let Some(entry) = self.fonts.get_mut(&font_id) else {
                continue;
            };
            let used_glyphs = &referenced_glyphs[&font_id];

            if entry.fallback_raw {
                if !entry.raw_sent {
                    entry.raw_sent = true;
                    font_updates.push(ServerMessage::DefineFont {
                        font_id,
                        ttc_index: entry.ttc_index,
                        family_hint: entry.family_hint.clone(),
                        axes: entry.axes.clone(),
                        data: entry.raw_data.clone(),
                    });
                }
                continue;
            }

            let needs_new_glyphs = entry.sent_glyph_count == 0
                || used_glyphs
                    .iter()
                    .any(|&gid| entry.remapper.get(gid).is_none());

            if !needs_new_glyphs {
                continue;
            }

            let mut candidate = entry.remapper.clone();
            for &gid in used_glyphs {
                candidate.remap(gid);
            }

            let coords: Vec<(Tag, f32)> = entry
                .axes
                .iter()
                .map(|a| (Tag::new(&a.tag.to_be_bytes()), a.value))
                .collect();

            match subset_with_variations(&entry.raw_data, entry.ttc_index, &coords, &candidate) {
                Ok(subset_bytes) => {
                    let raw_len = entry.raw_data.len();
                    let sub_len = subset_bytes.len();
                    entry.remapper = candidate;
                    entry.sent_glyph_count = entry.remapper.num_gids();
                    tracing::info!(
                        font_id,
                        family = %entry.family_hint,
                        ttc = entry.ttc_index,
                        glyphs = entry.sent_glyph_count,
                        raw_bytes = raw_len,
                        subset_bytes = sub_len,
                        "subsetted font"
                    );
                    font_updates.push(ServerMessage::DefineFont {
                        font_id,
                        ttc_index: 0,
                        family_hint: entry.family_hint.clone(),
                        axes: Vec::new(),
                        data: subset_bytes,
                    });
                }
                Err(err) => {
                    if entry.sent_glyph_count == 0 {
                        tracing::warn!(
                            font_id,
                            family = %entry.family_hint,
                            ttc = entry.ttc_index,
                            ?err,
                            "font subsetting failed; falling back to raw SFNT"
                        );
                        entry.fallback_raw = true;
                        entry.raw_sent = true;
                        font_updates.push(ServerMessage::DefineFont {
                            font_id,
                            ttc_index: entry.ttc_index,
                            family_hint: entry.family_hint.clone(),
                            axes: entry.axes.clone(),
                            data: entry.raw_data.clone(),
                        });
                    } else {
                        tracing::error!(
                            font_id,
                            family = %entry.family_hint,
                            ttc = entry.ttc_index,
                            ?err,
                            "incremental font subsetting failed; retaining prior subset"
                        );
                        assert!(
                            !self.strict_invariants,
                            "incremental font subsetting failed for font_id=0x{font_id:016x} ({}): {err:?}",
                            entry.family_hint
                        );
                    }
                }
            }
        }

        // Rewrite DrawGlyphs GIDs in-place using the committed remappers.
        for op in ops.iter_mut() {
            if let PaintOp::DrawGlyphs {
                font_id, glyphs, ..
            } = op
                && let Some(entry) = self.fonts.get(font_id)
                && !entry.fallback_raw
            {
                for gid in glyphs.iter_mut() {
                    *gid = entry.remapper.get(*gid).unwrap_or(0);
                }
            }
        }

        font_updates
    }

    /// Returns diagnostic metadata for all fonts registered in this session.
    pub fn diagnostics(&self) -> Vec<serde_json::Value> {
        let mut out: Vec<serde_json::Value> = self
            .fonts
            .iter()
            .map(|(&font_id, entry)| {
                let axes: Vec<serde_json::Value> = entry
                    .axes
                    .iter()
                    .map(|a| {
                        let tag_bytes = a.tag.to_be_bytes();
                        let tag_str = String::from_utf8_lossy(&tag_bytes).into_owned();
                        serde_json::json!({
                            "tag": tag_str,
                            "value": a.value,
                        })
                    })
                    .collect();
                serde_json::json!({
                    "font_id": format!("0x{font_id:016x}"),
                    "family_hint": entry.family_hint,
                    "ttc_index": entry.ttc_index,
                    "axes": axes,
                    "raw_bytes": entry.raw_data.len(),
                    "sent_glyph_count": entry.sent_glyph_count,
                    "fallback_raw": entry.fallback_raw,
                })
            })
            .collect();
        out.sort_by(|a, b| {
            a.get("family_hint")
                .and_then(|v| v.as_str())
                .cmp(&b.get("family_hint").and_then(|v| v.as_str()))
        });
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bvs_proto::Paint;

    fn load_test_font() -> Option<Vec<u8>> {
        const CANDIDATES: &[&str] = &[
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "/usr/share/fonts/TTF/DejaVuSans.ttf",
            "/System/Library/Fonts/Supplemental/Arial.ttf",
            "/System/Library/Fonts/Helvetica.ttc",
        ];
        for path in CANDIDATES {
            if let Ok(bytes) = std::fs::read(path) {
                return Some(bytes);
            }
        }
        None
    }

    #[test]
    fn subsets_monotonically_and_shrinks_font() {
        let Some(raw) = load_test_font() else {
            return;
        };
        let mut sub = FontSubsetter::new();
        sub.register_font(1, 42, 0, "TestSans".into(), vec![], raw.clone());
        sub.register_font(1, 43, 0, "TestSans".into(), vec![], raw.clone());
        let expected_canonical = session_font_id(sub.session_salt, 0, &[], &raw);

        let mut ops1 = vec![PaintOp::DrawGlyphs {
            font_id: 42,
            size: 16.0,
            origin_x: 0.0,
            origin_y: 16.0,
            glyphs: vec![36, 37, 38, 36],
            positions: vec![0.0, 0.0, 10.0, 0.0, 20.0, 0.0, 30.0, 0.0],
            paint: Paint::fill(0xFF00_0000),
        }];

        let updates1 = sub.process_display_list(1, &mut ops1);
        assert_eq!(updates1.len(), 1);
        let ServerMessage::DefineFont {
            font_id,
            ttc_index,
            data: subset1,
            ..
        } = &updates1[0]
        else {
            panic!("expected DefineFont");
        };
        assert_eq!(*font_id, expected_canonical);
        assert_eq!(*ttc_index, 0);
        assert!(
            subset1.len() * 10 < raw.len(),
            "expected >10x reduction: raw={} subset={}",
            raw.len(),
            subset1.len()
        );

        let PaintOp::DrawGlyphs {
            font_id: op1_fid,
            glyphs: g1,
            ..
        } = &ops1[0]
        else {
            unreachable!()
        };
        assert_eq!(*op1_fid, expected_canonical);
        assert_eq!(g1, &[1, 2, 3, 1]);

        // A second raw font_id with identical bytes deduplicates into the same canonical font
        // and emits zero font updates when reusing glyphs.
        let mut ops2 = vec![PaintOp::DrawGlyphs {
            font_id: 43,
            size: 12.0,
            origin_x: 0.0,
            origin_y: 16.0,
            glyphs: vec![38, 36],
            positions: vec![0.0, 0.0, 10.0, 0.0],
            paint: Paint::fill(0xFF00_0000),
        }];
        let updates2 = sub.process_display_list(1, &mut ops2);
        assert!(updates2.is_empty());
        let PaintOp::DrawGlyphs {
            font_id: op2_fid,
            glyphs: g2,
            ..
        } = &ops2[0]
        else {
            unreachable!()
        };
        assert_eq!(*op2_fid, expected_canonical);
        assert_eq!(g2, &[3, 1]);

        // Adding a new glyph emits an expanded subset while preserving previous GIDs.
        let mut ops3 = vec![PaintOp::DrawGlyphs {
            font_id: 42,
            size: 16.0,
            origin_x: 0.0,
            origin_y: 16.0,
            glyphs: vec![36, 39],
            positions: vec![0.0, 0.0, 10.0, 0.0],
            paint: Paint::fill(0xFF00_0000),
        }];
        let updates3 = sub.process_display_list(1, &mut ops3);
        assert_eq!(updates3.len(), 1);
        let PaintOp::DrawGlyphs { glyphs: g3, .. } = &ops3[0] else {
            unreachable!()
        };
        assert_eq!(g3, &[1, 4]);
    }

    #[test]
    fn falls_back_to_raw_on_invalid_font() {
        let mut sub = FontSubsetter::new();
        let bogus = b"not-a-valid-sfnt".to_vec();
        sub.register_font(1, 99, 1, "Bogus".into(), vec![], bogus.clone());

        let mut ops = vec![PaintOp::DrawGlyphs {
            font_id: 99,
            size: 14.0,
            origin_x: 0.0,
            origin_y: 0.0,
            glyphs: vec![50, 60],
            positions: vec![0.0, 0.0, 8.0, 0.0],
            paint: Paint::fill(0xFF00_0000),
        }];

        let updates = sub.process_display_list(1, &mut ops);
        assert_eq!(updates.len(), 1);
        let ServerMessage::DefineFont {
            ttc_index, data, ..
        } = &updates[0]
        else {
            panic!("expected raw fallback DefineFont");
        };
        assert_eq!(*ttc_index, 1);
        assert_eq!(data, &bogus);

        // Original glyph IDs must be preserved untouched on fallback.
        let PaintOp::DrawGlyphs { glyphs, .. } = &ops[0] else {
            unreachable!()
        };
        assert_eq!(glyphs, &[50, 60]);

        // Second display list does not re-send the raw font.
        let updates2 = sub.process_display_list(1, &mut ops);
        assert!(updates2.is_empty());
    }

    #[test]
    fn oopif_same_raw_font_id_different_connections_do_not_collide() {
        let mut sub = FontSubsetter::new();
        let raw_main = b"main-frame-serif-font-bytes".to_vec();
        let raw_oopif = b"ad-iframe-emoji-font-bytes".to_vec();
        let shared_raw_id = 0xF000_0000_0000_0001;

        sub.register_font(1, shared_raw_id, 0, "Serif".into(), vec![], raw_main.clone());
        sub.register_font(2, shared_raw_id, 0, "Emoji".into(), vec![], raw_oopif.clone());

        let expected_main = session_font_id(sub.session_salt, 0, &[], &raw_main);
        let expected_oopif = session_font_id(sub.session_salt, 0, &[], &raw_oopif);
        assert_ne!(expected_main, expected_oopif);

        let mut ops_main = vec![PaintOp::DrawGlyphs {
            font_id: shared_raw_id,
            size: 18.0,
            origin_x: 0.0,
            origin_y: 0.0,
            glyphs: vec![10, 11],
            positions: vec![0.0, 0.0, 10.0, 0.0],
            paint: Paint::fill(0xFF00_0000),
        }];
        let mut ops_oopif = ops_main.clone();

        let _ = sub.process_display_list(1, &mut ops_main);
        let _ = sub.process_display_list(2, &mut ops_oopif);

        let PaintOp::DrawGlyphs { font_id: fid_main, .. } = &ops_main[0] else {
            unreachable!()
        };
        let PaintOp::DrawGlyphs { font_id: fid_oopif, .. } = &ops_oopif[0] else {
            unreachable!()
        };
        assert_eq!(*fid_main, expected_main);
        assert_eq!(*fid_oopif, expected_oopif);
    }

    #[test]
    fn distinct_tabs_do_not_collide_on_identical_font_bytes() {
        let Some(raw) = load_test_font() else {
            return;
        };
        let mut tab1 = FontSubsetter::new();
        let mut tab2 = FontSubsetter::new();
        tab1.register_font(1, 100, 0, "TestSans".into(), vec![], raw.clone());
        tab2.register_font(1, 100, 0, "TestSans".into(), vec![], raw);

        let mut ops1 = vec![PaintOp::DrawGlyphs {
            font_id: 100,
            size: 14.0,
            origin_x: 0.0,
            origin_y: 0.0,
            glyphs: vec![36, 37],
            positions: vec![0.0, 0.0, 8.0, 0.0],
            paint: Paint::fill(0xFF00_0000),
        }];
        let mut ops2 = vec![PaintOp::DrawGlyphs {
            font_id: 100,
            size: 14.0,
            origin_x: 0.0,
            origin_y: 0.0,
            glyphs: vec![40, 41],
            positions: vec![0.0, 0.0, 8.0, 0.0],
            paint: Paint::fill(0xFF00_0000),
        }];

        let u1 = tab1.process_display_list(1, &mut ops1);
        let u2 = tab2.process_display_list(1, &mut ops2);
        assert_eq!(u1.len(), 1);
        assert_eq!(u2.len(), 1);
        let PaintOp::DrawGlyphs { font_id: fid1, glyphs: g1, .. } = &ops1[0] else {
            unreachable!()
        };
        let PaintOp::DrawGlyphs { font_id: fid2, glyphs: g2, .. } = &ops2[0] else {
            unreachable!()
        };
        // Both tabs assign subset GIDs [1, 2] to different glyphs, so their font IDs must differ.
        assert_eq!(g1, &[1, 2]);
        assert_eq!(g2, &[1, 2]);
        assert_ne!(fid1, fid2);
    }

    #[test]
    fn failed_incremental_subset_maps_missing_glyph_to_notdef() {
        let Some(raw) = load_test_font() else {
            return;
        };
        let mut sub = FontSubsetter::new();
        sub.register_font(1, 55, 0, "TestSans".into(), vec![], raw);

        let mut ops1 = vec![PaintOp::DrawGlyphs {
            font_id: 55,
            size: 14.0,
            origin_x: 0.0,
            origin_y: 0.0,
            glyphs: vec![36, 37],
            positions: vec![0.0, 0.0, 8.0, 0.0],
            paint: Paint::fill(0xFF00_0000),
        }];
        let u1 = sub.process_display_list(1, &mut ops1);
        assert_eq!(u1.len(), 1);

        // Request an out-of-range glyph alongside an existing one; if subsetting fails,
        // the unmapped glyph must become 0 (.notdef) instead of leaking a raw GID.
        let mut ops2 = vec![PaintOp::DrawGlyphs {
            font_id: 55,
            size: 14.0,
            origin_x: 0.0,
            origin_y: 0.0,
            glyphs: vec![36, u16::MAX],
            positions: vec![0.0, 0.0, 8.0, 0.0],
            paint: Paint::fill(0xFF00_0000),
        }];
        let u2 = sub.process_display_list(1, &mut ops2);
        let PaintOp::DrawGlyphs { glyphs: g2, .. } = &ops2[0] else {
            unreachable!()
        };
        if u2.is_empty() {
            assert_eq!(g2, &[1, 0]);
        } else {
            assert_eq!(g2, &[1, 3]);
        }
    }

    #[test]
    #[should_panic(expected = "font alias collision")]
    fn strict_mode_panics_on_same_conn_font_alias_collision() {
        let mut sub = FontSubsetter::with_strict_invariants(true);
        let shared_raw_id = 0xF000_0001_0000_0005;
        sub.register_font(0, shared_raw_id, 0, "IBM Plex Sans".into(), vec![], b"font-a".to_vec());
        sub.register_font(0, shared_raw_id, 0, "JetBrains Mono".into(), vec![], b"font-b".to_vec());
    }

    #[test]
    #[should_panic(expected = "unregistered font_id")]
    fn strict_mode_panics_on_unregistered_font_id() {
        let mut sub = FontSubsetter::with_strict_invariants(true);
        let mut ops = vec![PaintOp::DrawGlyphs {
            font_id: 0xF000_0001_0000_0099,
            size: 14.0,
            origin_x: 0.0,
            origin_y: 0.0,
            glyphs: vec![1, 2],
            positions: vec![0.0, 0.0, 8.0, 0.0],
            paint: Paint::fill(0xFF00_0000),
        }];
        let _ = sub.process_display_list(1, &mut ops);
    }
}
