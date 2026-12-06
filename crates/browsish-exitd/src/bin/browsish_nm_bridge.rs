use std::path::Path;

use bvs_proto::bridge::{BridgeMsg, MAX_NM_PAYLOAD_BYTES};
use browsish_exitd::bridge::{read_framed_bridge_msg, write_framed_bridge_msg};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

fn resolve_host_name() -> String {
    if let Ok(env_host) = std::env::var("BROWSISH_NM_HOST") {
        let trimmed = env_host.trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    let arg0 = std::env::args().next().unwrap_or_default();
    Path::new(&arg0)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("browsish-nm-bridge")
        .to_owned()
}

fn resolve_origin() -> String {
    if let Ok(env_origin) = std::env::var("BROWSISH_NM_ORIGIN") {
        let trimmed = env_origin.trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    // Chrome passes the caller extension origin (`chrome-extension://<id>/`) as argv[1].
    std::env::args().nth(1).unwrap_or_default()
}

fn resolve_sock_path() -> String {
    std::env::var("BROWSISH_NM_SOCK")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "/run/browsish/nm.sock".to_owned())
}

async fn read_chrome_nm_message<R: tokio::io::AsyncRead + Unpin>(
    stdin: &mut R,
) -> std::io::Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    match stdin.read_exact(&mut len_buf).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err),
    }
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 || len > MAX_NM_PAYLOAD_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("invalid Chrome native messaging payload length {len}"),
        ));
    }
    let mut buf = vec![0u8; len];
    stdin.read_exact(&mut buf).await?;
    Ok(Some(buf))
}

async fn write_chrome_nm_message<W: tokio::io::AsyncWrite + Unpin>(
    stdout: &mut W,
    payload: &[u8],
) -> std::io::Result<()> {
    let len = u32::try_from(payload.len())
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidData, "payload too large"))?;
    stdout.write_all(&len.to_le_bytes()).await?;
    stdout.write_all(payload).await?;
    stdout.flush().await
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let host_name = resolve_host_name();
    let origin = resolve_origin();
    let sock_path = resolve_sock_path();

    let stream = match UnixStream::connect(&sock_path).await {
        Ok(s) => s,
        Err(err) => {
            eprintln!("browsish-nm-bridge: failed to connect to {sock_path}: {err}");
            std::process::exit(0);
        }
    };

    let (mut sock_reader, mut sock_writer) = stream.into_split();

    if let Err(err) = write_framed_bridge_msg(
        &mut sock_writer,
        &BridgeMsg::NmOpen {
            channel_id: 0,
            host_name: host_name.clone(),
            origin: origin.clone(),
        },
    )
    .await
    {
        eprintln!("browsish-nm-bridge: failed to send NmOpen: {err}");
        std::process::exit(0);
    }

    match read_framed_bridge_msg(&mut sock_reader).await {
        Ok(Some(BridgeMsg::NmOpenOk { .. })) => {}
        Ok(Some(BridgeMsg::NmClose { reason, .. })) => {
            eprintln!("browsish-nm-bridge: host {host_name} unavailable: {reason}");
            std::process::exit(0);
        }
        Ok(_) | Err(_) => {
            std::process::exit(0);
        }
    }

    let mut stdin = tokio::io::stdin();
    let mut stdout = tokio::io::stdout();

    loop {
        tokio::select! {
            from_chrome = read_chrome_nm_message(&mut stdin) => {
                match from_chrome {
                    Ok(Some(payload)) => {
                        if write_framed_bridge_msg(&mut sock_writer, &BridgeMsg::NmData { channel_id: 0, payload }).await.is_err() {
                            break;
                        }
                    }
                    Ok(None) | Err(_) => {
                        let _ = write_framed_bridge_msg(
                            &mut sock_writer,
                            &BridgeMsg::NmClose {
                                channel_id: 0,
                                reason: "stdin_eof".into(),
                            },
                        ).await;
                        break;
                    }
                }
            }
            from_desktop = read_framed_bridge_msg(&mut sock_reader) => {
                match from_desktop {
                    Ok(Some(BridgeMsg::NmData { payload, .. })) => {
                        if write_chrome_nm_message(&mut stdout, &payload).await.is_err() {
                            break;
                        }
                    }
                    Ok(Some(BridgeMsg::NmClose { .. })) | Ok(None) | Err(_) => {
                        break;
                    }
                    Ok(Some(_)) => {}
                }
            }
        }
    }
}
