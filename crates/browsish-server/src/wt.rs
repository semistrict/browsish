use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use bvs_proto::{
    MSG_ACCESSIBILITY_TREE, MSG_AUDIO_CHUNK, MSG_CLIPBOARD_COPY, MSG_CURSOR_REGIONS,
    MSG_DEFINE_IMAGE, MSG_DOWNLOAD_READY, MSG_FILE_CHOOSER_OPENED, MSG_FIND_RESULT, MSG_PAGE_META,
    MSG_SELECT_POPUP, MSG_TAB_LIST, MSG_UPDATE_EXTERNAL_TEXTURE,
};
use tokio::sync::mpsc;
use wtransport::{Endpoint, Identity, ServerConfig};

use crate::{AppState, drive_session};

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
    let (outbound_tx, mut outbound_rx) = mpsc::unbounded_channel::<Vec<u8>>();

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

    // Writer loop:
    // - Ordered vector/resource frames (`Define*`, `SceneFrame`) go on `bi_send`.
    // - Small UI/control frames (`TabList`, `PageMeta`, `CursorRegions`, etc.) go on a
    //   dedicated persistent `control_uni` QUIC stream so large images/DLs never HoL-block
    //   tab switching, new-tab creation, or cursor updates.
    // - Independent media + large background AXTree frames go on `open_uni()` QUIC streams.
    let mut control_uni = match conn.open_uni().await {
        Ok(opening) => opening.await.ok(),
        Err(_) => None,
    };

    while let Some(frame) = outbound_rx.recv().await {
        let msg_type = frame.get(3).copied().unwrap_or(0);
        if msg_type == MSG_UPDATE_EXTERNAL_TEXTURE
            || msg_type == MSG_AUDIO_CHUNK
            || msg_type == MSG_DEFINE_IMAGE
            || msg_type == MSG_ACCESSIBILITY_TREE
        {
            let conn_c = conn.clone();
            tokio::spawn(async move {
                if let Ok(opening) = conn_c.open_uni().await
                    && let Ok(mut uni) = opening.await
                {
                    let len_hdr = (frame.len() as u32).to_le_bytes();
                    if uni.write_all(&len_hdr).await.is_ok() && uni.write_all(&frame).await.is_ok()
                    {
                        let _ = uni.finish().await;
                    }
                }
            });
        } else if matches!(
            msg_type,
            MSG_TAB_LIST
                | MSG_PAGE_META
                | MSG_CURSOR_REGIONS
                | MSG_CLIPBOARD_COPY
                | MSG_FIND_RESULT
                | MSG_SELECT_POPUP
                | MSG_FILE_CHOOSER_OPENED
                | MSG_DOWNLOAD_READY
        ) && let Some(ctrl) = control_uni.as_mut()
        {
            let len_hdr = (frame.len() as u32).to_le_bytes();
            if ctrl.write_all(&len_hdr).await.is_err() || ctrl.write_all(&frame).await.is_err() {
                control_uni = None;
            }
        } else {
            let len_hdr = (frame.len() as u32).to_le_bytes();
            if bi_send.write_all(&len_hdr).await.is_err()
                || bi_send.write_all(&frame).await.is_err()
            {
                break;
            }
        }
    }

    reader.abort();
    driver.abort();
    tracing::info!(%session_id, "WebTransport client disconnected");
    Ok(())
}
