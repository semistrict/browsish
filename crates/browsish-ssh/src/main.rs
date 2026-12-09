use std::net::SocketAddr;

use clap::Parser;
use tracing_subscriber::EnvFilter;

use browsish_ssh::auth::AuthClient;
use browsish_ssh::session::SessionTarget;
use browsish_ssh::ssh_server::{SshServerConfig, run_ssh_server};

#[derive(Parser, Debug)]
#[command(
    name = "browsish-ssh",
    about = "SSH terminal browser for Browsish rendering BVS vector scenes to half-block, ASCII, and Braille"
)]
struct Args {
    /// TCP address to listen on for SSH connections (e.g. 0.0.0.0:4750 or 127.0.0.1:2222).
    #[arg(long, env = "BROWSISH_SSH_LISTEN", default_value = "127.0.0.1:2222")]
    listen: SocketAddr,

    /// Direct upstream BVS WebSocket URL for local/dev mode (e.g. ws://127.0.0.1:4747/ws).
    #[arg(long, env = "BROWSISH_SSH_UPSTREAM")]
    upstream: Option<String>,

    /// Cloud Worker origin for GitHub SSH public-key auth & user browser resolution
    /// (e.g. https://browsish.semistrict.com).
    #[arg(long, env = "BROWSISH_SSH_AUTH_API")]
    auth_api: Option<String>,

    /// Shared secret authenticating internal SSH resolve/poll calls to the Worker.
    #[arg(long, env = "BROWSISH_SSH_INTERNAL_SECRET")]
    internal_secret: Option<String>,

    /// Secret seed used to derive a stable Ed25519 SSH host key across restarts.
    #[arg(long, env = "BROWSISH_SSH_HOST_KEY_SEED")]
    host_key_seed: Option<String>,

    /// Allow `none` SSH auth in local dev mode (disabled automatically when --auth-api is used).
    #[arg(long, env = "BROWSISH_SSH_ALLOW_NO_AUTH", default_value_t = false)]
    allow_no_auth: bool,
}

#[tokio::main]
async fn main() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .try_init();

    let args = Args::parse();

    let (target, allow_no_auth) = if let Some(auth_api) = args.auth_api.filter(|s| !s.is_empty()) {
        let secret = args
            .internal_secret
            .filter(|s| !s.is_empty())
            .expect("--internal-secret (or BROWSISH_SSH_INTERNAL_SECRET) is required with --auth-api");
        let client = AuthClient::new(auth_api, secret).expect("failed to configure SSH auth client");
        (SessionTarget::CloudAuth(client), false)
    } else {
        let upstream = args
            .upstream
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "ws://127.0.0.1:4747/ws".to_owned());
        (SessionTarget::DirectWs(upstream), args.allow_no_auth)
    };

    let cfg = SshServerConfig {
        listen: args.listen,
        target,
        host_key_seed: args.host_key_seed,
        allow_no_auth,
    };

    if let Err(err) = run_ssh_server(cfg).await {
        tracing::error!(%err, "browsish-ssh exited with error");
        std::process::exit(1);
    }
}
