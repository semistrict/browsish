//! HTTP API for reading and interacting with multiplayer page markup,
//! threaded comment pins, tab chat, and live DOM elements underneath marks.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use axum::Router;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use bvs_producer_chromium::{ChromiumSession, DomInspectTarget};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::collab::{MarkupItem, MarkupKind, page_key_from_url};
use crate::multiplayer::{PeerIdentity, sanitize_display_name};
use crate::{
    AppState, broadcast_collab_for_tab, json_resp, viewer_avatar_from_headers,
    viewer_name_from_headers,
};

const AGENT_DEFAULT_COLOR: u32 = 0xffa7_8bfa; // violet (#a78bfa)

pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/collab", get(get_all_collab))
        .route("/api/tabs/{id}/collab", get(get_tab_collab))
        .route("/api/elements", get(inspect_active_tab_elements))
        .route("/api/tabs/{id}/elements", get(inspect_tab_elements))
        .route("/api/collab/action", post(post_active_collab_action))
        .route("/api/tabs/{id}/collab/action", post(post_tab_collab_action))
}

#[derive(Debug, Default, Deserialize)]
struct CollabQuery {
    tab_id: Option<u32>,
    include_elements: Option<bool>,
    include_resolved: Option<bool>,
    current_page_only: Option<bool>,
    kind: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct ElementsQuery {
    x: Option<f32>,
    y: Option<f32>,
    x2: Option<f32>,
    y2: Option<f32>,
    width: Option<f32>,
    height: Option<f32>,
    from_x: Option<f32>,
    from_y: Option<f32>,
    to_x: Option<f32>,
    to_y: Option<f32>,
    start_x: Option<f32>,
    start_y: Option<f32>,
    tip_x: Option<f32>,
    tip_y: Option<f32>,
}

fn parse_kind_filter(raw: Option<&str>) -> Option<HashSet<MarkupKind>> {
    let raw = raw?.trim();
    if raw.is_empty() || raw.eq_ignore_ascii_case("all") {
        return None;
    }
    let mut set = HashSet::new();
    for part in raw.split(',') {
        match part.trim().to_ascii_lowercase().as_str() {
            "pen" => {
                set.insert(MarkupKind::Pen);
            }
            "highlighter" => {
                set.insert(MarkupKind::Highlighter);
            }
            "arrow" => {
                set.insert(MarkupKind::Arrow);
            }
            "rect" | "rectangle" | "box" => {
                set.insert(MarkupKind::Rect);
            }
            "text" => {
                set.insert(MarkupKind::Text);
            }
            "comment" | "comments" | "pin" | "pins" => {
                set.insert(MarkupKind::Comment);
            }
            _ => {}
        }
    }
    if set.is_empty() { None } else { Some(set) }
}

fn target_for_mark(mark: &MarkupItem) -> Option<DomInspectTarget> {
    let id = mark.id.to_string();
    let geom = mark.geometry();
    match mark.kind {
        MarkupKind::Comment | MarkupKind::Text => {
            let &[x, y] = mark.points.first()?;
            Some(DomInspectTarget::Point { id, x, y })
        }
        MarkupKind::Arrow => {
            if mark.points.len() < 2 {
                return None;
            }
            let start = mark.points[0];
            let tip = *mark.points.last()?;
            Some(DomInspectTarget::Arrow {
                id,
                start_x: start[0],
                start_y: start[1],
                tip_x: tip[0],
                tip_y: tip[1],
            })
        }
        MarkupKind::Rect => {
            if mark.points.len() < 2 {
                return None;
            }
            Some(DomInspectTarget::Rect {
                id,
                min_x: geom.bounds.min_x,
                min_y: geom.bounds.min_y,
                max_x: geom.bounds.max_x,
                max_y: geom.bounds.max_y,
            })
        }
        MarkupKind::Pen | MarkupKind::Highlighter => {
            if mark.points.is_empty() {
                return None;
            }
            Some(DomInspectTarget::Stroke {
                id,
                points: mark.points.clone(),
                min_x: geom.bounds.min_x,
                min_y: geom.bounds.min_y,
                max_x: geom.bounds.max_x,
                max_y: geom.bounds.max_y,
            })
        }
    }
}

struct TabLookup {
    tab_id: u32,
    url: String,
    title: String,
    session: Option<Arc<ChromiumSession>>,
}

async fn build_tab_collab_payload(
    state: &AppState,
    lookup: &TabLookup,
    query: &CollabQuery,
    kind_filter: Option<&HashSet<MarkupKind>>,
) -> (Value, usize, usize, usize, usize) {
    let include_elements = query.include_elements.unwrap_or(true);
    let include_resolved = query.include_resolved.unwrap_or(true);
    let current_page_only = query.current_page_only.unwrap_or(false);

    let snap = state.collab.snapshot_for_tab(lookup.tab_id);
    let current_page_key = page_key_from_url(&lookup.url);

    let filtered_marks: Vec<MarkupItem> = snap
        .marks
        .into_iter()
        .filter(|m| {
            if !include_resolved && m.resolved {
                return false;
            }
            if current_page_only && !m.matches_page(&current_page_key) {
                return false;
            }
            if let Some(allowed) = kind_filter
                && !allowed.contains(&m.kind)
            {
                return false;
            }
            true
        })
        .collect();

    let mut page_info: Option<Value> = None;
    let mut inspect_results: HashMap<String, Value> = HashMap::new();
    let mut inspect_error: Option<String> = None;

    if include_elements && let Some(session) = &lookup.session {
        let targets: Vec<DomInspectTarget> = filtered_marks
            .iter()
            .filter(|m| m.matches_page(&current_page_key))
            .filter_map(target_for_mark)
            .collect();
        if !targets.is_empty() {
            match session.inspect_dom_targets(&targets).await {
                Ok(batch) => {
                    page_info = Some(json!({
                        "url": batch.get("pageUrl").cloned().unwrap_or(Value::Null),
                        "scrollX": batch.get("scrollX").cloned().unwrap_or(Value::Null),
                        "scrollY": batch.get("scrollY").cloned().unwrap_or(Value::Null),
                        "viewportWidth": batch.get("viewportWidth").cloned().unwrap_or(Value::Null),
                        "viewportHeight": batch.get("viewportHeight").cloned().unwrap_or(Value::Null),
                        "documentWidth": batch.get("documentWidth").cloned().unwrap_or(Value::Null),
                        "documentHeight": batch.get("documentHeight").cloned().unwrap_or(Value::Null),
                    }));
                    if let Some(map) = batch.get("results").and_then(Value::as_object) {
                        for (k, v) in map {
                            inspect_results.insert(k.clone(), v.clone());
                        }
                    }
                }
                Err(err) => {
                    tracing::debug!(tab_id = lookup.tab_id, %err, "collab DOM inspection failed");
                    inspect_error = Some(err.to_string());
                }
            }
        }
    }

    let mut total_comments = 0usize;
    let mut unresolved_comments = 0usize;
    let mut marks_out = Vec::with_capacity(filtered_marks.len());

    for mark in &filtered_marks {
        if mark.kind == MarkupKind::Comment {
            total_comments += 1;
            if !mark.resolved {
                unresolved_comments += 1;
            }
        }
        let on_current_page = mark.matches_page(&current_page_key);
        let geometry = mark.geometry();
        let mut obj = serde_json::to_value(mark)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        obj.insert("onCurrentPage".into(), json!(on_current_page));
        obj.insert("geometry".into(), json!(geometry));
        if let Some(underneath) = inspect_results.remove(&mark.id.to_string()) {
            obj.insert("underneath".into(), underneath);
        }
        marks_out.push(Value::Object(obj));
    }

    let total_marks = marks_out.len();
    let total_chat = snap.chat.len();

    let mut tab_obj = Map::new();
    tab_obj.insert("tabId".into(), json!(lookup.tab_id));
    tab_obj.insert("title".into(), json!(lookup.title));
    tab_obj.insert("url".into(), json!(lookup.url));
    tab_obj.insert("pageKey".into(), json!(current_page_key));
    if let Some(p) = page_info {
        tab_obj.insert("page".into(), p);
    }
    if let Some(err) = inspect_error {
        tab_obj.insert("elementInspectError".into(), json!(err));
    }
    tab_obj.insert("marks".into(), Value::Array(marks_out));
    tab_obj.insert("chat".into(), json!(snap.chat));
    tab_obj.insert("typingPeers".into(), json!(snap.typing_peers));

    (
        Value::Object(tab_obj),
        total_marks,
        total_comments,
        unresolved_comments,
        total_chat,
    )
}

fn collect_tab_lookups(state: &AppState, filter_tab_id: Option<u32>) -> (u32, Vec<TabLookup>) {
    let (active_tab_id, mut open_tabs): (u32, HashMap<u32, TabLookup>) = {
        let pool = state.tab_pool.lock().unwrap();
        let map = pool
            .tabs
            .iter()
            .map(|t| {
                let meta = t.session.meta_snapshot();
                (
                    t.tab_id,
                    TabLookup {
                        tab_id: t.tab_id,
                        url: meta.url,
                        title: meta.title,
                        session: Some(Arc::clone(&t.session)),
                    },
                )
            })
            .collect();
        (pool.active_tab_id, map)
    };

    let mut ids = BTreeSet::new();
    if let Some(tid) = filter_tab_id {
        ids.insert(tid);
    } else {
        for &tid in open_tabs.keys() {
            ids.insert(tid);
        }
        for tid in state.collab.tab_ids_with_collab() {
            ids.insert(tid);
        }
    }

    let mut lookups = Vec::with_capacity(ids.len());
    for tid in ids {
        if let Some(found) = open_tabs.remove(&tid) {
            lookups.push(found);
        } else {
            lookups.push(TabLookup {
                tab_id: tid,
                url: String::new(),
                title: String::new(),
                session: None,
            });
        }
    }
    (active_tab_id, lookups)
}

async fn get_all_collab(
    State(state): State<Arc<AppState>>,
    Query(query): Query<CollabQuery>,
) -> Response {
    let kind_filter = parse_kind_filter(query.kind.as_deref());
    let (active_tab_id, lookups) = collect_tab_lookups(&state, query.tab_id);

    let mut tabs_out = Vec::with_capacity(lookups.len());
    let mut total_marks = 0usize;
    let mut total_comments = 0usize;
    let mut unresolved_comments = 0usize;
    let mut total_chat = 0usize;

    for lookup in &lookups {
        let (tab_val, marks, comments, unresolved, chat) =
            build_tab_collab_payload(&state, lookup, &query, kind_filter.as_ref()).await;
        total_marks += marks;
        total_comments += comments;
        unresolved_comments += unresolved;
        total_chat += chat;
        tabs_out.push(tab_val);
    }

    json_resp(
        StatusCode::OK,
        json!({
            "activeTabId": active_tab_id,
            "tabs": tabs_out,
            "summary": {
                "totalMarks": total_marks,
                "totalComments": total_comments,
                "unresolvedComments": unresolved_comments,
                "totalChatMessages": total_chat,
            }
        }),
    )
    .into_response()
}

async fn get_tab_collab(
    AxumPath(id): AxumPath<u32>,
    State(state): State<Arc<AppState>>,
    Query(query): Query<CollabQuery>,
) -> Response {
    let kind_filter = parse_kind_filter(query.kind.as_deref());
    let (active_tab_id, mut lookups) = collect_tab_lookups(&state, Some(id));
    let Some(lookup) = lookups.pop() else {
        return json_resp(StatusCode::NOT_FOUND, json!({ "error": "tab not found" })).into_response();
    };
    let (mut tab_val, total_marks, total_comments, unresolved_comments, total_chat) =
        build_tab_collab_payload(&state, &lookup, &query, kind_filter.as_ref()).await;
    if let Some(obj) = tab_val.as_object_mut() {
        obj.insert("activeTabId".into(), json!(active_tab_id));
        obj.insert(
            "summary".into(),
            json!({
                "totalMarks": total_marks,
                "totalComments": total_comments,
                "unresolvedComments": unresolved_comments,
                "totalChatMessages": total_chat,
            }),
        );
    }
    json_resp(StatusCode::OK, tab_val).into_response()
}

async fn inspect_active_tab_elements(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ElementsQuery>,
) -> Response {
    let active_tab_id = state.tab_pool.lock().unwrap().active_tab_id;
    if active_tab_id == 0 {
        return json_resp(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "error": "no active Chromium tab" }),
        )
        .into_response();
    }
    inspect_elements_for_tab(state, active_tab_id, query).await
}

async fn inspect_tab_elements(
    AxumPath(id): AxumPath<u32>,
    State(state): State<Arc<AppState>>,
    Query(query): Query<ElementsQuery>,
) -> Response {
    inspect_elements_for_tab(state, id, query).await
}

async fn inspect_elements_for_tab(
    state: Arc<AppState>,
    tab_id: u32,
    query: ElementsQuery,
) -> Response {
    let session = state.tab_pool.lock().unwrap().session_by_id(tab_id);
    let Some(session) = session else {
        return json_resp(
            StatusCode::NOT_FOUND,
            json!({ "error": format!("tab {tab_id} not found") }),
        )
        .into_response();
    };

    let target = if let (Some(sx), Some(sy), Some(tx), Some(ty)) = (
        query.from_x.or(query.start_x),
        query.from_y.or(query.start_y),
        query.to_x.or(query.tip_x),
        query.to_y.or(query.tip_y),
    ) {
        if ![sx, sy, tx, ty].iter().all(|v| v.is_finite()) {
            return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "coordinates must be finite numbers" })).into_response();
        }
        DomInspectTarget::Arrow {
            id: "q".into(),
            start_x: sx,
            start_y: sy,
            tip_x: tx,
            tip_y: ty,
        }
    } else if let (Some(x), Some(y)) = (query.x, query.y) {
        if !x.is_finite() || !y.is_finite() {
            return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "x and y must be finite numbers" })).into_response();
        }
        let x2_opt = query.x2.or_else(|| query.width.map(|w| x + w));
        let y2_opt = query.y2.or_else(|| query.height.map(|h| y + h));
        if let (Some(x2), Some(y2)) = (x2_opt, y2_opt) {
            if !x2.is_finite() || !y2.is_finite() {
                return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "rectangle dimensions must be finite numbers" })).into_response();
            }
            DomInspectTarget::Rect {
                id: "q".into(),
                min_x: x.min(x2),
                min_y: y.min(y2),
                max_x: x.max(x2),
                max_y: y.max(y2),
            }
        } else {
            DomInspectTarget::Point { id: "q".into(), x, y }
        }
    } else {
        return json_resp(
            StatusCode::BAD_REQUEST,
            json!({
                "error": "specify ?x=&y= (point), ?x=&y=&x2=&y2= or ?x=&y=&width=&height= (rect), or ?from_x=&from_y=&to_x=&to_y= (arrow)"
            }),
        )
        .into_response();
    };

    let meta = session.meta_snapshot();
    match session.inspect_dom_targets(&[target]).await {
        Ok(batch) => {
            let underneath = batch
                .pointer("/results/q")
                .cloned()
                .unwrap_or(Value::Null);
            json_resp(
                StatusCode::OK,
                json!({
                    "tabId": tab_id,
                    "title": meta.title,
                    "url": meta.url,
                    "pageKey": page_key_from_url(&meta.url),
                    "page": {
                        "url": batch.get("pageUrl").cloned().unwrap_or(Value::Null),
                        "scrollX": batch.get("scrollX").cloned().unwrap_or(Value::Null),
                        "scrollY": batch.get("scrollY").cloned().unwrap_or(Value::Null),
                        "viewportWidth": batch.get("viewportWidth").cloned().unwrap_or(Value::Null),
                        "viewportHeight": batch.get("viewportHeight").cloned().unwrap_or(Value::Null),
                        "documentWidth": batch.get("documentWidth").cloned().unwrap_or(Value::Null),
                        "documentHeight": batch.get("documentHeight").cloned().unwrap_or(Value::Null),
                    },
                    "underneath": underneath,
                }),
            )
            .into_response()
        }
        Err(err) => json_resp(
            StatusCode::BAD_GATEWAY,
            json!({ "error": err.to_string() }),
        )
        .into_response(),
    }
}

fn parse_argb_hex(raw: Option<&str>) -> u32 {
    let Some(s) = raw.map(str::trim) else {
        return AGENT_DEFAULT_COLOR;
    };
    let hex = s.strip_prefix('#').unwrap_or(s);
    if hex.len() == 6
        && let Ok(rgb) = u32::from_str_radix(hex, 16)
    {
        return 0xff00_0000 | rgb;
    }
    AGENT_DEFAULT_COLOR
}

async fn post_active_collab_action(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    apply_http_collab_action(state, None, headers, body).await
}

async fn post_tab_collab_action(
    AxumPath(id): AxumPath<u32>,
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    apply_http_collab_action(state, Some(id), headers, body).await
}

async fn apply_http_collab_action(
    state: Arc<AppState>,
    path_tab_id: Option<u32>,
    headers: HeaderMap,
    body: String,
) -> Response {
    let Ok(mut payload) = serde_json::from_str::<Value>(&body) else {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "invalid JSON body" }))
            .into_response();
    };
    let Some(obj) = payload.as_object_mut() else {
        return json_resp(
            StatusCode::BAD_REQUEST,
            json!({ "error": "body must be a JSON object" }),
        )
        .into_response();
    };

    let author_name = obj
        .get("authorName")
        .and_then(Value::as_str)
        .and_then(sanitize_display_name)
        .or_else(|| viewer_name_from_headers(&headers))
        .unwrap_or_else(|| "Agent".to_owned());
    let author_color = parse_argb_hex(obj.get("authorColor").and_then(Value::as_str));

    let active_tab_id = {
        let pool = state.tab_pool.lock().unwrap();
        if pool.active_tab_id != 0 {
            pool.active_tab_id
        } else {
            1
        }
    };
    let effective_tab_id = path_tab_id
        .or_else(|| obj.get("tabId").and_then(Value::as_u64).map(|n| n as u32))
        .filter(|&id| id != 0)
        .unwrap_or(active_tab_id);

    // If adding a mark without an explicit pageKey, auto-fill from the tab's live URL.
    if obj.get("type").and_then(Value::as_str) == Some("add_mark") {
        let missing_key = obj
            .get("pageKey")
            .and_then(Value::as_str)
            .map(str::trim)
            .is_none_or(str::is_empty);
        if missing_key {
            let url = state
                .tab_pool
                .lock()
                .unwrap()
                .session_by_id(effective_tab_id)
                .map(|s| s.meta_snapshot().url)
                .unwrap_or_default();
            let key = page_key_from_url(&url);
            if !key.is_empty() {
                obj.insert("pageKey".into(), json!(key));
            }
        }
    }

    let payload_json = match serde_json::to_string(&payload) {
        Ok(s) => s,
        Err(err) => {
            return json_resp(StatusCode::BAD_REQUEST, json!({ "error": err.to_string() }))
                .into_response();
        }
    };

    let author = PeerIdentity {
        peer_id: 0,
        seat: 255,
        color: author_color,
        name: author_name,
        avatar: viewer_avatar_from_headers(&headers),
    };

    let Some((tid, _)) =
        state
            .collab
            .apply_action(&author, path_tab_id, effective_tab_id, &payload_json)
    else {
        return json_resp(
            StatusCode::BAD_REQUEST,
            json!({ "error": "invalid or no-op collab action" }),
        )
        .into_response();
    };

    broadcast_collab_for_tab(&state, tid);
    let snap = state.collab.snapshot_for_tab(tid);
    json_resp(
        StatusCode::OK,
        json!({
            "ok": true,
            "tabId": tid,
            "snapshot": snap,
        }),
    )
    .into_response()
}
