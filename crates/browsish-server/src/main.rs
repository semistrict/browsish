use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::Router;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as AxumPath, State};
use axum::http::{StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::get;
use bvs_producer_chromium::ChromiumSession;
use bvs_producer_synth::SyntheticProducer;
use bvs_proto::{
    ClientMessage, ServerMessage, decode_client_message, encode_server_message,
};
use clap::Parser;
use futures_util::{SinkExt, StreamExt};
use tokio::sync::mpsc;
use tower_http::cors::CorsLayer;
use tower_http::services::ServeDir;
use tracing_subscriber::EnvFilter;

#[derive(Debug, Parser)]
#[command(name = "browsish-server", about = "browsish BVS vector-stream session server")]
struct Args {
    /// Address to listen on.
    #[arg(long, default_value = "127.0.0.1:4747")]
    listen: SocketAddr,

    /// Optional directory containing built web client assets (e.g. client/dist).
    #[arg(long)]
    client_dir: Option<PathBuf>,

    /// Path to patched `headless_shell` binary (when omitted, runs the synthetic BVS producer).
    #[arg(long)]
    chromium_bin: Option<PathBuf>,

    /// Initial URL opened when launching Chromium.
    #[arg(long, default_value = "https://news.ycombinator.com")]
    start_url: String,
}

#[derive(Clone)]
struct AppState {
    chromium_bin: Option<PathBuf>,
    start_url: String,
    sessions: Arc<Mutex<HashMap<String, Arc<ChromiumSession>>>>,
    latest_session: Arc<Mutex<Option<String>>>,
}

/// Tracks which content-addressed resources a connected client already holds in cache.
#[derive(Default)]
struct ClientCache {
    fonts: HashSet<u64>,
    images: HashSet<u64>,
    /// Maps `display_list_id -> payload_hash` so mutable layers update in-place while identical ones skip.
    display_lists: HashMap<u64, u64>,
}

impl ClientCache {
    fn should_send(&mut self, msg: &ServerMessage, wire_bytes: &[u8]) -> bool {
        match msg {
            ServerMessage::DefineFont { font_id, .. } => self.fonts.insert(*font_id),
            ServerMessage::DefineImage { image_id, .. } => self.images.insert(*image_id),
            ServerMessage::DefineDisplayList {
                display_list_id, ..
            } => {
                let hash = bvs_proto::content_id(wire_bytes);
                let prev = self.display_lists.insert(*display_list_id, hash);
                prev != Some(hash)
            }
            ServerMessage::EvictResources {
                fonts,
                images,
                display_lists,
            } => {
                for id in fonts {
                    self.fonts.remove(id);
                }
                for id in images {
                    self.images.remove(id);
                }
                for id in display_lists {
                    self.display_lists.remove(id);
                }
                true
            }
            _ => true,
        }
    }
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let args = Args::parse();
    let state = Arc::new(AppState {
        chromium_bin: args.chromium_bin,
        start_url: args.start_url,
        sessions: Arc::new(Mutex::new(HashMap::new())),
        latest_session: Arc::new(Mutex::new(None)),
    });

    if let Some(bin) = &state.chromium_bin {
        tracing::info!(bin = %bin.display(), start_url = %state.start_url, "producer mode: patched Chromium");
    } else {
        tracing::info!("producer mode: synthetic BVS producer");
    }

    let mut app = Router::new()
        .route("/healthz", get(|| async { "ok\n" }))
        .route("/ws", get(ws_handler))
        .route("/api/reference.png", get(latest_reference_png))
        .route("/api/sessions/{id}/reference.png", get(session_reference_png))
        .with_state(state)
        .layer(CorsLayer::permissive());

    if let Some(dir) = &args.client_dir {
        tracing::info!(path = %dir.display(), "serving web client assets");
        app = app.fallback_service(ServeDir::new(dir));
    }

    let listener = tokio::net::TcpListener::bind(args.listen)
        .await
        .expect("failed to bind listen address");
    tracing::info!(addr = %args.listen, "browsish-server listening");

    axum::serve(listener, app).await.expect("server error");
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_socket(socket, state))
}

async fn latest_reference_png(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let session = {
        let latest = state.latest_session.lock().unwrap().clone();
        let sessions = state.sessions.lock().unwrap();
        latest.and_then(|id| sessions.get(&id).cloned())
    };
    render_reference_png(session).await
}

async fn session_reference_png(
    AxumPath(id): AxumPath<String>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let session = state.sessions.lock().unwrap().get(&id).cloned();
    render_reference_png(session).await
}

async fn render_reference_png(session: Option<Arc<ChromiumSession>>) -> impl IntoResponse {
    let Some(session) = session else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::CONTENT_TYPE, "text/plain")],
            b"no active Chromium session".to_vec(),
        );
    };
    match session.capture_reference_png().await {
        Ok(png) => (StatusCode::OK, [(header::CONTENT_TYPE, "image/png")], png),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            [(header::CONTENT_TYPE, "text/plain")],
            format!("reference capture failed: {err}").into_bytes(),
        ),
    }
}

async fn send_batch(
    tx: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    cache: &mut ClientCache,
    msgs: Vec<ServerMessage>,
) -> Result<(), axum::Error> {
    for msg in msgs {
        let bytes = encode_server_message(&msg);
        if !cache.should_send(&msg, &bytes) {
            continue;
        }
        tx.send(Message::Binary(bytes.into())).await?;
    }
    Ok(())
}

async fn handle_socket(socket: WebSocket, state: Arc<AppState>) {
    let session_id = format!(
        "sess-{:x}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros()
    );
    tracing::info!(%session_id, "client connected");

    if let Some(chromium_bin) = state.chromium_bin.clone() {
        handle_chromium_socket(
            socket,
            &session_id,
            chromium_bin,
            state.start_url.clone(),
            Arc::clone(&state),
        )
        .await;
    } else {
        handle_synthetic_socket(socket, &session_id).await;
    }

    tracing::info!(%session_id, "client disconnected");
}

async fn handle_chromium_socket(
    socket: WebSocket,
    session_id: &str,
    chromium_bin: PathBuf,
    start_url: String,
    state: Arc<AppState>,
) {
    let (mut tx, mut rx) = socket.split();
    let hello_ack = ServerMessage::HelloAck {
        session_id: session_id.to_owned(),
        server_time_us: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros() as u64,
        capabilities: 0,
    };
    if tx
        .send(Message::Binary(encode_server_message(&hello_ack).into()))
        .await
        .is_err()
    {
        return;
    }

    let (out_tx, mut out_rx) = mpsc::channel::<Vec<u8>>(256);
    let mut session: Option<Arc<ChromiumSession>> = None;

    loop {
        tokio::select! {
            Some(frame) = out_rx.recv() => {
                if tx.send(Message::Binary(frame.into())).await.is_err() {
                    break;
                }
            }
            incoming = rx.next() => {
                let Some(Ok(frame)) = incoming else {
                    break;
                };
                match frame {
                    Message::Binary(data) => match decode_client_message(&data) {
                        Ok(msg) => {
                            if session.is_none()
                                && let ClientMessage::ClientHello { viewport_w, viewport_h, dpr, .. } = &msg
                            {
                                match ChromiumSession::spawn(
                                    &chromium_bin,
                                    session_id,
                                    &start_url,
                                    *viewport_w,
                                    *viewport_h,
                                    *dpr,
                                    out_tx.clone(),
                                ).await {
                                    Ok(s) => {
                                        let arc = Arc::new(s);
                                        state
                                            .sessions
                                            .lock()
                                            .unwrap()
                                            .insert(session_id.to_owned(), Arc::clone(&arc));
                                        *state.latest_session.lock().unwrap() =
                                            Some(session_id.to_owned());
                                        session = Some(arc);
                                    }
                                    Err(err) => {
                                        tracing::error!(%session_id, %err, "failed to launch Chromium session");
                                        break;
                                    }
                                }
                            } else if let Some(s) = &session {
                                s.handle_client_message(msg);
                            }
                        }
                        Err(err) => {
                            tracing::warn!(%session_id, %err, "invalid BVS client message");
                        }
                    },
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        }
    }

    state.sessions.lock().unwrap().remove(session_id);
    let mut latest = state.latest_session.lock().unwrap();
    if latest.as_deref() == Some(session_id) {
        *latest = state.sessions.lock().unwrap().keys().next().cloned();
    }
}

async fn handle_synthetic_socket(socket: WebSocket, session_id: &str) {
    let (mut tx, mut rx) = socket.split();
    let mut cache = ClientCache::default();
    let mut producer = SyntheticProducer::new(1280.0, 800.0, 2.0);
    let mut initialized = false;

    let hello_ack = ServerMessage::HelloAck {
        session_id: session_id.to_owned(),
        server_time_us: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros() as u64,
        capabilities: 0,
    };
    if send_batch(&mut tx, &mut cache, vec![hello_ack])
        .await
        .is_err()
    {
        return;
    }

    let mut tick_interval = tokio::time::interval(Duration::from_millis(100));
    tick_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            _ = tick_interval.tick(), if initialized => {
                let batch = producer.tick();
                if send_batch(&mut tx, &mut cache, batch).await.is_err() {
                    break;
                }
            }
            incoming = rx.next() => {
                let Some(Ok(frame)) = incoming else {
                    break;
                };
                match frame {
                    Message::Binary(data) => match decode_client_message(&data) {
                        Ok(msg) => {
                            let out = match msg {
                                ClientMessage::ClientHello { viewport_w, viewport_h, dpr, client_name } => {
                                    tracing::info!(%session_id, %client_name, viewport_w, viewport_h, dpr, "client hello");
                                    producer = SyntheticProducer::new(viewport_w, viewport_h, dpr);
                                    initialized = true;
                                    producer.initial_sync()
                                }
                                ClientMessage::ViewportResize { viewport_w, viewport_h, dpr } => {
                                    producer.resize(viewport_w, viewport_h, dpr)
                                }
                                ClientMessage::Navigate { url } => producer.navigate(&url),
                                ClientMessage::PointerEvent { seq, kind, button, x, y, .. } => {
                                    producer.handle_pointer(seq, kind, button, x, y)
                                }
                                ClientMessage::ScrollEvent { seq, scroll_id, delta_y, predicted_y, .. } => {
                                    producer.handle_scroll(seq, scroll_id, delta_y, predicted_y)
                                }
                                ClientMessage::KeyEvent { seq, kind, key, text, .. } => {
                                    producer.handle_key(seq, kind, &key, &text)
                                }
                                ClientMessage::NavAction { action } => producer.nav_action(action),
                                ClientMessage::ClipboardPaste { text } => {
                                    producer.handle_key(0, bvs_proto::KeyKind::Down, "", &text)
                                }
                            };
                            if send_batch(&mut tx, &mut cache, out).await.is_err() {
                                break;
                            }
                        }
                        Err(err) => {
                            tracing::warn!(%session_id, %err, "invalid BVS client message");
                        }
                    },
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        }
    }
}
