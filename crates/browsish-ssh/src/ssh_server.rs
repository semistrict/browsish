use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use russh::keys::ssh_key::private::Ed25519Keypair;
use russh::keys::ssh_key::{HashAlg, PrivateKey};
use russh::server::{Auth, ChannelOpenHandle, Handler, Msg, Server as _, Session, VerifiedPublicKey};
use russh::{Channel, ChannelId, MethodKind, MethodSet, Pty};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;

use crate::auth::VerifiedSshClient;
use crate::session::{PtyCommand, SessionTarget, run_ssh_browser_session};

#[derive(Clone)]
pub struct SshServerConfig {
    pub listen: SocketAddr,
    pub target: SessionTarget,
    pub host_key_seed: Option<String>,
    pub allow_no_auth: bool,
}

/// Derives a deterministic Ed25519 SSH host key from a secret seed so `known_hosts`
/// stays stable across container restarts and deployments.
pub fn derive_host_key(seed: Option<&str>) -> PrivateKey {
    let mut seed_bytes = [0u8; 32];
    if let Some(s) = seed.filter(|s| !s.is_empty()) {
        let mut h = Sha256::new();
        h.update(b"browsish:ssh-host-key:v1:");
        h.update(s.as_bytes());
        seed_bytes.copy_from_slice(&h.finalize());
    } else {
        // Ephemeral dev key derived from process entropy when no seed is configured.
        let mut h = Sha256::new();
        h.update(b"browsish:ssh-ephemeral:");
        h.update(std::process::id().to_le_bytes());
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        h.update(nanos.to_le_bytes());
        seed_bytes.copy_from_slice(&h.finalize());
    }
    let keypair = Ed25519Keypair::from_seed(&seed_bytes);
    PrivateKey::from(keypair)
}

pub async fn run_ssh_server(cfg: SshServerConfig) -> Result<(), String> {
    let host_key = derive_host_key(cfg.host_key_seed.as_deref());
    let fp = host_key.fingerprint(HashAlg::Sha256);
    tracing::info!(addr = %cfg.listen, host_key_fingerprint = %fp, "browsish-ssh listening");

    let mut methods = MethodSet::empty();
    methods.push(MethodKind::PublicKey);
    if cfg.allow_no_auth {
        methods.push(MethodKind::None);
    }

    let russh_cfg = Arc::new(russh::server::Config {
        inactivity_timeout: Some(Duration::from_secs(3600)),
        auth_rejection_time: Duration::from_millis(200),
        auth_rejection_time_initial: Some(Duration::from_millis(0)),
        keys: vec![host_key],
        methods,
        keepalive_interval: Some(Duration::from_secs(20)),
        keepalive_max: 6,
        ..Default::default()
    });

    let mut server = BrowsishSshServer {
        target: cfg.target,
        allow_no_auth: cfg.allow_no_auth,
    };

    server
        .run_on_address(russh_cfg, cfg.listen)
        .await
        .map_err(|e| format!("SSH server error: {e}"))
}

#[derive(Clone)]
struct BrowsishSshServer {
    target: SessionTarget,
    allow_no_auth: bool,
}

impl russh::server::Server for BrowsishSshServer {
    type Handler = BrowsishSshHandler;

    fn new_client(&mut self, peer_addr: Option<SocketAddr>) -> Self::Handler {
        tracing::debug!(?peer_addr, "new SSH client connection");
        BrowsishSshHandler {
            target: self.target.clone(),
            allow_no_auth: self.allow_no_auth,
            client: None,
            pty_sizes: HashMap::new(),
            channels: HashMap::new(),
        }
    }
}

struct BrowsishSshHandler {
    target: SessionTarget,
    allow_no_auth: bool,
    client: Option<VerifiedSshClient>,
    pty_sizes: HashMap<ChannelId, (u16, u16)>,
    channels: HashMap<ChannelId, mpsc::Sender<PtyCommand>>,
}

impl BrowsishSshHandler {
    fn start_channel_session(
        &mut self,
        channel: ChannelId,
        initial_url: Option<String>,
        session: &mut Session,
    ) {
        let Some(client) = self.client.clone() else {
            let _ = session.channel_failure(channel);
            return;
        };
        let (cols, rows) = self.pty_sizes.get(&channel).copied().unwrap_or((120, 36));
        let (cmd_tx, cmd_rx) = mpsc::channel::<PtyCommand>(128);
        let (out_tx, mut out_rx) = mpsc::channel::<Vec<u8>>(64);
        self.channels.insert(channel, cmd_tx);

        let handle = session.handle();
        let target = self.target.clone();

        // Pump rendered terminal frames back to the SSH channel in <=16 KiB chunks so large
        // full-screen redraws never exceed standard OpenSSH max packet sizes.
        tokio::spawn(async move {
            'outer: while let Some(bytes) = out_rx.recv().await {
                for chunk in bytes.chunks(16_384) {
                    if handle.data(channel, chunk.to_vec()).await.is_err() {
                        break 'outer;
                    }
                }
            }
            let _ = handle.exit_status_request(channel, 0).await;
            let _ = handle.eof(channel).await;
            let _ = handle.close(channel).await;
        });

        tokio::spawn(async move {
            run_ssh_browser_session(target, client, initial_url, cols, rows, cmd_rx, out_tx).await;
        });

        let _ = session.channel_success(channel);
    }
}

impl Handler for BrowsishSshHandler {
    type Error = russh::Error;

    async fn auth_none(&mut self, user: &str) -> Result<Auth, Self::Error> {
        if !self.allow_no_auth {
            let mut methods = MethodSet::empty();
            methods.push(MethodKind::PublicKey);
            return Ok(Auth::Reject {
                proceed_with_methods: Some(methods),
                partial_success: false,
            });
        }
        self.client = Some(VerifiedSshClient {
            ssh_username: user.to_owned(),
            fingerprint: "SHA256:local-no-auth".to_owned(),
            public_key: String::new(),
        });
        Ok(Auth::Accept)
    }

    async fn auth_publickey(
        &mut self,
        user: &str,
        key: VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        // russh only calls auth_publickey AFTER verifying the client's cryptographic signature.
        let fingerprint = key.public_key.fingerprint(HashAlg::Sha256).to_string();
        let public_key = key.public_key.to_openssh().unwrap_or_default();
        tracing::info!(user, %fingerprint, "verified SSH public key");
        self.client = Some(VerifiedSshClient {
            ssh_username: user.to_owned(),
            fingerprint,
            public_key,
        });
        Ok(Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        _channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        let _ = reply.accept().await;
        Ok(())
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _term: &str,
        col_width: u32,
        row_height: u32,
        _pix_width: u32,
        _pix_height: u32,
        _modes: &[(Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let cols = (col_width as u16).clamp(20, 400);
        let rows = (row_height as u16).clamp(6, 200);
        self.pty_sizes.insert(channel, (cols, rows));
        let _ = session.channel_success(channel);
        Ok(())
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.start_channel_session(channel, None, session);
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let arg = String::from_utf8_lossy(data).trim().to_owned();
        let initial_url = if arg.is_empty() { None } else { Some(arg) };
        self.start_channel_session(channel, initial_url, session);
        Ok(())
    }

    async fn window_change_request(
        &mut self,
        channel: ChannelId,
        col_width: u32,
        row_height: u32,
        _pix_width: u32,
        _pix_height: u32,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        let cols = (col_width as u16).clamp(20, 400);
        let rows = (row_height as u16).clamp(6, 200);
        self.pty_sizes.insert(channel, (cols, rows));
        if let Some(tx) = self.channels.get(&channel) {
            let _ = tx.try_send(PtyCommand::Resize { cols, rows });
        }
        Ok(())
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        if let Some(tx) = self.channels.get(&channel) {
            let _ = tx.try_send(PtyCommand::Input(data.to_vec()));
        }
        Ok(())
    }

    async fn channel_eof(
        &mut self,
        channel: ChannelId,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        if let Some(tx) = self.channels.remove(&channel) {
            let _ = tx.try_send(PtyCommand::Close);
        }
        Ok(())
    }

    async fn channel_close(
        &mut self,
        channel: ChannelId,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        if let Some(tx) = self.channels.remove(&channel) {
            let _ = tx.try_send(PtyCommand::Close);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_key_derivation_is_deterministic() {
        let k1 = derive_host_key(Some("test-seed-123"));
        let k2 = derive_host_key(Some("test-seed-123"));
        let k3 = derive_host_key(Some("other-seed-456"));
        assert_eq!(
            k1.fingerprint(HashAlg::Sha256),
            k2.fingerprint(HashAlg::Sha256)
        );
        assert_ne!(
            k1.fingerprint(HashAlg::Sha256),
            k3.fingerprint(HashAlg::Sha256)
        );
    }
}
