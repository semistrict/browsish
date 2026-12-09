//! Chromium's frames of a tab around the moment a viewer pressed Report
//! (bvs-producer-chromium `reference_frames`, docs/RECORDING.md). The Worker's Durable Object
//! calls these on the viewer's behalf: `POST …/reference-frames` freezes them when Report is
//! pressed, and the report fetches them by the id it returns once it is sent.
//!
//!   POST /api[/tabs/{id}]/reference-frames                         → `{ "id": … }`
//!   GET  /api[/tabs/{id}]/reference-frames/{freeze}                → the frames (`chromium.brf`)
//!   GET  /api[/tabs/{id}]/reference-frames/{freeze}/reference.png  → Chromium's screenshot at the press
//!   GET  /api[/tabs/{id}]/reference-frame.jpg?width=N              → a small JPEG of the tab now
//!        (`X-Scene-Seq`: the scene viewers had been sent), which a viewer compares with what it
//!        drew (client/src/report/mismatch_watch.ts)

use std::sync::Arc;

use axum::Router;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use bvs_producer_chromium::{ChromiumSession, FrozenReferenceFrames};
use serde_json::json;

use crate::{AppState, json_resp};

pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/reference-frames", post(freeze_active))
        .route("/api/tabs/{id}/reference-frames", post(freeze_tab))
        .route("/api/reference-frames/{freeze}", get(frames_active))
        .route("/api/tabs/{id}/reference-frames/{freeze}", get(frames_tab))
        .route("/api/reference-frames/{freeze}/reference.png", get(png_active))
        .route("/api/tabs/{id}/reference-frames/{freeze}/reference.png", get(png_tab))
        .route("/api/reference-frame.jpg", get(now_active))
        .route("/api/tabs/{id}/reference-frame.jpg", get(now_tab))
}

#[derive(serde::Deserialize)]
struct NowQuery {
    width: Option<u32>,
}

/// The widest a frame taken on request may be: viewers compare tiny copies.
const MAX_NOW_WIDTH: u32 = 320;

async fn now(session: Option<Arc<ChromiumSession>>, query: NowQuery) -> Response {
    let Some(session) = session else { return no_tab() };
    let width = query.width.unwrap_or(160).clamp(16, MAX_NOW_WIDTH);
    match session.capture_reference_jpeg(width).await {
        Ok((seq, w, h, jpeg)) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "image/jpeg".to_owned()),
                (header::CACHE_CONTROL, "no-store".to_owned()),
                (header::HeaderName::from_static("x-scene-seq"), seq.to_string()),
                (header::HeaderName::from_static("x-frame-size"), format!("{w}x{h}")),
            ],
            jpeg,
        )
            .into_response(),
        Err(err) => json_resp(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": err.to_string() })),
    }
}

async fn now_active(State(state): State<Arc<AppState>>, Query(query): Query<NowQuery>) -> Response {
    now(active(&state), query).await
}

async fn now_tab(
    AxumPath(id): AxumPath<u32>,
    State(state): State<Arc<AppState>>,
    Query(query): Query<NowQuery>,
) -> Response {
    now(tab(&state, id), query).await
}

fn active(state: &AppState) -> Option<Arc<ChromiumSession>> {
    state.tab_pool.lock().unwrap().active_session().map(|(_, s)| s)
}

fn tab(state: &AppState, id: u32) -> Option<Arc<ChromiumSession>> {
    state.tab_pool.lock().unwrap().session_by_id(id)
}

fn no_tab() -> Response {
    json_resp(StatusCode::NOT_FOUND, json!({ "error": "no such tab" }))
}

async fn freeze(session: Option<Arc<ChromiumSession>>) -> Response {
    let Some(session) = session else { return no_tab() };
    match session.freeze_reference_frames().await {
        Some(id) => json_resp(StatusCode::OK, json!({ "id": id })),
        None => json_resp(
            StatusCode::CONFLICT,
            json!({ "error": "Chromium does not rasterize here (BROWSISH_ENABLE_RASTER is not 1)" }),
        ),
    }
}

async fn freeze_active(State(state): State<Arc<AppState>>) -> Response {
    freeze(active(&state)).await
}

async fn freeze_tab(AxumPath(id): AxumPath<u32>, State(state): State<Arc<AppState>>) -> Response {
    freeze(tab(&state, id)).await
}

/// The frozen set `freeze` once its capture is over: a report sent within seconds of the
/// press waits for it.
async fn settled(session: &ChromiumSession, freeze: &str) -> FrozenReferenceFrames {
    loop {
        match session.frozen_reference_frames(freeze) {
            FrozenReferenceFrames::Capturing(left) => tokio::time::sleep(left).await,
            done => return done,
        }
    }
}

fn unknown() -> Response {
    json_resp(
        StatusCode::NOT_FOUND,
        json!({ "error": "no such freeze: it expired, or the browser restarted" }),
    )
}

async fn frames(session: Option<Arc<ChromiumSession>>, freeze: String) -> Response {
    let Some(session) = session else { return no_tab() };
    match settled(&session, &freeze).await {
        FrozenReferenceFrames::Ready { frames, .. } => {
            (StatusCode::OK, [(header::CONTENT_TYPE, "application/octet-stream")], frames).into_response()
        }
        _ => unknown(),
    }
}

async fn png(session: Option<Arc<ChromiumSession>>, freeze: String) -> Response {
    let Some(session) = session else { return no_tab() };
    match settled(&session, &freeze).await {
        FrozenReferenceFrames::Ready { reference_png: Some(png), .. } => {
            (StatusCode::OK, [(header::CONTENT_TYPE, "image/png")], png).into_response()
        }
        FrozenReferenceFrames::Ready { reference_png: None, .. } => json_resp(
            StatusCode::NOT_FOUND,
            json!({ "error": "Chromium's screenshot failed when Report was pressed" }),
        ),
        _ => unknown(),
    }
}

async fn frames_active(AxumPath(freeze): AxumPath<String>, State(state): State<Arc<AppState>>) -> Response {
    frames(active(&state), freeze).await
}

async fn frames_tab(
    AxumPath((id, freeze)): AxumPath<(u32, String)>,
    State(state): State<Arc<AppState>>,
) -> Response {
    frames(tab(&state, id), freeze).await
}

async fn png_active(AxumPath(freeze): AxumPath<String>, State(state): State<Arc<AppState>>) -> Response {
    png(active(&state), freeze).await
}

async fn png_tab(
    AxumPath((id, freeze)): AxumPath<(u32, String)>,
    State(state): State<Arc<AppState>>,
) -> Response {
    png(tab(&state, id), freeze).await
}
