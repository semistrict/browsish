mod assets;
mod browser;
mod menu;
mod platform;
mod protocol;

use browser::{BrowserHost, HostConfig, UserEvent};
use clap::Parser;
use menu::AppMenu;
use muda::MenuEvent;
use protocol::InboundMessage;
use std::io::{self, BufRead};
use std::path::PathBuf;
use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::window::{Icon, WindowBuilder};

const APP_ICON_PNG: &[u8] = include_bytes!("../../../apps/extension/assets/icon-512.png");

fn decode_window_icon(png_bytes: &[u8]) -> Option<Icon> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(png_bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().ok()?;
    let mut buf = vec![0; reader.output_buffer_size()?];
    let info = reader.next_frame(&mut buf).ok()?;
    let bytes = &buf[..info.buffer_size()];
    let rgba = match info.color_type {
        png::ColorType::Rgba => bytes.to_vec(),
        png::ColorType::Rgb => {
            let mut out = Vec::with_capacity((info.width * info.height * 4) as usize);
            for px in bytes.chunks_exact(3) {
                out.extend_from_slice(&[px[0], px[1], px[2], 255]);
            }
            out
        }
        _ => return None,
    };
    Icon::from_rgba(rgba, info.width, info.height).ok()
}

#[cfg(target_os = "windows")]
use tao::platform::windows::WindowExtWindows;

#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd"
))]
use tao::platform::unix::WindowExtUnix;

#[derive(Debug, Parser)]
#[command(name = "loopin-host", about = "Cross-platform native webview host for Loopin")]
struct Args {
    /// Directory containing built chrome.html, popup.html, and assets.
    #[arg(long)]
    ui_dir: PathBuf,

    /// Persistent browser profile directory (cookies, logins, cache, web storage).
    #[arg(long)]
    profile_dir: PathBuf,

    /// Stable profile identifier (defaults to canonical profile-dir path).
    #[arg(long)]
    profile_id: Option<String>,

    /// Initial tab URL(s) to open on startup.
    #[arg(long = "initial-url")]
    initial_urls: Vec<String>,

    /// Initial window width in logical pixels.
    #[arg(long, default_value_t = 1280.0)]
    width: f64,

    /// Initial window height in logical pixels.
    #[arg(long, default_value_t = 860.0)]
    height: f64,

    /// Start window hidden (used for automated WebKit integration tests).
    #[arg(long, default_value_t = false)]
    hidden: bool,
}

fn main() {
    let args = Args::parse();
    platform::setup_app_activation(args.hidden);

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    platform::set_app_icon(APP_ICON_PNG);
    let proxy = event_loop.create_proxy();

    let mut win_builder = WindowBuilder::new()
        .with_title("Loopin")
        .with_inner_size(LogicalSize::new(args.width, args.height))
        .with_min_inner_size(LogicalSize::new(480.0, 360.0))
        .with_visible(false);
    if let Some(icon) = decode_window_icon(APP_ICON_PNG) {
        win_builder = win_builder.with_window_icon(Some(icon));
    }
    let window = win_builder
        .build(&event_loop)
        .expect("Failed to create Loopin window");

    let app_menu = AppMenu::build();
    #[cfg(target_os = "macos")]
    {
        app_menu.menu.init_for_nsapp();
    }
    #[cfg(target_os = "windows")]
    {
        unsafe {
            let _ = app_menu.menu.init_for_hwnd(window.hwnd() as isize);
        }
    }
    #[cfg(any(
        target_os = "linux",
        target_os = "dragonfly",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd"
    ))]
    {
        if let Some(vbox) = window.default_vbox() {
            let _ = app_menu.menu.init_for_gtk_window(window.gtk_window(), Some(vbox));
        }
    }

    // Forward native menu events into the tao event loop.
    let menu_proxy = proxy.clone();
    MenuEvent::set_event_handler(Some(std::sync::Arc::new(move |event: MenuEvent| {
        if let Some(action) = AppMenu::parse_id(event.id()) {
            let _ = menu_proxy.send_event(UserEvent::Menu(action));
        }
    })));

    // Read NDJSON-RPC lines from stdin on a dedicated background thread.
    let stdin_proxy = proxy.clone();
    std::thread::spawn(move || {
        let stdin = io::stdin();
        let locked = stdin.lock();
        for line in locked.lines() {
            match line {
                Ok(text) => {
                    let trimmed = text.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if let Ok(msg) = serde_json::from_str::<InboundMessage>(trimmed) {
                        if stdin_proxy.send_event(UserEvent::Inbound(msg)).is_err() {
                            break;
                        }
                    }
                }
                Err(_) => break,
            }
        }
        let _ = stdin_proxy.send_event(UserEvent::StdinClosed);
    });

    let profile_id = args.profile_id.unwrap_or_else(|| {
        std::fs::canonicalize(&args.profile_dir)
            .unwrap_or_else(|_| args.profile_dir.clone())
            .to_string_lossy()
            .to_string()
    });

    let mut host = BrowserHost::new(
        window,
        proxy,
        HostConfig {
            ui_dir: args.ui_dir,
            profile_dir: args.profile_dir,
            profile_id,
            initial_urls: args.initial_urls,
            hidden: args.hidden,
        },
    )
    .expect("Failed to initialize Loopin browser host");

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        let _keep_menu = &app_menu;

        match event {
            Event::WindowEvent {
                window_id,
                event: win_event,
                ..
            } if window_id == host.window().id() => match win_event {
                WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
                    host.handle_resize();
                }
                WindowEvent::CloseRequested => {
                    host.handle_window_close();
                }
                _ => {}
            },
            Event::UserEvent(user_event) => {
                host.handle_user_event(user_event);
            }
            _ => {}
        }

        if host.should_quit() {
            *control_flow = ControlFlow::Exit;
        }
    });
}
