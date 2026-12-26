//! Viewer connections for extension popups and side panels.
//!
//! Chrome draws an action popup over the page, anchored to its toolbar button, and a side
//! panel beside it, so a viewer shows them alongside the browser tab it streams instead
//! of switching to them. Each open surface gets a connection of its own,
//! `/ws/surface?tab=<id>`: it streams that one target at the size Chrome gives it and
//! forwards the viewer's input to it, without touching the active tab or the viewport the
//! page connections share. When the surface closes, the connection closes with
//! [`WS_CLOSE_SURFACE_CLOSED`] so the client does not reconnect.
//!
//! A connection takes several round trips to open, which over a distant link is longer than the
//! popup takes to load. So a viewer keeps one open ahead, `/ws/surface?after=<id>`: it shows
//! the next surface to open, from the moment it does. Its first message after the hello is a tab
//! list of that one surface, which tells the viewer what it is looking at.

use std::collections::HashMap;
use std::sync::Arc;

use bvs_producer_chromium::ChromiumSession;
use bvs_proto::{ClientMessage, ServerMessage, TabKind, decode_client_message, encode_server_message};
use tokio::sync::mpsc;

use crate::{AppState, ClientTakes, SessionExit, TabEntry, TabPool, hello_ack};

pub(crate) const WS_CLOSE_SURFACE_CLOSED: u16 = 4010;
pub(crate) const WS_CLOSE_SURFACE_CLOSED_REASON: &str = "browsish:surface-closed";

/// Targets viewers draw next to the page. Offscreen documents are never shown.
pub(crate) fn is_viewer_surface(kind: TabKind) -> bool {
    matches!(kind, TabKind::ExtensionPopup | TabKind::ExtensionSidePanel)
}

/// Which surface a connection shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SurfaceChoice {
    /// The one with this tab id, which is open.
    Open(u32),
    /// The newest one with a higher tab id than this, once there is one (ids only grow).
    After(u32),
}

impl SurfaceChoice {
    pub(crate) fn from_query(params: &HashMap<String, String>) -> Option<Self> {
        let id = |name| params.get(name).and_then(|v: &String| v.parse().ok());
        id("tab").map(Self::Open).or_else(|| id("after").map(Self::After))
    }

    pub(crate) fn find(self, pool: &TabPool) -> Option<&TabEntry> {
        let mut surfaces = pool.tabs.iter().filter(|t| is_viewer_surface(t.kind));
        match self {
            Self::Open(id) => surfaces.find(|t| t.tab_id == id),
            Self::After(id) => surfaces.filter(|t| t.tab_id > id).max_by_key(|t| t.tab_id),
        }
    }
}

/// A surface being shown: its tab id, its session, and the tab list that names it.
struct Shown {
    tab_id: u32,
    session: Arc<ChromiumSession>,
    listed: ServerMessage,
}

impl Shown {
    fn now(choice: SurfaceChoice, state: &AppState) -> Option<Self> {
        let pool = state.tab_pool.lock().unwrap();
        choice.find(&pool).map(|entry| Self {
            tab_id: entry.tab_id,
            session: Arc::clone(&entry.session),
            listed: ServerMessage::TabList {
                active_tab_id: entry.tab_id,
                tabs: vec![entry.info()],
            },
        })
    }
}

/// Streams the surface `choice` picks until it closes or the viewer disconnects.
pub(crate) async fn drive_surface_session(
    session_id: &str,
    mut inbound_rx: mpsc::Receiver<Vec<u8>>,
    out_tx: mpsc::Sender<Vec<u8>>,
    state: &AppState,
    choice: SurfaceChoice,
    read_only: bool,
    takes: ClientTakes,
) -> SessionExit {
    if out_tx
        .send(encode_server_message(&hello_ack(session_id)))
        .await
        .is_err()
    {
        return SessionExit::Normal;
    }
    let mut tab_list_rx = state.tab_list_watch.subscribe();
    let shown = loop {
        if let Some(shown) = Shown::now(choice, state) {
            break shown;
        }
        if let SurfaceChoice::Open(tab_id) = choice {
            tracing::info!(%session_id, tab_id, "no open popup or side panel to show");
            return SessionExit::SurfaceClosed;
        }
        tokio::select! {
            changed = tab_list_rx.changed() => {
                if changed.is_err() {
                    return SessionExit::Normal;
                }
            }
            // There is nothing yet for a viewer to act on.
            incoming = inbound_rx.recv() => {
                if incoming.is_none() {
                    return SessionExit::Normal;
                }
            }
        }
    };
    let Shown { tab_id, session, listed } = shown;
    if out_tx.send(encode_server_message(&listed)).await.is_err() {
        return SessionExit::Normal;
    }
    let sub_id = session.attach(out_tx, takes.known_resources());

    let exit = loop {
        tokio::select! {
            changed = tab_list_rx.changed() => {
                let open = changed.is_ok()
                    && SurfaceChoice::Open(tab_id).find(&state.tab_pool.lock().unwrap()).is_some();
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
    fn a_connection_asks_for_an_open_surface_or_the_next_one() {
        let ask = |query: &[(&str, &str)]| {
            let params = query.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned()));
            SurfaceChoice::from_query(&params.collect())
        };
        assert_eq!(ask(&[("tab", "7")]), Some(SurfaceChoice::Open(7)));
        assert_eq!(ask(&[("after", "0")]), Some(SurfaceChoice::After(0)));
        assert_eq!(ask(&[("after", "x")]), None);
        assert_eq!(ask(&[]), None);
    }

    #[test]
    fn only_popups_and_side_panels_are_viewer_surfaces() {
        assert!(is_viewer_surface(TabKind::ExtensionPopup));
        assert!(is_viewer_surface(TabKind::ExtensionSidePanel));
        assert!(!is_viewer_surface(TabKind::Tab));
        assert!(!is_viewer_surface(TabKind::OffscreenDocument));
    }
}
