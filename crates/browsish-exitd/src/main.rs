use std::net::SocketAddr;

use clap::Parser;
use tokio::net::TcpListener;
use tracing::info;

use browsish_exitd::{ExitdState, build_router};

#[derive(Debug, Parser)]
#[command(name = "browsish-exitd", about = "Container TUN exit-node daemon for Browsish desktop app")]
struct Args {
    #[arg(long, default_value = "0.0.0.0:4749")]
    listen: SocketAddr,
    #[arg(long, default_value = "exit0")]
    tun: String,
    #[arg(long, default_value_t = 1000)]
    chrome_uid: u32,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "browsish_exitd=info".into()),
        )
        .init();

    let args = Args::parse();
    let state = ExitdState::new(&args.tun, args.chrome_uid);
    let app = build_router(state.clone());

    let listener = TcpListener::bind(args.listen).await?;
    info!(listen = %args.listen, tun = %args.tun, chrome_uid = args.chrome_uid, "browsish-exitd listening");

    let shutdown_state = state.clone();
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            shutdown_signal().await;
            info!("shutting down browsish-exitd and cleaning up routes");
            shutdown_state.shutdown_active().await;
        })
        .await?;

    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}
