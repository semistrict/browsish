use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use bvs_proto::{
    MSG_ACCESSIBILITY_TREE, MSG_AUDIO_CHUNK, MSG_CLIPBOARD_COPY, MSG_CONFIGURE_EXTERNAL_VIDEO,
    MSG_CONTEXT_MENU, MSG_CURSOR_REGIONS, MSG_DEFINE_IMAGE, MSG_DOWNLOAD_READY,
    MSG_EVICT_RESOURCES, MSG_FILE_CHOOSER_OPENED, MSG_FIND_RESULT, MSG_PAGE_META,
    MSG_PRESENT_EXTERNAL_TEXTURE, MSG_SELECT_POPUP, MSG_TAB_LIST, MSG_UPDATE_EXTERNAL_TEXTURE,
};
use tokio::sync::mpsc;
use wtransport::{Endpoint, Identity, ServerConfig};

use crate::image_lane::{evict_images, split_eviction};
use crate::{AppState, check_wt_origin_and_auth, drive_session};

#[derive(Clone, Debug)]
pub struct WtInfo {
    pub port: u16,
    /// Present when using an ephemeral self-signed 14-day ECDSA certificate so browser clients
    /// can pin it via `WebTransport({ serverCertificateHashes })`. `None` for CA-signed PEM certs.
    pub cert_hash_base64: Option<String>,
}

pub struct WtListener {
    pub endpoint: Endpoint<wtransport::endpoint::endpoint_side::Server>,
    pub info: WtInfo,
}

pub async fn bind_webtransport(
    listen: SocketAddr,
    cert_path: Option<PathBuf>,
    key_path: Option<PathBuf>,
    extra_sans: &[String],
) -> Result<WtListener, Box<dyn std::error::Error + Send + Sync>> {
    let (identity, cert_hash_base64) = match (cert_path, key_path) {
        (Some(cert), Some(key)) => {
            let id = Identity::load_pemfiles(&cert, &key).await?;
            tracing::info!(cert = %cert.display(), "loaded CA-signed PEM certificate for WebTransport");
            (id, None)
        }
        _ => {
            let mut sans = vec![
                "localhost".to_owned(),
                "127.0.0.1".to_owned(),
                "::1".to_owned(),
            ];
            for s in extra_sans {
                if !s.is_empty() && !sans.contains(s) {
                    sans.push(s.clone());
                }
            }
            let san_refs: Vec<&str> = sans.iter().map(String::as_str).collect();
            let id = Identity::self_signed(&san_refs)?;
            let hash_bytes = id.certificate_chain().as_slice()[0].hash();
            let hash_b64 = base64::engine::general_purpose::STANDARD.encode(hash_bytes.as_ref());
            tracing::info!(
                sans = ?sans,
                cert_sha256_b64 = %hash_b64,
                "generated ephemeral 14-day self-signed ECDSA certificate for WebTransport"
            );
            (id, Some(hash_b64))
        }
    };

    let config = ServerConfig::builder()
        .with_bind_address(listen)
        .with_identity(identity)
        .build();
    let endpoint = Endpoint::server(config)?;
    let bound_port = endpoint.local_addr()?.port();
    Ok(WtListener {
        endpoint,
        info: WtInfo {
            port: bound_port,
            cert_hash_base64,
        },
    })
}

pub async fn serve_webtransport(listener: WtListener, state: Arc<AppState>) {
    tracing::info!(
        port = listener.info.port,
        "browsish WebTransport (HTTP/3 QUIC) listening"
    );
    loop {
        let incoming = listener.endpoint.accept().await;
        let state_c = Arc::clone(&state);
        tokio::spawn(async move {
            if let Err(err) = handle_wt_incoming(incoming, state_c).await {
                tracing::debug!(%err, "WebTransport session ended");
            }
        });
    }
}

async fn handle_wt_incoming(
    incoming: wtransport::endpoint::IncomingSession,
    state: Arc<AppState>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let session_req = incoming.await?;
    let authority = session_req.authority().to_owned();
    let path = session_req.path().to_owned();
    let origin = session_req.origin().map(str::to_owned);
    let auth_header = session_req
        .headers()
        .get("authorization")
        .cloned();
    if let Err(reason) = check_wt_origin_and_auth(
        &state,
        origin.as_deref(),
        &authority,
        &path,
        auth_header.as_deref(),
    ) {
        tracing::warn!(%authority, %path, ?origin, %reason, "rejected WebTransport session");
        session_req.forbidden().await;
        return Ok(());
    }
    let conn = session_req.accept().await?;

    let session_id = format!(
        "wt-{:x}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros()
    );
    tracing::info!(%session_id, %authority, %path, "WebTransport client connected");

    // Client opens 1 bidirectional QUIC stream for ordered control + vector scene traffic.
    let (mut bi_send, mut bi_recv) = conn.accept_bi().await?;

    let (inbound_tx, inbound_rx) = mpsc::channel::<Vec<u8>>(256);
    let (outbound_tx, mut outbound_rx) = mpsc::channel::<Vec<u8>>(crate::VIEWER_QUEUE);

    let sid_clone = session_id.clone();
    let driver = tokio::spawn(async move {
        drive_session(&sid_clone, inbound_rx, outbound_tx, state).await;
    });

    // Reader task: reads length-prefixed (`u32 LE` + payload) BVS ClientMessage frames.
    let reader = tokio::spawn(async move {
        let mut len_buf = [0u8; 4];
        loop {
            if bi_recv.read_exact(&mut len_buf).await.is_err() {
                break;
            }
            let len = u32::from_le_bytes(len_buf) as usize;
            if len == 0 || len > 16 * 1024 * 1024 {
                break;
            }
            let mut data = vec![0u8; len];
            if bi_recv.read_exact(&mut data).await.is_err() {
                break;
            }
            if inbound_tx.send(data).await.is_err() {
                break;
            }
        }
    });

    // Dedicated persistent QUIC stream writer tasks so each traffic class is strictly FIFO
    // within its lane and never head-of-line blocks or stalls another lane on flow-control credit:
    // - `bi_send` (vector): HelloAck, DefineFont, DefineDisplayList, EvictResources, SceneFrame
    // - `control_uni`: TabList, PageMeta, CursorRegions, ContextMenu, ClipboardCopy, FindResult, SelectPopup, FileChooser, DownloadReady
    // - `media_uni`: UpdateExternalTexture (VP8 GOPs stay strictly ordered), AudioChunk
    // - `image_uni`: DefineImage and the EvictResources of images (progressive raster streaming)
    // - `a11y_uni`: AccessibilityTree (strictly ordered across tab switches)
    let spawn_uni_lane = |conn_c: wtransport::Connection, capacity| -> (
        mpsc::Sender<Vec<u8>>,
        tokio::task::JoinHandle<()>,
    ) {
        let (tx, mut rx) = mpsc::channel::<Vec<u8>>(capacity);
        let handle = tokio::spawn(async move {
            let Ok(opening) = conn_c.open_uni().await else {
                return;
            };
            let Ok(mut uni) = opening.await else {
                return;
            };
            while let Some(frame) = rx.recv().await {
                let len_hdr = (frame.len() as u32).to_le_bytes();
                if uni.write_all(&len_hdr).await.is_err() || uni.write_all(&frame).await.is_err() {
                    break;
                }
            }
            let _ = uni.finish().await;
        });
        (tx, handle)
    };

    let (bi_tx, mut bi_rx) = mpsc::channel::<Vec<u8>>(256);
    let bi_writer = tokio::spawn(async move {
        while let Some(frame) = bi_rx.recv().await {
            let len_hdr = (frame.len() as u32).to_le_bytes();
            if bi_send.write_all(&len_hdr).await.is_err()
                || bi_send.write_all(&frame).await.is_err()
            {
                break;
            }
        }
    });

    let (ctrl_tx, ctrl_writer) = spawn_uni_lane(conn.clone(), 256);
    let (media_tx, media_writer) = spawn_uni_lane(conn.clone(), crate::VIEWER_QUEUE);
    let (image_tx, image_writer) = spawn_uni_lane(conn.clone(), 256);
    let (a11y_tx, a11y_writer) = spawn_uni_lane(conn.clone(), 256);

    // Bounded router loop: routes every frame to its lane channel with backpressure
    // on critical lanes and drop-on-full on ephemeral media/a11y lanes.
    while let Some(frame) = outbound_rx.recv().await {
        let msg_type = frame.get(3).copied().unwrap_or(0);
        let routed = match msg_type {
            MSG_TAB_LIST
            | MSG_PAGE_META
            | MSG_CURSOR_REGIONS
            | MSG_CONTEXT_MENU
            | MSG_CLIPBOARD_COPY
            | MSG_FIND_RESULT
            | MSG_SELECT_POPUP
            | MSG_FILE_CHOOSER_OPENED
            | MSG_DOWNLOAD_READY => match ctrl_tx.try_send(frame) {
                Ok(()) => true,
                Err(mpsc::error::TrySendError::Full(f)) => bi_tx.send(f).await.is_ok(),
                Err(mpsc::error::TrySendError::Closed(f)) => bi_tx.send(f).await.is_ok(),
            },
            MSG_UPDATE_EXTERNAL_TEXTURE
            | MSG_AUDIO_CHUNK
            | MSG_CONFIGURE_EXTERNAL_VIDEO
            | MSG_PRESENT_EXTERNAL_TEXTURE => {
                let _ = media_tx.try_send(frame);
                !media_tx.is_closed()
            }
            MSG_DEFINE_IMAGE => image_tx.send(frame).await.is_ok(),
            // Images are evicted on the lane that defines them, so that the two keep their order.
            MSG_EVICT_RESOURCES => {
                let (rest, images) = split_eviction(frame);
                (images.is_empty() || image_tx.send(evict_images(images)).await.is_ok())
                    && match rest {
                        Some(rest) => bi_tx.send(rest).await.is_ok(),
                        None => true,
                    }
            }
            MSG_ACCESSIBILITY_TREE => {
                let _ = a11y_tx.try_send(frame);
                !a11y_tx.is_closed()
            }
            _ => bi_tx.send(frame).await.is_ok(),
        };
        if !routed && bi_tx.is_closed() {
            break;
        }
    }

    drop((bi_tx, ctrl_tx, media_tx, image_tx, a11y_tx));
    reader.abort();
    driver.abort();
    bi_writer.abort();
    ctrl_writer.abort();
    media_writer.abort();
    image_writer.abort();
    a11y_writer.abort();
    tracing::info!(%session_id, "WebTransport client disconnected");
    Ok(())
}
