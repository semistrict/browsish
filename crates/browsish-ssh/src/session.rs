use std::time::{Duration, Instant};

use bvs_proto::{
    ClientMessage, NavActionKind, PointerKind, decode_server_message, encode_client_message,
};
use futures_util::{SinkExt, StreamExt};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;

use crate::auth::{AuthClient, PollResponse, ResolveResponse, VerifiedSshClient, render_signin_screen};
use crate::input::{
    InputParser, MouseKind, TermEvent, key_event_to_bvs, normalize_user_url, pointer_to_bvs,
};
use crate::renderer::{ChromeHit, TerminalRenderer};

/// Enter alternate screen, enable SGR 1006 mouse tracking (click/drag/motion/wheel), hide cursor.
pub const TERM_ENTER_SEQ: &[u8] =
    b"\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[?25l\x1b[2J\x1b[H";
/// Cleanly restore terminal state on disconnect.
pub const TERM_LEAVE_SEQ: &[u8] = b"\x1b[0m\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h\x1b[?1049l";

#[derive(Debug)]
pub enum PtyCommand {
    Input(Vec<u8>),
    Resize { cols: u16, rows: u16 },
    Close,
}

#[derive(Debug, Clone)]
pub enum SessionTarget {
    DirectWs(String),
    CloudAuth(AuthClient),
}

/// Runs one interactive SSH browser session end-to-end:
/// 1. Resolves / links the client's SSH public key (showing a live sign-in URL on first visit)
/// 2. Connects to the user's BVS WebSocket stream
/// 3. Streams synchronized terminal frames (half-block / ASCII / Braille + crisp vector text)
/// 4. Forwards mouse, wheel, keyboard, URL bar, tab, and resize events back to Chromium.
pub async fn run_ssh_browser_session(
    target: SessionTarget,
    client: VerifiedSshClient,
    initial_url: Option<String>,
    initial_cols: u16,
    initial_rows: u16,
    mut pty_rx: mpsc::Receiver<PtyCommand>,
    pty_tx: mpsc::Sender<Vec<u8>>,
) {
    let _ = pty_tx.send(TERM_ENTER_SEQ.to_vec()).await;

    let ws_url = match resolve_ws_url(&target, &client, &mut pty_rx, &pty_tx).await {
        Ok(url) => url,
        Err(msg) => {
            let _ = pty_tx.send(TERM_LEAVE_SEQ.to_vec()).await;
            let _ = pty_tx
                .send(format!("\r\nbrowsish ssh: {msg}\r\n").into_bytes())
                .await;
            return;
        }
    };

    let mut renderer = TerminalRenderer::new(initial_cols, initial_rows);
    renderer.chrome.status_banner = Some("Connecting to Chromium vector stream...".to_owned());
    if let Some(frame) = renderer.render_ansi_diff() {
        let _ = pty_tx.send(frame.into_bytes()).await;
    }

    let mut ws_cfg = WebSocketConfig::default();
    ws_cfg.max_message_size = None;
    ws_cfg.max_frame_size = None;
    let ws_stream = match tokio_tungstenite::connect_async_with_config(&ws_url, Some(ws_cfg), false)
        .await
    {
        Ok((ws, _)) => ws,
        Err(err) => {
            let _ = pty_tx.send(TERM_LEAVE_SEQ.to_vec()).await;
            let _ = pty_tx
                .send(format!("\r\nbrowsish ssh: failed to connect to browser stream: {err}\r\n").into_bytes())
                .await;
            return;
        }
    };

    let (mut ws_sink, mut ws_rx) = ws_stream.split();
    let (vp_w, vp_h) = renderer.css_viewport();
    let hello = ClientMessage::ClientHello {
        viewport_w: vp_w,
        viewport_h: vp_h,
        dpr: 1.0,
        client_name: format!("browsish-ssh ({})", client.ssh_username),
    };
    if ws_sink
        .send(Message::Binary(encode_client_message(&hello).into()))
        .await
        .is_err()
    {
        let _ = pty_tx.send(TERM_LEAVE_SEQ.to_vec()).await;
        return;
    }

    if let Some(url) = initial_url {
        let nav_url = normalize_user_url(&url);
        if !nav_url.is_empty() {
            let nav = ClientMessage::Navigate { url: nav_url };
            let _ = ws_sink
                .send(Message::Binary(encode_client_message(&nav).into()))
                .await;
        }
    }

    let mut parser = InputParser::new();
    let mut input_seq: u64 = 0;
    let mut render_tick = tokio::time::interval(Duration::from_millis(25)); // ~40fps max flush
    render_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut last_flush = Instant::now() - Duration::from_secs(1);

    loop {
        tokio::select! {
            maybe_cmd = pty_rx.recv() => {
                let Some(cmd) = maybe_cmd else { break };
                match cmd {
                    PtyCommand::Close => break,
                    PtyCommand::Resize { cols, rows } => {
                        renderer.resize(cols, rows);
                        let (w, h) = renderer.css_viewport();
                        let msg = ClientMessage::ViewportResize {
                            viewport_w: w,
                            viewport_h: h,
                            dpr: 1.0,
                        };
                        if ws_sink.send(Message::Binary(encode_client_message(&msg).into())).await.is_err() {
                            break;
                        }
                    }
                    PtyCommand::Input(bytes) => {
                        let events = parser.push(&bytes);
                        let mut should_quit = false;
                        let mut outbound: Vec<ClientMessage> = Vec::new();
                        for ev in events {
                            if handle_term_event(&mut renderer, &mut input_seq, ev, &mut outbound) {
                                should_quit = true;
                                break;
                            }
                        }
                        for msg in outbound {
                            if ws_sink.send(Message::Binary(encode_client_message(&msg).into())).await.is_err() {
                                should_quit = true;
                                break;
                            }
                        }
                        if should_quit {
                            break;
                        }
                        if renderer.is_dirty() && last_flush.elapsed() >= Duration::from_millis(12) {
                            if let Some(ansi) = renderer.render_ansi_diff() {
                                last_flush = Instant::now();
                                if pty_tx.send(ansi.into_bytes()).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                }
            }

            maybe_ws = ws_rx.next() => {
                match maybe_ws {
                    Some(Ok(Message::Binary(bin))) => {
                        match decode_server_message(&bin) {
                            Ok(msg) => renderer.apply_server_message(msg),
                            Err(err) => tracing::warn!(%err, bytes = bin.len(), "failed to decode BVS message"),
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        let _ = ws_sink.send(Message::Pong(payload)).await;
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                        break;
                    }
                    _ => {}
                }
            }

            _ = render_tick.tick() => {
                if renderer.is_dirty() {
                    if let Some(ansi) = renderer.render_ansi_diff() {
                        last_flush = Instant::now();
                        if pty_tx.send(ansi.into_bytes()).await.is_err() {
                            break;
                        }
                    }
                }
            }
        }
    }

    let _ = ws_sink.close().await;
    let _ = pty_tx.send(TERM_LEAVE_SEQ.to_vec()).await;
}

async fn resolve_ws_url(
    target: &SessionTarget,
    client: &VerifiedSshClient,
    pty_rx: &mut mpsc::Receiver<PtyCommand>,
    pty_tx: &mpsc::Sender<Vec<u8>>,
) -> Result<String, String> {
    match target {
        SessionTarget::DirectWs(url) => Ok(url.clone()),
        SessionTarget::CloudAuth(auth) => {
            let resolved = auth.resolve(client).await?;
            match resolved {
                ResolveResponse::Linked { ws_url, .. } => Ok(ws_url),
                ResolveResponse::Denied { reason } => Err(reason),
                ResolveResponse::Pending {
                    code,
                    approve_url,
                    poll_token,
                    github_username,
                    github_verified,
                    expires_in_sec,
                } => {
                    let deadline = Instant::now() + Duration::from_secs(expires_in_sec.max(60));
                    let mut spinner_tick = 0usize;
                    let mut spin_interval = tokio::time::interval(Duration::from_millis(180));
                    let mut poll_interval = tokio::time::interval(Duration::from_millis(1500));

                    let screen = render_signin_screen(
                        client,
                        &approve_url,
                        github_username.as_deref(),
                        github_verified,
                        spinner_tick,
                    );
                    let _ = pty_tx.send(screen.into_bytes()).await;

                    loop {
                        if Instant::now() >= deadline {
                            return Err("sign-in link expired; reconnect to get a new link".into());
                        }
                        tokio::select! {
                            maybe_cmd = pty_rx.recv() => {
                                match maybe_cmd {
                                    None | Some(PtyCommand::Close) => {
                                        return Err("cancelled".into());
                                    }
                                    Some(PtyCommand::Input(bytes)) => {
                                        if bytes.contains(&0x03) || bytes.contains(&0x11) {
                                            return Err("cancelled by user".into());
                                        }
                                    }
                                    Some(PtyCommand::Resize { .. }) => {
                                        let screen = render_signin_screen(
                                            client,
                                            &approve_url,
                                            github_username.as_deref(),
                                            github_verified,
                                            spinner_tick,
                                        );
                                        let _ = pty_tx.send(screen.into_bytes()).await;
                                    }
                                }
                            }
                            _ = spin_interval.tick() => {
                                spinner_tick = spinner_tick.wrapping_add(1);
                                let screen = render_signin_screen(
                                    client,
                                    &approve_url,
                                    github_username.as_deref(),
                                    github_verified,
                                    spinner_tick,
                                );
                                if pty_tx.send(screen.into_bytes()).await.is_err() {
                                    return Err("client disconnected".into());
                                }
                            }
                            _ = poll_interval.tick() => {
                                match auth.poll_challenge(&code, &poll_token).await {
                                    Ok(PollResponse::Approved { ws_url, .. }) => {
                                        return Ok(ws_url);
                                    }
                                    Ok(PollResponse::Pending) => {}
                                    Ok(PollResponse::Expired) => {
                                        return Err("sign-in link expired".into());
                                    }
                                    Ok(PollResponse::Denied { reason }) => {
                                        return Err(reason);
                                    }
                                    Err(err) => {
                                        tracing::warn!(%err, "ssh auth challenge poll error");
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

/// Processes one parsed terminal event. Returns `true` if the user requested disconnect (`Ctrl+Q`).
fn handle_term_event(
    renderer: &mut TerminalRenderer,
    seq: &mut u64,
    ev: TermEvent,
    out: &mut Vec<ClientMessage>,
) -> bool {
    // Global quit shortcuts (both Ctrl+C and Ctrl+Q exit cleanly and restore the terminal).
    if ev == TermEvent::Ctrl('q') || ev == TermEvent::Ctrl('c') {
        return true;
    }

    // Help modal dismissal.
    if renderer.chrome.show_help {
        match ev {
            TermEvent::Escape | TermEvent::Alt('?') | TermEvent::Alt('h') => {
                renderer.chrome.show_help = false;
                renderer.mark_dirty();
                return false;
            }
            TermEvent::Mouse(m) if matches!(m.kind, MouseKind::Down(_)) => {
                renderer.chrome.show_help = false;
                renderer.mark_dirty();
                return false;
            }
            _ => return false,
        }
    }

    // URL bar editing mode.
    if renderer.chrome.url_bar_focused {
        match ev {
            TermEvent::Escape => {
                renderer.chrome.url_bar_focused = false;
                renderer.mark_dirty();
            }
            TermEvent::Enter => {
                let target = normalize_user_url(&renderer.chrome.url_input);
                renderer.chrome.url_bar_focused = false;
                if !target.is_empty() {
                    renderer.chrome.url = target.clone();
                    out.push(ClientMessage::Navigate { url: target });
                }
                renderer.mark_dirty();
            }
            TermEvent::Backspace => {
                renderer.chrome.url_input.pop();
                renderer.mark_dirty();
            }
            TermEvent::Ctrl('u') => {
                renderer.chrome.url_input.clear();
                renderer.mark_dirty();
            }
            TermEvent::Char(ch) => {
                renderer.chrome.url_input.push(ch);
                renderer.mark_dirty();
            }
            TermEvent::Mouse(m) if m.row >= 1 && matches!(m.kind, MouseKind::Down(_)) => {
                renderer.chrome.url_bar_focused = false;
                renderer.mark_dirty();
                // Fall through so click inside viewport also lands cleanly.
                let (x, y) = renderer.term_to_css(m.col, m.row);
                out.push(pointer_to_bvs(seq, PointerKind::Down, 0, x, y, m.modifiers));
            }
            _ => {}
        }
        return false;
    }

    // Global browser shortcuts.
    match ev {
        TermEvent::Ctrl('l') => {
            renderer.chrome.url_bar_focused = true;
            renderer.chrome.url_input = renderer.chrome.url.clone();
            renderer.mark_dirty();
            return false;
        }
        TermEvent::Ctrl('r') => {
            out.push(ClientMessage::NavAction {
                action: NavActionKind::Reload,
            });
            return false;
        }
        TermEvent::Ctrl('t') => {
            out.push(ClientMessage::TabCreate {
                url: "https://news.ycombinator.com".to_owned(),
            });
            return false;
        }
        TermEvent::Ctrl('w') => {
            if renderer.chrome.tabs.len() > 1 && renderer.chrome.active_tab_id != 0 {
                out.push(ClientMessage::TabClose {
                    tab_id: renderer.chrome.active_tab_id,
                });
            }
            return false;
        }
        TermEvent::Alt('m') => {
            renderer.cycle_mode();
            return false;
        }
        TermEvent::Alt('r') => {
            renderer.mark_full_redraw();
            return false;
        }
        TermEvent::Alt('n') => {
            select_next_tab(renderer, out);
            return false;
        }
        TermEvent::Alt('=') | TermEvent::Alt('+') => {
            renderer.zoom_in();
            let (w, h) = renderer.css_viewport();
            out.push(ClientMessage::ViewportResize {
                viewport_w: w,
                viewport_h: h,
                dpr: 1.0,
            });
            return false;
        }
        TermEvent::Alt('-') => {
            renderer.zoom_out();
            let (w, h) = renderer.css_viewport();
            out.push(ClientMessage::ViewportResize {
                viewport_w: w,
                viewport_h: h,
                dpr: 1.0,
            });
            return false;
        }
        TermEvent::Alt('?') | TermEvent::Alt('h') => {
            renderer.chrome.show_help = true;
            renderer.mark_dirty();
            return false;
        }
        TermEvent::Mouse(m) => {
            if m.row == 0 {
                if matches!(m.kind, MouseKind::Down(0)) {
                    if let Some(hit) = renderer.hit_test_chrome(m.col) {
                        match hit {
                            ChromeHit::Back => out.push(ClientMessage::NavAction {
                                action: NavActionKind::Back,
                            }),
                            ChromeHit::Forward => out.push(ClientMessage::NavAction {
                                action: NavActionKind::Forward,
                            }),
                            ChromeHit::Reload => out.push(ClientMessage::NavAction {
                                action: NavActionKind::Reload,
                            }),
                            ChromeHit::UrlBar => {
                                renderer.chrome.url_bar_focused = true;
                                renderer.chrome.url_input = renderer.chrome.url.clone();
                                renderer.mark_dirty();
                            }
                            ChromeHit::NextTab => select_next_tab(renderer, out),
                            ChromeHit::CycleMode => renderer.cycle_mode(),
                            ChromeHit::Help => {
                                renderer.chrome.show_help = !renderer.chrome.show_help;
                                renderer.mark_dirty();
                            }
                        }
                    }
                }
                return false;
            }

            let (x, y) = renderer.term_to_css(m.col, m.row);
            match m.kind {
                MouseKind::Down(btn) => {
                    out.push(pointer_to_bvs(seq, PointerKind::Down, btn, x, y, m.modifiers));
                }
                MouseKind::Up(btn) => {
                    out.push(pointer_to_bvs(seq, PointerKind::Up, btn, x, y, m.modifiers));
                }
                MouseKind::Move | MouseKind::Drag(_) => {
                    out.push(pointer_to_bvs(seq, PointerKind::Move, 0, x, y, m.modifiers));
                }
                MouseKind::WheelUp => {
                    *seq += 1;
                    out.push(ClientMessage::ScrollEvent {
                        seq: *seq,
                        scroll_id: 0,
                        x,
                        y,
                        delta_x: 0.0,
                        delta_y: -120.0,
                        predicted_x: f32::NAN,
                        predicted_y: f32::NAN,
                    });
                }
                MouseKind::WheelDown => {
                    *seq += 1;
                    out.push(ClientMessage::ScrollEvent {
                        seq: *seq,
                        scroll_id: 0,
                        x,
                        y,
                        delta_x: 0.0,
                        delta_y: 120.0,
                        predicted_x: f32::NAN,
                        predicted_y: f32::NAN,
                    });
                }
                MouseKind::WheelLeft => {
                    *seq += 1;
                    out.push(ClientMessage::ScrollEvent {
                        seq: *seq,
                        scroll_id: 0,
                        x,
                        y,
                        delta_x: -120.0,
                        delta_y: 0.0,
                        predicted_x: f32::NAN,
                        predicted_y: f32::NAN,
                    });
                }
                MouseKind::WheelRight => {
                    *seq += 1;
                    out.push(ClientMessage::ScrollEvent {
                        seq: *seq,
                        scroll_id: 0,
                        x,
                        y,
                        delta_x: 120.0,
                        delta_y: 0.0,
                        predicted_x: f32::NAN,
                        predicted_y: f32::NAN,
                    });
                }
            }
            return false;
        }
        other => {
            out.extend(key_event_to_bvs(seq, &other));
        }
    }

    false
}

fn select_next_tab(renderer: &TerminalRenderer, out: &mut Vec<ClientMessage>) {
    if renderer.chrome.tabs.len() <= 1 {
        return;
    }
    let idx = renderer
        .chrome
        .tabs
        .iter()
        .position(|t| t.tab_id == renderer.chrome.active_tab_id)
        .unwrap_or(0);
    let next = &renderer.chrome.tabs[(idx + 1) % renderer.chrome.tabs.len()];
    out.push(ClientMessage::TabSelect {
        tab_id: next.tab_id,
    });
}
