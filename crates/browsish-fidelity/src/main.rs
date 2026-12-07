mod invariants;
mod metrics;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::Router;
use base64::Engine as _;
use browsish_desktop::renderer::{BvsRenderer, HeadlessRenderTarget};
use bvs_proto::{
    ClientMessage, ServerMessage, decode_server_message, encode_client_message,
};
use clap::{Parser, ValueEnum};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message as WsMsg;
use tower_http::services::ServeDir;

use crate::invariants::{SceneInvariantViolation, validate_cached_scene};
use crate::metrics::{RgbaImage, compare, write_triptych_png};

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
enum BackendArg {
    /// Stock headless Chrome running the CanvasKit Wasm web client.
    Wasm,
    /// Native Rust + Skia Metal GPU renderer (`browsish-desktop`).
    Native,
    /// Run every fidelity target on both Wasm and Native backends.
    Both,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SingleBackend {
    Wasm,
    Native,
}

impl SingleBackend {
    fn as_str(self) -> &'static str {
        match self {
            Self::Wasm => "wasm",
            Self::Native => "native",
        }
    }
}

#[derive(Debug, Parser)]
#[command(
    name = "browsish-fidelity",
    about = "Automated visual fidelity harness comparing browsish Wasm and/or Native renderers against Chromium reference screenshots"
)]
struct Args {
    /// Which renderer backend(s) to evaluate (`wasm`, `native`, or `both`).
    #[arg(long, value_enum, default_value_t = BackendArg::Both)]
    backend: BackendArg,
    /// Path to unified single-binary `browsish` executable (runs in-process sandboxed Mojo + DevTools mode).
    /// When set, `--chromium-bin` and `--server-bin` are ignored.
    #[arg(long)]
    single_binary: Option<PathBuf>,

    /// Path to patched Chromium `headless_shell` binary.
    #[arg(long, default_value = "vendor/chromium/src/out/Browsish/headless_shell")]
    chromium_bin: PathBuf,

    /// Path to `browsish-server` binary (defaults to sibling of this executable).
    #[arg(long)]
    server_bin: Option<PathBuf>,

    /// Path to stock Chrome/Chromium binary used to run the web client headlessly.
    #[arg(long)]
    chrome_bin: Option<PathBuf>,

    /// Built web client directory.
    #[arg(long, default_value = "client/dist")]
    client_dir: PathBuf,

    /// Directory of deterministic local HTML/CSS fixture pages.
    #[arg(long, default_value = "tests/fidelity/fixtures")]
    fixtures_dir: PathBuf,

    /// Root of an offline W3C Web Platform Tests (WPT) checkout.
    #[arg(
        long,
        default_value = "vendor/chromium/src/third_party/blink/web_tests/external/wpt"
    )]
    wpt_root: PathBuf,

    /// Curated manifest of WPT test paths (relative to `--wpt-root`).
    #[arg(long, default_value = "tests/fidelity/wpt-suite.txt")]
    wpt_suite: PathBuf,

    /// Optional WPT subdirectory to auto-discover `rel="match"` reftests from (e.g. `css/css-images`).
    #[arg(long)]
    wpt_dir: Option<String>,

    /// Maximum number of reftests to discover when `--wpt-dir` is used.
    #[arg(long, default_value_t = 25)]
    wpt_limit: usize,

    /// Skip WPT tests (run only local fixtures / `--url`).
    #[arg(long)]
    no_wpt: bool,

    /// Output directory for triptych diff PNGs and `report.json`.
    #[arg(long, default_value = "target/fidelity-report")]
    out_dir: PathBuf,

    /// Viewport width in CSS pixels.
    #[arg(long, default_value_t = 1280)]
    width: u32,

    /// Viewport height in CSS pixels.
    #[arg(long, default_value_t = 800)]
    height: u32,

    /// Device pixel ratio every backend renders at (and the Chromium reference is captured
    /// at). Real desktop clients run at 2 on Retina; DPR 1 hides resampling bugs.
    #[arg(long, default_value_t = 1.0)]
    dpr: f32,

    /// Additional live URLs to evaluate (repeatable).
    #[arg(long = "url")]
    urls: Vec<String>,

    /// Skip local fixtures and only run `--url` targets.
    #[arg(long)]
    no_fixtures: bool,

    /// Optional substring filter applied to target names.
    #[arg(long)]
    only: Option<String>,

    /// Quiet settle window (ms) after load before capturing screenshots.
    #[arg(long, default_value_t = 900)]
    settle_ms: u64,

    /// Optional minimum SSIM threshold; exits non-zero if any target falls below.
    #[arg(long)]
    min_ssim: Option<f64>,
}

/// The CSS viewport plus the device pixel ratio every backend renders it at.
#[derive(Debug, Clone, Copy)]
struct Viewport {
    width: u32,
    height: u32,
    dpr: f32,
}

impl Viewport {
    fn from_args(args: &Args) -> Self {
        Self {
            width: args.width,
            height: args.height,
            dpr: args.dpr,
        }
    }

    fn px_width(self) -> u32 {
        (self.width as f32 * self.dpr).round() as u32
    }

    fn px_height(self) -> u32 {
        (self.height as f32 * self.dpr).round() as u32
    }
}

struct CdpClient {
    tx: mpsc::UnboundedSender<Value>,
    next_id: AtomicU64,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    _tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl CdpClient {
    async fn connect(ws_url: &str) -> Result<Self, String> {
        let (ws, _) = tokio_tungstenite::connect_async(ws_url)
            .await
            .map_err(|e| format!("CDP connect failed: {e}"))?;
        let (mut write, mut read) = ws.split();
        let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));

        let writer = tokio::spawn(async move {
            while let Some(cmd) = rx.recv().await {
                if write.send(WsMsg::Text(cmd.to_string().into())).await.is_err() {
                    break;
                }
            }
        });

        let pending_reader = Arc::clone(&pending);
        let reader = tokio::spawn(async move {
            while let Some(Ok(msg)) = read.next().await {
                let WsMsg::Text(txt) = msg else { continue };
                let Ok(val) = serde_json::from_str::<Value>(&txt) else {
                    continue;
                };
                if let Some(id) = val.get("id").and_then(Value::as_u64)
                    && let Some(waiter) = pending_reader.lock().unwrap().remove(&id)
                {
                    let _ = waiter.send(val);
                }
            }
        });

        Ok(Self {
            tx,
            next_id: AtomicU64::new(1),
            pending,
            _tasks: vec![writer, reader],
        })
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        self.tx
            .send(json!({ "id": id, "method": method, "params": params }))
            .map_err(|_| "CDP writer closed".to_string())?;
        let resp = tokio::time::timeout(Duration::from_secs(20), rx)
            .await
            .map_err(|_| format!("CDP {method} timed out"))?
            .map_err(|_| format!("CDP {method} dropped"))?;
        if let Some(err) = resp.get("error") {
            return Err(format!("CDP {method} error: {err}"));
        }
        Ok(resp.get("result").cloned().unwrap_or(Value::Null))
    }

    async fn eval(&self, expression: &str, await_promise: bool) -> Result<Value, String> {
        let res = self
            .call(
                "Runtime.evaluate",
                json!({
                    "expression": expression,
                    "returnByValue": true,
                    "awaitPromise": await_promise,
                }),
            )
            .await?;
        if let Some(exc) = res.get("exceptionDetails") {
            return Err(format!("JS exception: {exc}"));
        }
        Ok(res.pointer("/result/value").cloned().unwrap_or(Value::Null))
    }
}

fn default_chrome_bin() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
    }
    #[cfg(not(target_os = "macos"))]
    {
        for cand in ["google-chrome", "chromium", "chromium-browser"] {
            if let Ok(out) = std::process::Command::new("which").arg(cand).output()
                && out.status.success()
            {
                let p = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !p.is_empty() {
                    return PathBuf::from(p);
                }
            }
        }
        PathBuf::from("google-chrome")
    }
}

fn resolve_server_bin(override_path: Option<PathBuf>) -> PathBuf {
    if let Some(p) = override_path {
        return p;
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        let sibling = dir.join("browsish-server");
        if sibling.exists() {
            return sibling;
        }
    }
    PathBuf::from("target/debug/browsish-server")
}

/// Chromium's own rasterization of the current viewport, at `viewport.dpr` device pixels per
/// CSS pixel. DPR 1 uses the server's `/api/reference.png`; any other DPR asks Chromium (over
/// the server's CDP proxy) to re-rasterize the visible viewport at that scale, because a
/// DPR-1 screenshot upscaled would itself be blurry and hide exactly the HiDPI bugs we hunt.
async fn capture_reference_png(server_port: u16, viewport: Viewport) -> Result<Vec<u8>, String> {
    if (viewport.dpr - 1.0).abs() < 1e-6 {
        let (status, bytes) = http_get_bytes(server_port, "/api/reference.png").await?;
        if status != 200 {
            return Err(format!(
                "/api/reference.png returned HTTP {status}: {}",
                String::from_utf8_lossy(&bytes)
            ));
        }
        return Ok(bytes);
    }
    let cdp = CdpClient::connect(&format!("ws://127.0.0.1:{server_port}/api/cdp")).await?;
    let metrics = cdp.call("Page.getLayoutMetrics", json!({})).await?;
    let vv = metrics
        .get("cssVisualViewport")
        .ok_or("Page.getLayoutMetrics returned no cssVisualViewport")?;
    let num = |k: &str| vv.get(k).and_then(Value::as_f64).unwrap_or(0.0);
    let shot = cdp
        .call(
            "Page.captureScreenshot",
            json!({
                "format": "png",
                "captureBeyondViewport": false,
                "clip": {
                    "x": num("pageX"),
                    "y": num("pageY"),
                    "width": viewport.width,
                    "height": viewport.height,
                    "scale": viewport.dpr,
                },
            }),
        )
        .await?;
    let b64 = shot
        .get("data")
        .and_then(Value::as_str)
        .ok_or("Page.captureScreenshot returned no data")?;
    base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|e| format!("reference base64 decode failed: {e}"))
}

/// The Wasm backend must run the client built from this checkout. Without `--client-dir` the
/// single binary serves the client embedded at link time, and a `client/dist` older than
/// `client/src` silently measures last week's renderer, so refuse both.
fn ensure_client_dist_fresh(client_dir: &Path) -> Result<(), String> {
    let index = client_dir.join("index.html");
    let built = std::fs::metadata(&index)
        .and_then(|m| m.modified())
        .map_err(|_| {
            format!(
                "built web client not found at {} (run `pnpm build` in client/)",
                index.display()
            )
        })?;
    let Some(src_dir) = client_dir.parent().map(|p| p.join("src")) else {
        return Ok(());
    };
    if let Some((newest, path)) = newest_file(&src_dir)
        && newest > built
    {
        return Err(format!(
            "{} is stale: {} changed after it was built (run `pnpm build` in client/)",
            client_dir.display(),
            path.display()
        ));
    }
    Ok(())
}

fn newest_file(dir: &Path) -> Option<(SystemTime, PathBuf)> {
    let mut newest: Option<(SystemTime, PathBuf)> = None;
    for entry in std::fs::read_dir(dir).ok()?.flatten() {
        let path = entry.path();
        let candidate = if path.is_dir() {
            newest_file(&path)
        } else {
            entry.metadata().and_then(|m| m.modified()).ok().map(|t| (t, path))
        };
        if let Some(c) = candidate
            && newest.as_ref().is_none_or(|n| c.0 > n.0)
        {
            newest = Some(c);
        }
    }
    newest
}

async fn free_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind port");
    listener.local_addr().unwrap().port()
}

async fn http_get_bytes(port: u16, path: &str) -> Result<(u16, Vec<u8>), String> {
    let mut tcp = TcpStream::connect(("127.0.0.1", port))
        .await
        .map_err(|e| format!("connect 127.0.0.1:{port} failed: {e}"))?;
    let req = format!(
        "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    tcp.write_all(req.as_bytes())
        .await
        .map_err(|e| format!("http write failed: {e}"))?;

    let mut raw = Vec::new();
    let mut chunk = [0u8; 8192];
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_secs(5), tcp.read(&mut chunk)).await {
            Ok(Ok(0)) => break,
            Ok(Ok(n)) => {
                raw.extend_from_slice(&chunk[..n]);
                if let Some(idx) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    let hdr_str = String::from_utf8_lossy(&raw[..idx]);
                    let body_len = raw.len() - (idx + 4);
                    let expected = hdr_str.lines().find_map(|l| {
                        let (k, v) = l.split_once(':')?;
                        if k.eq_ignore_ascii_case("content-length") {
                            v.trim().parse::<usize>().ok()
                        } else {
                            None
                        }
                    });
                    if expected.is_some_and(|exp| body_len >= exp) {
                        break;
                    }
                }
            }
            Ok(Err(e)) => return Err(format!("http read failed: {e}")),
            Err(_) => return Err(format!("http GET {path} timed out")),
        }
    }

    let idx = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| format!("malformed HTTP response from {path}"))?;
    let hdr_str = String::from_utf8_lossy(&raw[..idx]);
    let status = hdr_str
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(500);
    Ok((status, raw[idx + 4..].to_vec()))
}

async fn wait_for_cdp_ws(port: u16) -> Result<String, String> {
    for _ in 0..100 {
        if let Ok((200, body)) = http_get_bytes(port, "/json/list").await
            && let Ok(list) = serde_json::from_slice::<Vec<Value>>(&body)
            && let Some(ws) = list.iter().find_map(|item| {
                if item.get("type").and_then(Value::as_str) == Some("page") {
                    item.get("webSocketDebuggerUrl")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                } else {
                    None
                }
            })
        {
            return Ok(ws);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err(format!("timed out waiting for Chrome CDP on port {port}"))
}

fn slugify(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut last_dash = false;
    for ch in s.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
    }
    out.trim_matches('-').to_string()
}

fn discover_wpt_reftests(root: &Path, rel_dir: &str, limit: usize) -> Vec<String> {
    let mut found = Vec::new();
    let start = root.join(rel_dir);
    let mut stack = vec![start];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut paths: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|e| e.path())).collect();
        paths.sort();
        for p in paths {
            if p.is_dir() {
                let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
                if name != "animations" && name != "animation" && name != "support" && name != "reference" {
                    stack.push(p);
                }
            } else if p.extension().and_then(|s| s.to_str()) == Some("html") {
                let fname = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
                if fname.contains("-ref") || fname.contains("reference") || fname.contains("notref") {
                    continue;
                }
                if let Ok(head) = std::fs::read_to_string(&p)
                    && head.contains("rel=\"match\"")
                    && let Ok(rel) = p.strip_prefix(root)
                {
                    found.push(rel.to_string_lossy().replace('\\', "/"));
                    if found.len() >= limit {
                        return found;
                    }
                }
            }
        }
    }
    found.sort();
    found
}

fn collect_targets(
    args: &Args,
    fixture_port: u16,
    wpt_port: Option<u16>,
) -> Result<Vec<(String, String)>, String> {
    let mut targets = Vec::new();
    if !args.no_fixtures && args.fixtures_dir.exists() {
        let mut entries: Vec<PathBuf> = std::fs::read_dir(&args.fixtures_dir)
            .map_err(|e| format!("read fixtures dir failed: {e}"))?
            .filter_map(|e| e.ok().map(|e| e.path()))
            .collect();
        entries.sort();
        for p in entries {
            if p.is_file() {
                match p.extension().and_then(|s| s.to_str()) {
                    Some("html") => {
                        let name = p
                            .file_stem()
                            .and_then(|s| s.to_str())
                            .unwrap_or("fixture")
                            .to_string();
                        let file_name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
                        let url = format!("http://127.0.0.1:{fixture_port}/{file_name}");
                        targets.push((name, url));
                    }
                    Some("mhtml") | Some("mht") => {
                        let name = p
                            .file_stem()
                            .and_then(|s| s.to_str())
                            .unwrap_or("fixture")
                            .to_string();
                        let abs = std::fs::canonicalize(&p).unwrap_or(p);
                        targets.push((name, format!("file://{}", abs.display())));
                    }
                    _ => {}
                }
            } else if p.is_dir() {
                let page_mhtml = p.join("page.mhtml");
                if page_mhtml.is_file() {
                    let name = p
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("fixture")
                        .to_string();
                    let abs = std::fs::canonicalize(&page_mhtml).unwrap_or(page_mhtml);
                    targets.push((name, format!("file://{}", abs.display())));
                }
            }
        }
    }
    if !args.no_wpt
        && let Some(port) = wpt_port
    {
        if let Some(rel_dir) = &args.wpt_dir {
            for rel in discover_wpt_reftests(&args.wpt_root, rel_dir, args.wpt_limit) {
                let stem = rel.trim_end_matches(".html");
                let name = format!("wpt_{}", slugify(stem));
                targets.push((name, format!("http://127.0.0.1:{port}/{rel}")));
            }
        } else if args.wpt_suite.exists() {
            let text = std::fs::read_to_string(&args.wpt_suite)
                .map_err(|e| format!("read wpt suite failed: {e}"))?;
            for line in text.lines() {
                let rel = line.trim();
                if rel.is_empty() || rel.starts_with('#') {
                    continue;
                }
                if args.wpt_root.join(rel).exists() {
                    let stem = rel.trim_end_matches(".html");
                    let short = stem.rsplit('/').next().unwrap_or(stem);
                    let parent = stem.split('/').next().unwrap_or("wpt");
                    let name = format!("wpt_{}_{}", slugify(parent), slugify(short));
                    targets.push((name, format!("http://127.0.0.1:{port}/{rel}")));
                }
            }
        }
    }
    for url in &args.urls {
        let trimmed = url
            .trim_start_matches("https://")
            .trim_start_matches("http://");
        let name = format!("live_{}", slugify(trimmed));
        targets.push((name, url.clone()));
    }
    if let Some(filter) = &args.only {
        targets.retain(|(name, url)| name.contains(filter) || url.contains(filter));
    }
    Ok(targets)
}

struct TempDirGuard(PathBuf);
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct ProcessGroupChild {
    child: Option<Child>,
}

impl ProcessGroupChild {
    fn spawn(cmd: &mut Command) -> std::io::Result<Self> {
        #[cfg(unix)]
        cmd.process_group(0);
        cmd.kill_on_drop(true);
        Ok(Self {
            child: Some(cmd.spawn()?),
        })
    }

    async fn shutdown(&mut self) {
        let Some(mut child) = self.child.take() else {
            return;
        };
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        #[cfg(unix)]
        if let Some(pid) = child.id() {
            let pgid = -(pid as libc::pid_t);
            let _ = unsafe { libc::kill(pgid, libc::SIGTERM) };
            let waited = tokio::time::timeout(Duration::from_secs(3), child.wait())
                .await
                .is_ok();
            let _ = unsafe { libc::kill(pgid, libc::SIGKILL) };
            if waited {
                return;
            }
        }
        let _ = child.kill().await;
    }
}

impl Drop for ProcessGroupChild {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            #[cfg(unix)]
            if let Some(pid) = child.id() {
                let _ = unsafe { libc::kill(-(pid as libc::pid_t), libc::SIGKILL) };
            }
            let _ = child.start_kill();
        }
    }
}

async fn spawn_headless_chrome(
    chrome_bin: &Path,
    cdp_port: u16,
    viewport: Viewport,
    initial_url: &str,
    profile_dir: &Path,
) -> Result<ProcessGroupChild, String> {
    let mut cmd = Command::new(chrome_bin);
    cmd.arg("--headless=new")
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--disable-background-timer-throttling")
        .arg("--disable-renderer-backgrounding")
        .arg("--disable-backgrounding-occluded-windows")
        .arg(format!("--user-data-dir={}", profile_dir.display()))
        .arg(format!("--remote-debugging-port={cdp_port}"))
        .arg(format!("--window-size={},{}", viewport.width, viewport.height))
        .arg(format!("--force-device-scale-factor={}", viewport.dpr))
        .arg(initial_url)
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(not(target_os = "macos"))]
    {
        cmd.arg("--no-sandbox")
            .arg("--use-gl=angle")
            .arg("--use-angle=swiftshader")
            .arg("--enable-unsafe-swiftshader");
    }
    ProcessGroupChild::spawn(&mut cmd)
        .map_err(|e| format!("failed to launch Chrome at {}: {e}", chrome_bin.display()))
}

#[tokio::main]
async fn main() {
    let args = Args::parse();
    if let Err(err) = run(args).await {
        eprintln!("error: {err}");
        std::process::exit(1);
    }
}

#[derive(Debug, Clone, Default)]
struct ClientSnapshot {
    frame_seq: u64,
    is_loading: bool,
    wire_bytes_total: u64,
    fonts_cached: u64,
    images_cached: u64,
    pictures_cached: u64,
}

struct NativeClient {
    tx: mpsc::UnboundedSender<ClientMessage>,
    rx: mpsc::UnboundedReceiver<(ServerMessage, usize)>,
    renderer: BvsRenderer,
    is_loading: bool,
    target: HeadlessRenderTarget,
    dpr: f32,
    _tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl NativeClient {
    async fn connect(server_port: u16, viewport: Viewport) -> Result<Self, String> {
        let ws_url = format!("ws://127.0.0.1:{server_port}/ws");
        let (ws, _) = tokio_tungstenite::connect_async(&ws_url)
            .await
            .map_err(|e| format!("native WS connect failed: {e}"))?;
        let (mut write, mut read) = ws.split();
        let (tx, mut cmd_rx) = mpsc::unbounded_channel::<ClientMessage>();

        let writer = tokio::spawn(async move {
            while let Some(msg) = cmd_rx.recv().await {
                let bytes = encode_client_message(&msg);
                if write.send(WsMsg::Binary(bytes.into())).await.is_err() {
                    break;
                }
            }
        });

        let (msg_tx, rx) = mpsc::unbounded_channel::<(ServerMessage, usize)>();
        let hello_ready = Arc::new(tokio::sync::Notify::new());
        let ready_clone = Arc::clone(&hello_ready);
        let reader = tokio::spawn(async move {
            while let Some(Ok(msg)) = read.next().await {
                let WsMsg::Binary(bytes) = msg else { continue };
                let wire_len = bytes.len();
                let Ok(decoded) = decode_server_message(&bytes) else {
                    continue;
                };
                if matches!(decoded, ServerMessage::HelloAck { .. }) {
                    ready_clone.notify_waiters();
                }
                if msg_tx.send((decoded, wire_len)).is_err() {
                    break;
                }
            }
        });

        tx.send(ClientMessage::ClientHello {
            viewport_w: viewport.width as f32,
            viewport_h: viewport.height as f32,
            dpr: viewport.dpr,
            client_name: "browsish-fidelity-native".into(),
        })
        .map_err(|_| "failed to send ClientHello".to_string())?;

        tokio::time::timeout(Duration::from_secs(20), hello_ready.notified())
            .await
            .map_err(|_| "timed out waiting for native HelloAck".to_string())?;

        let target = HeadlessRenderTarget::new(viewport.px_width(), viewport.px_height())?;
        let mut client = Self {
            tx,
            rx,
            renderer: BvsRenderer::new(),
            is_loading: false,
            target,
            dpr: viewport.dpr,
            _tasks: vec![writer, reader],
        };
        client.drain();
        Ok(client)
    }

    fn drain(&mut self) {
        while let Ok((msg, wire_len)) = self.rx.try_recv() {
            if let ServerMessage::PageMeta { is_loading, .. } = &msg {
                self.is_loading = *is_loading;
            }
            self.renderer.handle_message(msg, wire_len);
        }
    }

    fn navigate(&mut self, url: &str) -> Result<(), String> {
        self.drain();
        self.is_loading = true;
        self.tx
            .send(ClientMessage::Navigate {
                url: url.to_string(),
            })
            .map_err(|_| "native WS writer closed".to_string())
    }

    fn snapshot(&mut self) -> ClientSnapshot {
        self.drain();
        let stats = self.renderer.stats();
        ClientSnapshot {
            frame_seq: stats.frame_seq,
            is_loading: self.is_loading,
            wire_bytes_total: stats.wire_bytes_total,
            fonts_cached: stats.fonts_cached as u64,
            images_cached: stats.images_cached as u64,
            pictures_cached: stats.pictures_cached as u64,
        }
    }

    fn capture_png(&mut self) -> Result<Vec<u8>, String> {
        self.drain();
        if std::env::var_os("BROWSISH_DUMP_SCENE").is_some()
            && let Some(scene) = &self.renderer.latest_scene
        {
            eprintln!(
                "=== Scene seq={} vp={}x{} dpr={} clear=0x{:08x} scrolls={} layers={} ===",
                scene.frame_seq,
                scene.viewport_w,
                scene.viewport_h,
                scene.dpr,
                scene.clear_color,
                scene.scroll_nodes.len(),
                scene.layers.len()
            );
            for s in &scene.scroll_nodes {
                eprintln!(
                    "  SCROLL id={} parent={} vp={:?} content={}x{} off=({},{})",
                    s.scroll_id, s.parent_scroll_id, s.viewport_rect, s.content_w, s.content_h, s.scroll_x, s.scroll_y
                );
            }
            for (i, l) in scene.layers.iter().enumerate() {
                eprintln!(
                    "  L[{i}] id={} kind={:?} scroll={} clip_scroll={} clip={:?} xform={:?} op={} blend={:?} blur={} bd_blur={}",
                    l.layer_id, l.kind, l.scroll_id, l.clip_scroll_id, l.clip_rect, l.transform, l.opacity, l.blend_mode, l.filter_blur_sigma, l.backdrop_blur_sigma
                );
            }
        }
        self.target.render_png(&mut self.renderer, self.dpr)
    }
}

enum FidelityDriver {
    Wasm {
        cdp: CdpClient,
        chrome_child: ProcessGroupChild,
        _profile_guard: TempDirGuard,
    },
    Native(NativeClient),
}

impl FidelityDriver {
    async fn connect(
        backend: SingleBackend,
        chrome_bin: &Path,
        server_port: u16,
        viewport: Viewport,
    ) -> Result<Self, String> {
        match backend {
            SingleBackend::Wasm => {
                let cdp_port = free_port().await;
                let stamp = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_micros();
                let profile_dir =
                    std::env::temp_dir().join(format!("browsish-fidelity-chrome-{stamp}"));
                let profile_guard = TempDirGuard(profile_dir.clone());

                let client_url = format!(
                    "http://127.0.0.1:{server_port}/?bare=1&dpr={}&sw=1",
                    viewport.dpr
                );
                let chrome_child = spawn_headless_chrome(
                    chrome_bin,
                    cdp_port,
                    viewport,
                    &client_url,
                    &profile_dir,
                )
                .await?;

                let ws_url = wait_for_cdp_ws(cdp_port).await?;
                let cdp = CdpClient::connect(&ws_url).await?;
                cdp.call(
                    "Emulation.setDeviceMetricsOverride",
                    json!({
                        "width": viewport.width,
                        "height": viewport.height,
                        "deviceScaleFactor": viewport.dpr,
                        "mobile": false,
                    }),
                )
                .await?;

                let boot_deadline = tokio::time::Instant::now() + Duration::from_secs(20);
                loop {
                    if tokio::time::Instant::now() > boot_deadline {
                        return Err("timed out waiting for browsish wasm client to connect".into());
                    }
                    if let Ok(state) = cdp
                        .eval(
                            "window.__browsish ? window.__browsish.getState() : null",
                            false,
                        )
                        .await
                        && state.get("connected").and_then(Value::as_bool) == Some(true)
                    {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(150)).await;
                }
                tokio::time::sleep(Duration::from_millis(600)).await;

                Ok(Self::Wasm {
                    cdp,
                    chrome_child,
                    _profile_guard: profile_guard,
                })
            }
            SingleBackend::Native => {
                let client = NativeClient::connect(server_port, viewport).await?;
                tokio::time::sleep(Duration::from_millis(300)).await;
                Ok(Self::Native(client))
            }
        }
    }

    async fn snapshot(&mut self) -> ClientSnapshot {
        match self {
            Self::Wasm { cdp, .. } => {
                let st = cdp
                    .eval("window.__browsish.getState()", false)
                    .await
                    .unwrap_or(Value::Null);
                ClientSnapshot {
                    frame_seq: st.get("frameSeq").and_then(Value::as_u64).unwrap_or(0),
                    is_loading: st
                        .get("isLoading")
                        .and_then(Value::as_bool)
                        .unwrap_or(true),
                    wire_bytes_total: st
                        .get("wireBytesTotal")
                        .and_then(Value::as_u64)
                        .unwrap_or(0),
                    fonts_cached: st.get("fontsCached").and_then(Value::as_u64).unwrap_or(0),
                    images_cached: st.get("imagesCached").and_then(Value::as_u64).unwrap_or(0),
                    pictures_cached: st
                        .get("picturesCached")
                        .and_then(Value::as_u64)
                        .unwrap_or(0),
                }
            }
            Self::Native(native) => native.snapshot(),
        }
    }

    async fn navigate(&mut self, url: &str) -> Result<(), String> {
        match self {
            Self::Wasm { cdp, .. } => {
                let nav_expr = format!("window.__browsish.navigate({})", json!(url));
                cdp.eval(&nav_expr, false).await?;
                Ok(())
            }
            Self::Native(native) => native.navigate(url),
        }
    }

    async fn capture_png(&mut self, name: &str) -> Result<Vec<u8>, String> {
        match self {
            Self::Wasm { cdp, .. } => {
                let cand_b64_val = cdp
                    .eval("window.__browsish.capturePngBase64()", true)
                    .await?;
                let cand_b64 = cand_b64_val
                    .as_str()
                    .ok_or_else(|| format!("{name}: capturePngBase64 returned non-string"))?;
                base64::engine::general_purpose::STANDARD
                    .decode(cand_b64)
                    .map_err(|e| format!("{name}: candidate base64 decode failed: {e}"))
            }
            Self::Native(native) => native.capture_png(),
        }
    }

    fn scene_violations(&self) -> Vec<SceneInvariantViolation> {
        match self {
            Self::Wasm { .. } => Vec::new(),
            Self::Native(native) => native
                .renderer
                .latest_scene
                .as_ref()
                .map(validate_cached_scene)
                .unwrap_or_default(),
        }
    }

    async fn shutdown(&mut self) {
        if let Self::Wasm { chrome_child, .. } = self {
            chrome_child.shutdown().await;
        }
    }
}

async fn run_backend_suite(
    backend: SingleBackend,
    multi_backend: bool,
    args: &Args,
    chrome_bin: &Path,
    server_port: u16,
    targets: &[(String, String)],
) -> Result<(Vec<Value>, f64, bool), String> {
    let viewport = Viewport::from_args(args);
    let mut driver = FidelityDriver::connect(backend, chrome_bin, server_port, viewport).await?;

    println!(
        "\n=== Backend: {} ===\n{:<28} {:>7} {:>6} {:>7} {:>7} {:>7} {:>9} {:>12}  Diff PNG",
        backend.as_str(),
        "Target",
        "SSIM",
        "MAE",
        "PSNR",
        ">12px%",
        ">32px%",
        "Wire KB",
        "f/i/dl"
    );
    println!("{}", "-".repeat(118));

    let mut reports = Vec::new();
    let mut failed_threshold = false;

    for (name, url) in targets {
        let before = driver.snapshot().await;
        driver.navigate(url).await?;

        let nav_start = tokio::time::Instant::now();
        let max_wait = Duration::from_secs(15);
        let settle = Duration::from_millis(args.settle_ms);
        let mut last_seq = before.frame_seq;
        let mut last_change = tokio::time::Instant::now();
        let mut saw_new_frame = false;

        while nav_start.elapsed() < max_wait {
            tokio::time::sleep(Duration::from_millis(100)).await;
            let st = driver.snapshot().await;
            if st.frame_seq != last_seq {
                last_seq = st.frame_seq;
                last_change = tokio::time::Instant::now();
                saw_new_frame = true;
            }
            if saw_new_frame && !st.is_loading && last_change.elapsed() >= settle {
                break;
            }
            if !st.is_loading && nav_start.elapsed() > Duration::from_millis(args.settle_ms * 2 + 1200)
            {
                break;
            }
        }

        let cand_png_bytes = driver.capture_png(name).await?;
        let violations = driver.scene_violations();
        if !violations.is_empty() {
            for v in &violations {
                eprintln!("[invariant violation] {name} layer {}: {}", v.layer_id, v.message);
            }
            if args.min_ssim.is_some() {
                failed_threshold = true;
            }
        }
        let ref_png_bytes = match capture_reference_png(server_port, viewport).await {
            Ok(bytes) => bytes,
            Err(err) => {
                driver.shutdown().await;
                return Err(format!("{name}: {err}"));
            }
        };

        let after = driver.snapshot().await;
        let delta_kb = (after.wire_bytes_total.saturating_sub(before.wire_bytes_total) as f64)
            / 1024.0;

        let ref_img = RgbaImage::decode_png(&ref_png_bytes)?;
        let cand_img = RgbaImage::decode_png(&cand_png_bytes)?;
        let m = compare(&ref_img, &cand_img)?;

        let png_name = if multi_backend {
            format!("{name}-{}.png", backend.as_str())
        } else {
            format!("{name}.png")
        };
        let triptych_path = args.out_dir.join(png_name);
        write_triptych_png(&triptych_path, &ref_img, &cand_img)?;

        if let Some(min_ssim) = args.min_ssim
            && m.ssim < min_ssim
        {
            failed_threshold = true;
        }

        let cache_str = format!(
            "{}f/{}i/{}dl",
            after.fonts_cached, after.images_cached, after.pictures_cached
        );
        println!(
            "{:<28} {:>7.4} {:>6.2} {:>6.1}dB {:>6.2}% {:>6.2}% {:>8.1} {:>12}  {}",
            name,
            m.ssim,
            m.mae,
            m.psnr_db,
            m.diff12_pct,
            m.diff32_pct,
            delta_kb,
            cache_str,
            triptych_path.display()
        );

        reports.push(json!({
            "backend": backend.as_str(),
            "name": name,
            "url": url,
            "width": m.width,
            "height": m.height,
            "ref_size": [ref_img.width, ref_img.height],
            "cand_size": [cand_img.width, cand_img.height],
            "ssim": (m.ssim * 10000.0).round() / 10000.0,
            "mae": (m.mae * 100.0).round() / 100.0,
            "psnr_db": (m.psnr_db * 100.0).round() / 100.0,
            "diff12_pct": (m.diff12_pct * 100.0).round() / 100.0,
            "diff32_pct": (m.diff32_pct * 100.0).round() / 100.0,
            "wire_kb": (delta_kb * 10.0).round() / 10.0,
            "fonts_cached": after.fonts_cached,
            "images_cached": after.images_cached,
            "display_lists_cached": after.pictures_cached,
            "invariant_violations": violations.iter().map(|v| format!("layer {}: {}", v.layer_id, v.message)).collect::<Vec<_>>(),
            "triptych_png": triptych_path.display().to_string(),
        }));
    }

    driver.shutdown().await;

    let avg_ssim = reports
        .iter()
        .filter_map(|r| r.get("ssim").and_then(Value::as_f64))
        .sum::<f64>()
        / (reports.len().max(1) as f64);
    println!("{}", "-".repeat(118));
    println!(
        "Mean SSIM [{}] across {} targets: {:.4}",
        backend.as_str(),
        reports.len(),
        avg_ssim
    );
    Ok((reports, avg_ssim, failed_threshold))
}

async fn run(args: Args) -> Result<(), String> {
    let chrome_bin = args.chrome_bin.clone().unwrap_or_else(default_chrome_bin);
    let backends: Vec<SingleBackend> = match args.backend {
        BackendArg::Wasm => vec![SingleBackend::Wasm],
        BackendArg::Native => vec![SingleBackend::Native],
        BackendArg::Both => vec![SingleBackend::Wasm, SingleBackend::Native],
    };
    let needs_wasm = backends.contains(&SingleBackend::Wasm);

    let single_bin = args.single_binary.clone();
    let server_bin = if let Some(ref sb) = single_bin {
        if !sb.exists() {
            return Err(format!("single-binary browsish not found at {}", sb.display()));
        }
        sb.clone()
    } else {
        let sb = resolve_server_bin(args.server_bin.clone());
        if !args.chromium_bin.exists() {
            return Err(format!(
                "patched headless_shell not found at {}",
                args.chromium_bin.display()
            ));
        }
        if !sb.exists() {
            return Err(format!(
                "browsish-server not found at {} (run `cargo build -p browsish-server`)",
                sb.display()
            ));
        }
        sb
    };
    if needs_wasm {
        ensure_client_dist_fresh(&args.client_dir)?;
    }

    std::fs::create_dir_all(&args.out_dir)
        .map_err(|e| format!("create out dir failed: {e}"))?;

    // 1. Start local static server for HTML/CSS fixtures (and offline WPT root if present)
    let fixture_listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("bind fixture server failed: {e}"))?;
    let fixture_port = fixture_listener.local_addr().unwrap().port();
    let fixture_router = Router::new().fallback_service(ServeDir::new(&args.fixtures_dir));
    let _fixture_task = tokio::spawn(async move {
        let _ = axum::serve(fixture_listener, fixture_router).await;
    });

    let mut _wpt_task = None;
    let wpt_port = if !args.no_wpt && args.wpt_root.exists() {
        let wpt_listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("bind wpt server failed: {e}"))?;
        let port = wpt_listener.local_addr().unwrap().port();
        let wpt_router = Router::new().fallback_service(ServeDir::new(&args.wpt_root));
        _wpt_task = Some(tokio::spawn(async move {
            let _ = axum::serve(wpt_listener, wpt_router).await;
        }));
        Some(port)
    } else {
        None
    };

    let targets = collect_targets(&args, fixture_port, wpt_port)?;
    if targets.is_empty() {
        return Err("no fidelity targets selected".into());
    }

    // 2. Start browsish-server pointing at patched headless_shell
    let server_port = free_port().await;
    let mut server_cmd = Command::new(&server_bin);
    server_cmd.env("BROWSISH_ENABLE_RASTER", "1");
    if args.urls.is_empty() {
        server_cmd.env("BROWSISH_OFFLINE", "1");
    }
    let server_stderr = if std::env::var("BROWSISH_DUMP_OPS").as_deref() == Ok("1") {
        Stdio::inherit()
    } else {
        Stdio::null()
    };
    server_cmd
        .arg("--listen")
        .arg(format!("127.0.0.1:{server_port}"))
        .arg("--start-url")
        .arg("about:blank");
    if single_bin.is_none() {
        server_cmd
            .arg("--client-dir")
            .arg(&args.client_dir)
            .arg("--chromium-bin")
            .arg(&args.chromium_bin);
    } else if args.client_dir.exists() {
        server_cmd.arg("--client-dir").arg(&args.client_dir);
    }
    server_cmd.stdout(Stdio::null()).stderr(server_stderr);
    let mut server_child = ProcessGroupChild::spawn(&mut server_cmd)
        .map_err(|e| format!("failed to launch browsish server: {e}"))?;

    let mut ready = false;
    for _ in 0..50 {
        if let Ok((200, _)) = http_get_bytes(server_port, "/healthz").await {
            ready = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if !ready {
        return Err("browsish-server failed to become healthy".into());
    }

    let multi_backend = backends.len() > 1;
    let mut all_reports = Vec::new();
    let mut per_backend_summary = serde_json::Map::new();
    let mut any_failed = false;

    for backend in &backends {
        let (reports, avg_ssim, failed) =
            run_backend_suite(*backend, multi_backend, &args, &chrome_bin, server_port, &targets)
                .await?;
        any_failed |= failed;
        per_backend_summary.insert(
            backend.as_str().to_string(),
            json!({
                "mean_ssim": (avg_ssim * 10000.0).round() / 10000.0,
                "targets": reports,
            }),
        );
        all_reports.extend(reports);
    }

    let overall_ssim = all_reports
        .iter()
        .filter_map(|r| r.get("ssim").and_then(Value::as_f64))
        .sum::<f64>()
        / (all_reports.len().max(1) as f64);

    let report_path = args.out_dir.join("report.json");
    let report_json = json!({
        "viewport": [args.width, args.height],
        "dpr": args.dpr,
        "backends": backends.iter().map(|b| b.as_str()).collect::<Vec<_>>(),
        "mean_ssim": (overall_ssim * 10000.0).round() / 10000.0,
        "by_backend": per_backend_summary,
        "targets": all_reports,
    });
    std::fs::write(
        &report_path,
        serde_json::to_string_pretty(&report_json).unwrap(),
    )
    .map_err(|e| format!("write report.json failed: {e}"))?;
    println!("Saved JSON report to {}", report_path.display());

    server_child.shutdown().await;

    if any_failed {
        return Err(format!(
            "one or more targets scored below --min-ssim {:.4}",
            args.min_ssim.unwrap()
        ));
    }
    Ok(())
}
