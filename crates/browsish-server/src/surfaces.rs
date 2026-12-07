//! Viewer connections for extension popups and side panels.
//!
//! Chrome draws an action popup over the page, anchored to its toolbar button, and a side
//! panel beside it, so a viewer shows them alongside the browser tab it streams instead
//! of switching to them. Each open surface gets a connection of its own,
//! `/ws/surface?tab=<id>`: it streams that one target at the size Chrome gives it and
//! forwards the viewer's input to it, without touching the active tab or the viewport the
//! page connections share. When the surface closes, the connection closes with
//! [`WS_CLOSE_SURFACE_CLOSED`] so the client does not reconnect.

use std::sync::{Arc, Mutex};

use bvs_producer_chromium::ClientKnownResources;
use bvs_proto::{ClientMessage, TabKind, decode_client_message, encode_server_message};
use tokio::sync::mpsc;

use crate::{AppState, SessionExit, hello_ack};

pub(crate) const WS_CLOSE_SURFACE_CLOSED: u16 = 4010;
pub(crate) const WS_CLOSE_SURFACE_CLOSED_REASON: &str = "browsish:surface-closed";

/// Targets viewers draw next to the page. Offscreen documents are never shown.
pub(crate) fn is_viewer_surface(kind: TabKind) -> bool {
    matches!(kind, TabKind::ExtensionPopup | TabKind::ExtensionSidePanel)
}

/// Streams surface `tab_id` until it closes or the viewer disconnects.
pub(crate) async fn drive_surface_session(
    session_id: &str,
    mut inbound_rx: mpsc::Receiver<Vec<u8>>,
    out_tx: mpsc::Sender<Vec<u8>>,
    state: &AppState,
    tab_id: u32,
    read_only: bool,
) -> SessionExit {
    let Some(session) = state.tab_pool.lock().unwrap().surface_session(tab_id) else {
        tracing::info!(%session_id, tab_id, "no open popup or side panel to show");
        return SessionExit::SurfaceClosed;
    };
    if out_tx
        .send(encode_server_message(&hello_ack(session_id)))
        .await
        .is_err()
    {
        return SessionExit::Normal;
    }
    let mut tab_list_rx = state.tab_list_watch.subscribe();
    let known = Arc::new(Mutex::new(ClientKnownResources::default()));
    let sub_id = session.attach(out_tx, known);

    let exit = loop {
        tokio::select! {
            changed = tab_list_rx.changed() => {
                let open = changed.is_ok()
                    && state.tab_pool.lock().unwrap().surface_session(tab_id).is_some();
                if !open {
                    break SessionExit::SurfaceClosed;
                }
            }
            incoming = inbound_rx.recv() => {
                let Some(data) = incoming else {
                    break SessionExit::Normal;
                };
                if read_only {
                    continue;
                }
                match decode_client_message(&data) {
                    Ok(msg) => {
                        if msg.is_user_input() {
                            state.activity.record_input();
                        }
                        if let Some(input) = surface_input(msg) {
                            session.handle_client_message(input);
                        }
                    }
                    Err(err) => tracing::warn!(%session_id, %err, "invalid BVS client message"),
                }
            }
        }
    };
    session.detach_if(sub_id);
    exit
}

/// The messages a surface takes: input. Viewport reports are dropped (Chrome sizes a
/// popup to its content and a side panel to the window), and so are navigation and tab
/// management, which belong to the page connection.
fn surface_input(msg: ClientMessage) -> Option<ClientMessage> {
    match msg {
        ClientMessage::PointerEvent { .. }
        | ClientMessage::ScrollEvent { .. }
        | ClientMessage::KeyEvent { .. }
        | ClientMessage::ClipboardPaste { .. }
        | ClientMessage::A11yAction { .. }
        | ClientMessage::SelectOption { .. } => Some(msg),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn surfaces_take_input_but_not_viewport_navigation_or_tabs() {
        let key = ClientMessage::KeyEvent {
            seq: 1,
            kind: bvs_proto::KeyKind::Down,
            modifiers: 0,
            code: "KeyA".into(),
            key: "a".into(),
            text: "a".into(),
        };
        assert!(surface_input(key).is_some());
        let paste = ClientMessage::ClipboardPaste { text: "hi".into() };
        assert!(surface_input(paste).is_some());

        for msg in [
            ClientMessage::ViewportResize {
                viewport_w: 800.0,
                viewport_h: 600.0,
                dpr: 2.0,
            },
            ClientMessage::Navigate {
                url: "https://example.com".into(),
            },
            ClientMessage::TabSelect { tab_id: 1 },
            ClientMessage::TabClose { tab_id: 1 },
        ] {
            assert!(surface_input(msg).is_none());
        }
    }

    #[test]
    fn only_popups_and_side_panels_are_viewer_surfaces() {
        assert!(is_viewer_surface(TabKind::ExtensionPopup));
        assert!(is_viewer_surface(TabKind::ExtensionSidePanel));
        assert!(!is_viewer_surface(TabKind::Tab));
        assert!(!is_viewer_surface(TabKind::OffscreenDocument));
    }
}
