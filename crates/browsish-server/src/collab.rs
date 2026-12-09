//! Per-tab Figma-style page markup and live tab chat synchronized across multiplayer viewers.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bvs_proto::{ServerMessage, encode_server_message};
use serde::{Deserialize, Serialize};

use crate::multiplayer::PeerIdentity;

const MAX_MARKS_PER_TAB: usize = 200;
const MAX_CHAT_PER_TAB: usize = 200;
const MAX_POINTS_PER_MARK: usize = 512;
const MAX_REPLIES_PER_MARK: usize = 50;
const MAX_TEXT_CHARS: usize = 1000;
const MAX_PAGE_KEY_CHARS: usize = 512;
const CHAT_TYPING_TTL: Duration = Duration::from_secs(4);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MarkupKind {
    Pen,
    Highlighter,
    Arrow,
    Rect,
    Text,
    Comment,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkupReply {
    pub id: u64,
    pub author_peer_id: u32,
    pub author_seat: u8,
    pub author_color: u32,
    pub author_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_avatar: Option<serde_json::Value>,
    pub created_at_ms: u64,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkupItem {
    pub id: u64,
    pub page_key: String,
    pub author_peer_id: u32,
    pub author_seat: u8,
    pub author_color: u32,
    pub author_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_avatar: Option<serde_json::Value>,
    pub created_at_ms: u64,
    pub kind: MarkupKind,
    pub color: String,
    pub stroke_width: f32,
    pub points: Vec<[f32; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pin_number: Option<u32>,
    #[serde(default)]
    pub resolved: bool,
    #[serde(default)]
    pub replies: Vec<MarkupReply>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub id: u64,
    pub author_peer_id: u32,
    pub author_seat: u8,
    pub author_color: u32,
    pub author_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_avatar: Option<serde_json::Value>,
    pub created_at_ms: u64,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pin_mark_id: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pin_number: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypingPeer {
    pub peer_id: u32,
    pub name: String,
    pub color: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Point2D {
    pub x: f32,
    pub y: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RectBounds {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub min_x: f32,
    pub min_y: f32,
    pub max_x: f32,
    pub max_y: f32,
    pub center_x: f32,
    pub center_y: f32,
    pub area: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArrowGeometry {
    pub start: Point2D,
    pub tip: Point2D,
    pub dx: f32,
    pub dy: f32,
    pub length: f32,
    /// Angle in degrees: 0 = right (+X), 90 = down (+Y), -90 = up (-Y), ±180 = left (-X).
    pub angle_deg: f32,
    /// Coarse direction label ("right", "down-right", "down", "down-left", "left", "up-left", "up", "up-right").
    pub direction: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkupGeometry {
    pub bounds: RectBounds,
    pub point_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub point: Option<Point2D>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub arrow: Option<ArrowGeometry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path_length: Option<f32>,
}

fn round1(v: f32) -> f32 {
    (v * 10.0).round() / 10.0
}

fn compass_direction(angle_deg: f32) -> &'static str {
    // Normalize to [-180, 180)
    let a = ((angle_deg + 180.0).rem_euclid(360.0)) - 180.0;
    if (-22.5..22.5).contains(&a) {
        "right"
    } else if (22.5..67.5).contains(&a) {
        "down-right"
    } else if (67.5..112.5).contains(&a) {
        "down"
    } else if (112.5..157.5).contains(&a) {
        "down-left"
    } else if !(-157.5..157.5).contains(&a) {
        "left"
    } else if (-157.5..-112.5).contains(&a) {
        "up-left"
    } else if (-112.5..-67.5).contains(&a) {
        "up"
    } else {
        "up-right"
    }
}

/// Computes normalized page key (matching `client/src/collab.ts::pageKeyFromUrl`).
pub fn page_key_from_url(raw_url: &str) -> String {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Ok(u) = url::Url::parse(trimmed)
        && matches!(u.scheme(), "http" | "https")
    {
        let mut out = format!("{}{}", u.origin().ascii_serialization(), u.path());
        if let Some(q) = u.query() {
            out.push('?');
            out.push_str(q);
        }
        return out;
    }
    trimmed.split('#').next().unwrap_or("").to_owned()
}

impl MarkupItem {
    /// Computes bounding box, dimensions, arrow vector/direction, and polyline length
    /// for this mark in document CSS pixels.
    pub fn geometry(&self) -> MarkupGeometry {
        let mut min_x = f32::INFINITY;
        let mut min_y = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        let mut max_y = f32::NEG_INFINITY;
        for &[x, y] in &self.points {
            if x < min_x {
                min_x = x;
            }
            if y < min_y {
                min_y = y;
            }
            if x > max_x {
                max_x = x;
            }
            if y > max_y {
                max_y = y;
            }
        }
        if !min_x.is_finite() {
            min_x = 0.0;
            min_y = 0.0;
            max_x = 0.0;
            max_y = 0.0;
        }
        let width = (max_x - min_x).max(0.0);
        let height = (max_y - min_y).max(0.0);
        let bounds = RectBounds {
            x: round1(min_x),
            y: round1(min_y),
            width: round1(width),
            height: round1(height),
            min_x: round1(min_x),
            min_y: round1(min_y),
            max_x: round1(max_x),
            max_y: round1(max_y),
            center_x: round1((min_x + max_x) * 0.5),
            center_y: round1((min_y + max_y) * 0.5),
            area: round1(width * height),
        };

        let point = if matches!(self.kind, MarkupKind::Comment | MarkupKind::Text) {
            self.points.first().map(|&[x, y]| Point2D {
                x: round1(x),
                y: round1(y),
            })
        } else {
            None
        };

        let arrow = if self.kind == MarkupKind::Arrow && self.points.len() >= 2 {
            let start = self.points[0];
            let tip = *self.points.last().unwrap();
            let dx = tip[0] - start[0];
            let dy = tip[1] - start[1];
            let length = dx.hypot(dy);
            let angle_deg = dy.atan2(dx).to_degrees();
            Some(ArrowGeometry {
                start: Point2D {
                    x: round1(start[0]),
                    y: round1(start[1]),
                },
                tip: Point2D {
                    x: round1(tip[0]),
                    y: round1(tip[1]),
                },
                dx: round1(dx),
                dy: round1(dy),
                length: round1(length),
                angle_deg: round1(angle_deg),
                direction: compass_direction(angle_deg).to_owned(),
            })
        } else {
            None
        };

        let path_length = if matches!(
            self.kind,
            MarkupKind::Pen | MarkupKind::Highlighter | MarkupKind::Arrow
        ) && self.points.len() >= 2
        {
            let mut total = 0.0f32;
            for w in self.points.windows(2) {
                total += (w[1][0] - w[0][0]).hypot(w[1][1] - w[0][1]);
            }
            Some(round1(total))
        } else {
            None
        };

        MarkupGeometry {
            bounds,
            point_count: self.points.len(),
            point,
            arrow,
            path_length,
        }
    }

    /// Whether this mark applies to the tab's currently loaded page key.
    pub fn matches_page(&self, current_page_key: &str) -> bool {
        current_page_key.is_empty()
            || self.page_key.is_empty()
            || self.page_key == current_page_key
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabCollabSnapshot {
    pub tab_id: u32,
    pub marks: Vec<MarkupItem>,
    pub chat: Vec<ChatMessage>,
    pub typing_peers: Vec<TypingPeer>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub peer_avatars: HashMap<u32, serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CollabAction {
    #[serde(rename_all = "camelCase")]
    AddMark {
        #[serde(default)]
        tab_id: u32,
        #[serde(default)]
        page_key: String,
        kind: MarkupKind,
        #[serde(default)]
        color: String,
        #[serde(default = "default_stroke_width")]
        stroke_width: f32,
        #[serde(default)]
        points: Vec<[f32; 2]>,
        #[serde(default)]
        text: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ReplyMark {
        #[serde(default)]
        tab_id: u32,
        mark_id: u64,
        text: String,
    },
    #[serde(rename_all = "camelCase")]
    ResolveMark {
        #[serde(default)]
        tab_id: u32,
        mark_id: u64,
        resolved: bool,
    },
    #[serde(rename_all = "camelCase")]
    DeleteMark {
        #[serde(default)]
        tab_id: u32,
        mark_id: u64,
    },
    #[serde(rename_all = "camelCase")]
    ClearMarks {
        #[serde(default)]
        tab_id: u32,
        #[serde(default)]
        page_key: String,
        #[serde(default)]
        own_only: bool,
    },
    #[serde(rename_all = "camelCase")]
    SendChat {
        #[serde(default)]
        tab_id: u32,
        text: String,
        #[serde(default)]
        pin_mark_id: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    ChatTyping {
        #[serde(default)]
        tab_id: u32,
        typing: bool,
    },
}

fn default_stroke_width() -> f32 {
    3.0
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn argb_to_hex(argb: u32) -> String {
    format!("#{:06x}", argb & 0x00ff_ffff)
}

fn sanitize_hex_color(raw: &str, fallback_argb: u32) -> String {
    let trimmed = raw.trim();
    if trimmed.len() == 7
        && trimmed.starts_with('#')
        && trimmed[1..].bytes().all(|b| b.is_ascii_hexdigit())
    {
        trimmed.to_ascii_lowercase()
    } else {
        argb_to_hex(fallback_argb)
    }
}

fn sanitize_text(raw: &str) -> String {
    raw.chars()
        .filter(|c| !c.is_control() || *c == '\n')
        .take(MAX_TEXT_CHARS)
        .collect::<String>()
        .trim()
        .to_owned()
}

fn sanitize_page_key(raw: &str) -> String {
    raw.trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_PAGE_KEY_CHARS)
        .collect()
}

fn sanitize_points(raw: &[[f32; 2]]) -> Vec<[f32; 2]> {
    let mut out = Vec::with_capacity(raw.len().min(MAX_POINTS_PER_MARK));
    for &[x, y] in raw.iter().take(MAX_POINTS_PER_MARK) {
        if x.is_finite() && y.is_finite() {
            out.push([x.clamp(-10_000.0, 100_000.0), y.clamp(-10_000.0, 100_000.0)]);
        }
    }
    out
}

#[derive(Default)]
struct TabCollabState {
    next_mark_id: u64,
    next_reply_id: u64,
    next_chat_id: u64,
    next_pin_number: u32,
    marks: Vec<MarkupItem>,
    chat: Vec<ChatMessage>,
    typing: HashMap<u32, (String, u32, Option<serde_json::Value>, Instant)>,
}

impl TabCollabState {
    fn prune_typing(&mut self, now: Instant) {
        self.typing
            .retain(|_, (_, _, _, at)| now.saturating_duration_since(*at) < CHAT_TYPING_TTL);
    }

    fn snapshot(&mut self, tab_id: u32, now: Instant) -> TabCollabSnapshot {
        self.prune_typing(now);
        let mut typing_peers: Vec<TypingPeer> = self
            .typing
            .iter()
            .map(|(&peer_id, (name, color, avatar, _))| TypingPeer {
                peer_id,
                name: name.clone(),
                color: *color,
                avatar: avatar.clone(),
            })
            .collect();
        typing_peers.sort_by_key(|p| p.peer_id);
        TabCollabSnapshot {
            tab_id,
            marks: self.marks.clone(),
            chat: self.chat.clone(),
            typing_peers,
            peer_avatars: HashMap::new(),
        }
    }
}

#[derive(Default)]
pub struct CollabHub {
    tabs: Mutex<HashMap<u32, TabCollabState>>,
}

impl CollabHub {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns a snapshot of marks, chat, and typing peers for `tab_id`.
    pub fn snapshot_for_tab(&self, tab_id: u32) -> TabCollabSnapshot {
        let now = Instant::now();
        let mut guard = self.tabs.lock().unwrap();
        match guard.get_mut(&tab_id) {
            Some(st) => st.snapshot(tab_id, now),
            None => TabCollabSnapshot {
                tab_id,
                marks: Vec::new(),
                chat: Vec::new(),
                typing_peers: Vec::new(),
                peer_avatars: HashMap::new(),
            },
        }
    }

    /// Lists tab IDs that currently hold any marks or chat messages.
    pub fn tab_ids_with_collab(&self) -> Vec<u32> {
        let guard = self.tabs.lock().unwrap();
        let mut ids: Vec<u32> = guard
            .iter()
            .filter(|(_, st)| !st.marks.is_empty() || !st.chat.is_empty())
            .map(|(&id, _)| id)
            .collect();
        ids.sort_unstable();
        ids
    }

    /// Encodes a `ServerMessage::CollabState` frame for `tab_id`, attaching active peer avatars.
    pub fn encoded_state_for_tab_with_avatars(
        &self,
        tab_id: u32,
        peer_avatars: HashMap<u32, serde_json::Value>,
    ) -> Vec<u8> {
        let mut snap = self.snapshot_for_tab(tab_id);
        snap.peer_avatars = peer_avatars;
        let payload_json = serde_json::to_string(&snap).unwrap_or_else(|_| "{}".to_owned());
        encode_server_message(&ServerMessage::CollabState {
            tab_id,
            payload_json,
        })
    }

    /// Encodes a `ServerMessage::CollabState` frame for `tab_id`.
    #[allow(dead_code)]
    pub fn encoded_state_for_tab(&self, tab_id: u32) -> Vec<u8> {
        self.encoded_state_for_tab_with_avatars(tab_id, HashMap::new())
    }

    /// Applies a JSON-encoded `CollabAction` from `author` on `effective_tab_id`.
    /// Returns `Some((tab_id, encoded_state_frame))` when the tab's state changed.
    pub fn apply_action(
        &self,
        author: &PeerIdentity,
        scoped_tab_id: Option<u32>,
        fallback_tab_id: u32,
        payload_json: &str,
    ) -> Option<(u32, Vec<u8>)> {
        let action: CollabAction = serde_json::from_str(payload_json).ok()?;
        let requested_tab = match &action {
            CollabAction::AddMark { tab_id, .. }
            | CollabAction::ReplyMark { tab_id, .. }
            | CollabAction::ResolveMark { tab_id, .. }
            | CollabAction::DeleteMark { tab_id, .. }
            | CollabAction::ClearMarks { tab_id, .. }
            | CollabAction::SendChat { tab_id, .. }
            | CollabAction::ChatTyping { tab_id, .. } => *tab_id,
        };
        let tab_id = if let Some(scoped) = scoped_tab_id {
            scoped
        } else if requested_tab != 0 {
            requested_tab
        } else if fallback_tab_id != 0 {
            fallback_tab_id
        } else {
            1
        };

        let now = Instant::now();
        let ts_ms = now_ms();
        let mut guard = self.tabs.lock().unwrap();
        let st = guard.entry(tab_id).or_default();
        st.prune_typing(now);

        let changed = match action {
            CollabAction::AddMark {
                page_key,
                kind,
                color,
                stroke_width,
                points,
                text,
                ..
            } => {
                let pts = sanitize_points(&points);
                let min_pts = match kind {
                    MarkupKind::Pen | MarkupKind::Highlighter | MarkupKind::Arrow | MarkupKind::Rect => 2,
                    MarkupKind::Text | MarkupKind::Comment => 1,
                };
                if pts.len() < min_pts {
                    return None;
                }
                let clean_text = text.as_deref().map(sanitize_text).filter(|s| !s.is_empty());
                if matches!(kind, MarkupKind::Text | MarkupKind::Comment) && clean_text.is_none() {
                    return None;
                }
                st.next_mark_id += 1;
                let id = st.next_mark_id;
                let pin_number = if kind == MarkupKind::Comment {
                    st.next_pin_number += 1;
                    Some(st.next_pin_number)
                } else {
                    None
                };
                let clean_page_key = sanitize_page_key(&page_key);
                let mark = MarkupItem {
                    id,
                    page_key: clean_page_key.clone(),
                    author_peer_id: author.peer_id,
                    author_seat: author.seat,
                    author_color: author.color,
                    author_name: author.name.clone(),
                    author_avatar: author.avatar.clone(),
                    created_at_ms: ts_ms,
                    kind,
                    color: sanitize_hex_color(&color, author.color),
                    stroke_width: if stroke_width.is_finite() {
                        stroke_width.clamp(1.0, 48.0)
                    } else {
                        3.0
                    },
                    points: pts,
                    text: clean_text.clone(),
                    pin_number,
                    resolved: false,
                    replies: Vec::new(),
                };
                if st.marks.len() >= MAX_MARKS_PER_TAB {
                    st.marks.remove(0);
                }
                st.marks.push(mark);

                // Mirror Figma comment pins into Tab Chat so everyone sees & can jump to them.
                if let (Some(pin_num), Some(comment_text)) = (pin_number, clean_text) {
                    st.next_chat_id += 1;
                    let msg = ChatMessage {
                        id: st.next_chat_id,
                        author_peer_id: author.peer_id,
                        author_seat: author.seat,
                        author_color: author.color,
                        author_name: author.name.clone(),
                        author_avatar: author.avatar.clone(),
                        created_at_ms: ts_ms,
                        text: comment_text,
                        pin_mark_id: Some(id),
                        pin_number: Some(pin_num),
                        page_key: (!clean_page_key.is_empty()).then_some(clean_page_key),
                    };
                    if st.chat.len() >= MAX_CHAT_PER_TAB {
                        st.chat.remove(0);
                    }
                    st.chat.push(msg);
                }
                true
            }
            CollabAction::ReplyMark { mark_id, text, .. } => {
                let clean = sanitize_text(&text);
                if clean.is_empty() {
                    return None;
                }
                let Some(idx) = st.marks.iter().position(|m| m.id == mark_id) else {
                    return None;
                };
                if st.marks[idx].replies.len() >= MAX_REPLIES_PER_MARK {
                    return None;
                }
                st.next_reply_id += 1;
                let reply_id = st.next_reply_id;
                st.marks[idx].replies.push(MarkupReply {
                    id: reply_id,
                    author_peer_id: author.peer_id,
                    author_seat: author.seat,
                    author_color: author.color,
                    author_name: author.name.clone(),
                    author_avatar: author.avatar.clone(),
                    created_at_ms: ts_ms,
                    text: clean,
                });
                true
            }
            CollabAction::ResolveMark {
                mark_id, resolved, ..
            } => {
                let Some(mark) = st.marks.iter_mut().find(|m| m.id == mark_id) else {
                    return None;
                };
                if mark.resolved == resolved {
                    return None;
                }
                mark.resolved = resolved;
                true
            }
            CollabAction::DeleteMark { mark_id, .. } => {
                let before = st.marks.len();
                st.marks.retain(|m| m.id != mark_id);
                st.marks.len() != before
            }
            CollabAction::ClearMarks {
                page_key, own_only, ..
            } => {
                let clean_key = sanitize_page_key(&page_key);
                let before = st.marks.len();
                st.marks.retain(|m| {
                    let page_matches = clean_key.is_empty() || m.page_key == clean_key;
                    let author_matches = !own_only || m.author_peer_id == author.peer_id;
                    !(page_matches && author_matches)
                });
                st.marks.len() != before
            }
            CollabAction::SendChat {
                text, pin_mark_id, ..
            } => {
                let clean = sanitize_text(&text);
                if clean.is_empty() {
                    return None;
                }
                let linked_mark = pin_mark_id.and_then(|mid| st.marks.iter().find(|m| m.id == mid));
                let pin_number = linked_mark.and_then(|m| m.pin_number);
                let page_key = linked_mark
                    .map(|m| m.page_key.clone())
                    .filter(|s| !s.is_empty());
                st.next_chat_id += 1;
                let msg = ChatMessage {
                    id: st.next_chat_id,
                    author_peer_id: author.peer_id,
                    author_seat: author.seat,
                    author_color: author.color,
                    author_name: author.name.clone(),
                    author_avatar: author.avatar.clone(),
                    created_at_ms: ts_ms,
                    text: clean,
                    pin_mark_id: linked_mark.map(|m| m.id),
                    pin_number,
                    page_key,
                };
                if st.chat.len() >= MAX_CHAT_PER_TAB {
                    st.chat.remove(0);
                }
                st.chat.push(msg);
                st.typing.remove(&author.peer_id);
                true
            }
            CollabAction::ChatTyping { typing, .. } => {
                if typing {
                    st.typing.insert(
                        author.peer_id,
                        (author.name.clone(), author.color, author.avatar.clone(), now),
                    );
                    true
                } else {
                    st.typing.remove(&author.peer_id).is_some()
                }
            }
        };

        if !changed {
            return None;
        }
        let snap = st.snapshot(tab_id, now);
        let json = serde_json::to_string(&snap).ok()?;
        let frame = encode_server_message(&ServerMessage::CollabState {
            tab_id,
            payload_json: json,
        });
        Some((tab_id, frame))
    }

    /// Removes typing indicators for a disconnected peer across all tabs and returns
    /// `(tab_id, encoded_state_frame)` pairs for any tab that changed.
    pub fn clear_peer_typing(&self, peer_id: u32) -> Vec<(u32, Vec<u8>)> {
        let now = Instant::now();
        let mut guard = self.tabs.lock().unwrap();
        let mut updates = Vec::new();
        for (&tab_id, st) in guard.iter_mut() {
            if st.typing.remove(&peer_id).is_some() {
                let snap = st.snapshot(tab_id, now);
                if let Ok(json) = serde_json::to_string(&snap) {
                    updates.push((
                        tab_id,
                        encode_server_message(&ServerMessage::CollabState {
                            tab_id,
                            payload_json: json,
                        }),
                    ));
                }
            }
        }
        updates
    }

    pub fn remove_tab(&self, tab_id: u32) {
        self.tabs.lock().unwrap().remove(&tab_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bvs_proto::decode_server_message;

    fn peer(id: u32, name: &str) -> PeerIdentity {
        PeerIdentity {
            peer_id: id,
            seat: (id - 1) as u8,
            color: 0xff38_bdf8,
            name: name.to_owned(),
            avatar: None,
        }
    }

    fn decode_snap(bytes: &[u8]) -> TabCollabSnapshot {
        let ServerMessage::CollabState { payload_json, .. } =
            decode_server_message(bytes).expect("decode CollabState")
        else {
            panic!("expected CollabState");
        };
        serde_json::from_str(&payload_json).expect("parse TabCollabSnapshot")
    }

    #[test]
    fn markup_pins_replies_resolve_and_tab_chat_roundtrip() {
        let hub = CollabHub::new();
        let alice = peer(1, "Alice Smith");
        let bob = peer(2, "Bob Jones");

        // Add arrow mark on HN
        let (tid, frame) = hub
            .apply_action(
                &alice,
                None,
                1,
                r##"{"type":"add_mark","tabId":1,"pageKey":"https://news.ycombinator.com/","kind":"arrow","color":"#f472b6","strokeWidth":4,"points":[[100,120],[280,220]]}"##,
            )
            .unwrap();
        assert_eq!(tid, 1);
        let snap = decode_snap(&frame);
        assert_eq!(snap.marks.len(), 1);
        assert_eq!(snap.marks[0].kind, MarkupKind::Arrow);
        assert_eq!(snap.marks[0].author_name, "Alice Smith");
        assert!(snap.chat.is_empty());

        // Add a Figma comment pin -> gets pinNumber=1 and mirrors into Tab Chat!
        let (_, frame) = hub
            .apply_action(
                &bob,
                None,
                1,
                r##"{"type":"add_mark","tabId":1,"pageKey":"https://news.ycombinator.com/","kind":"comment","color":"#fbbf24","points":[[420,310]],"text":"Check this headline!"}"##,
            )
            .unwrap();
        let snap = decode_snap(&frame);
        assert_eq!(snap.marks.len(), 2);
        let pin_id = snap.marks[1].id;
        assert_eq!(snap.marks[1].pin_number, Some(1));
        assert_eq!(snap.chat.len(), 1);
        assert_eq!(snap.chat[0].pin_mark_id, Some(pin_id));
        assert_eq!(snap.chat[0].pin_number, Some(1));

        // Reply & resolve the comment pin
        let (_, frame) = hub
            .apply_action(
                &alice,
                None,
                1,
                &format!(r#"{{"type":"reply_mark","tabId":1,"markId":{pin_id},"text":"Looks good!"}}"#),
            )
            .unwrap();
        let snap = decode_snap(&frame);
        assert_eq!(snap.marks[1].replies.len(), 1);
        assert_eq!(snap.marks[1].replies[0].text, "Looks good!");

        let (_, frame) = hub
            .apply_action(
                &alice,
                None,
                1,
                &format!(r#"{{"type":"resolve_mark","tabId":1,"markId":{pin_id},"resolved":true}}"#),
            )
            .unwrap();
        assert!(decode_snap(&frame).marks[1].resolved);

        // Send tab chat message & verify tab_link scoping enforces its own tab_id
        let (scoped_tid, frame) = hub
            .apply_action(
                &bob,
                Some(7),
                1,
                r#"{"type":"send_chat","tabId":1,"text":"Hey from tab 7"}"#,
            )
            .unwrap();
        assert_eq!(scoped_tid, 7);
        let snap7 = decode_snap(&frame);
        assert_eq!(snap7.tab_id, 7);
        assert_eq!(snap7.chat[0].text, "Hey from tab 7");

        // Clear own marks only on tab 1 -> removes Alice's arrow, keeps Bob's comment pin
        let (_, frame) = hub
            .apply_action(
                &alice,
                None,
                1,
                r#"{"type":"clear_marks","tabId":1,"pageKey":"https://news.ycombinator.com/","ownOnly":true}"#,
            )
            .unwrap();
        let snap = decode_snap(&frame);
        assert_eq!(snap.marks.len(), 1);
        assert_eq!(snap.marks[0].author_peer_id, 2);
    }

    #[test]
    fn geometry_computes_dimensions_arrow_vector_and_path_length() {
        let hub = CollabHub::new();
        let alice = peer(1, "Alice");

        // Rect drawn bottom-right to top-left (reversed points) -> positive width/height/area
        hub.apply_action(
            &alice,
            None,
            1,
            r##"{"type":"add_mark","tabId":1,"pageKey":"https://example.com/","kind":"rect","points":[[300,250],[100,150]]}"##,
        )
        .unwrap();
        // Arrow pointing right-down
        hub.apply_action(
            &alice,
            None,
            1,
            r##"{"type":"add_mark","tabId":1,"pageKey":"https://example.com/","kind":"arrow","points":[[10,20],[110,120]]}"##,
        )
        .unwrap();
        // Pen L-shape: (0,0) -> (30,0) -> (30,40), path length = 70
        hub.apply_action(
            &alice,
            None,
            1,
            r##"{"type":"add_mark","tabId":1,"pageKey":"https://example.com/","kind":"pen","points":[[0,0],[30,0],[30,40]]}"##,
        )
        .unwrap();
        // Comment pin
        hub.apply_action(
            &alice,
            None,
            1,
            r##"{"type":"add_mark","tabId":1,"pageKey":"https://example.com/","kind":"comment","points":[[50,75]],"text":"Note"}"##,
        )
        .unwrap();

        let snap = hub.snapshot_for_tab(1);
        assert_eq!(snap.marks.len(), 4);

        let rect_g = snap.marks[0].geometry();
        assert_eq!(rect_g.bounds.x, 100.0);
        assert_eq!(rect_g.bounds.y, 150.0);
        assert_eq!(rect_g.bounds.width, 200.0);
        assert_eq!(rect_g.bounds.height, 100.0);
        assert_eq!(rect_g.bounds.area, 20000.0);
        assert_eq!(rect_g.bounds.center_x, 200.0);
        assert_eq!(rect_g.bounds.center_y, 200.0);
        assert!(rect_g.arrow.is_none());

        let arrow_g = snap.marks[1].geometry();
        let arrow = arrow_g.arrow.expect("arrow geometry");
        assert_eq!(arrow.start, Point2D { x: 10.0, y: 20.0 });
        assert_eq!(arrow.tip, Point2D { x: 110.0, y: 120.0 });
        assert_eq!(arrow.dx, 100.0);
        assert_eq!(arrow.dy, 100.0);
        assert_eq!(arrow.direction, "down-right");
        assert!((arrow.angle_deg - 45.0).abs() < 0.2);

        let pen_g = snap.marks[2].geometry();
        assert_eq!(pen_g.bounds.width, 30.0);
        assert_eq!(pen_g.bounds.height, 40.0);
        assert_eq!(pen_g.path_length, Some(70.0));

        let comment_g = snap.marks[3].geometry();
        assert_eq!(comment_g.point, Some(Point2D { x: 50.0, y: 75.0 }));

        assert_eq!(
            page_key_from_url("https://news.ycombinator.com/news?p=2#top"),
            "https://news.ycombinator.com/news?p=2"
        );
    }
}
