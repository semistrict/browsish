use std::time::Duration;

use serde::{Deserialize, Serialize};

pub const INTERNAL_SSH_SECRET_HEADER: &str = "X-Browsish-Internal-Secret";

#[derive(Debug, Clone)]
pub struct VerifiedSshClient {
    pub ssh_username: String,
    pub fingerprint: String,
    pub public_key: String,
}

#[derive(Debug, Clone)]
pub struct AuthClient {
    http: reqwest::Client,
    api_base: String,
    internal_secret: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ResolveRequest<'a> {
    fingerprint: &'a str,
    public_key: &'a str,
    ssh_username: &'a str,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ResolveResponse {
    Linked {
        #[serde(rename = "wsUrl")]
        ws_url: String,
        #[serde(default)]
        email: Option<String>,
        #[serde(rename = "githubUsername", default)]
        github_username: Option<String>,
    },
    Pending {
        code: String,
        #[serde(rename = "approveUrl")]
        approve_url: String,
        #[serde(rename = "pollToken")]
        poll_token: String,
        #[serde(rename = "githubUsername", default)]
        github_username: Option<String>,
        #[serde(rename = "githubVerified", default)]
        github_verified: bool,
        #[serde(rename = "expiresInSec", default = "default_expires")]
        expires_in_sec: u64,
    },
    Denied {
        reason: String,
    },
}

fn default_expires() -> u64 {
    600
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum PollResponse {
    Pending,
    Approved {
        #[serde(rename = "wsUrl")]
        ws_url: String,
        #[serde(default)]
        email: Option<String>,
        #[serde(rename = "githubUsername", default)]
        github_username: Option<String>,
    },
    Expired,
    Denied {
        reason: String,
    },
}

impl AuthClient {
    pub fn new(api_base: String, internal_secret: String) -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .user_agent("browsish-ssh/0.1")
            .build()
            .map_err(|e| format!("failed to build auth HTTP client: {e}"))?;
        Ok(Self {
            http,
            api_base: api_base.trim_end_matches('/').to_owned(),
            internal_secret,
        })
    }

    pub async fn resolve(&self, client: &VerifiedSshClient) -> Result<ResolveResponse, String> {
        let url = format!("{}/internal/ssh/resolve", self.api_base);
        let resp = self
            .http
            .post(&url)
            .header(INTERNAL_SSH_SECRET_HEADER, &self.internal_secret)
            .json(&ResolveRequest {
                fingerprint: &client.fingerprint,
                public_key: &client.public_key,
                ssh_username: &client.ssh_username,
            })
            .send()
            .await
            .map_err(|e| format!("auth resolve request failed: {e}"))?;

        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(format!("auth resolve returned HTTP {status}: {body}"));
        }
        resp.json::<ResolveResponse>()
            .await
            .map_err(|e| format!("invalid auth resolve JSON: {e}"))
    }

    pub async fn poll_challenge(
        &self,
        code: &str,
        poll_token: &str,
    ) -> Result<PollResponse, String> {
        let mut url = reqwest::Url::parse(&format!(
            "{}/internal/ssh/challenge/{}",
            self.api_base, code
        ))
        .map_err(|e| format!("invalid poll URL: {e}"))?;
        url.query_pairs_mut().append_pair("poll_token", poll_token);

        let resp = self
            .http
            .get(url)
            .header(INTERNAL_SSH_SECRET_HEADER, &self.internal_secret)
            .send()
            .await
            .map_err(|e| format!("challenge poll request failed: {e}"))?;

        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(format!("challenge poll returned HTTP {status}: {body}"));
        }
        resp.json::<PollResponse>()
            .await
            .map_err(|e| format!("invalid challenge poll JSON: {e}"))
    }
}

/// Renders the first-time SSH key sign-in & GitHub verification prompt with a clickable
/// OSC 8 hyperlink and plain URL fallback.
pub fn render_signin_screen(
    client: &VerifiedSshClient,
    approve_url: &str,
    github_username: Option<&str>,
    github_verified: bool,
    spinner_tick: usize,
) -> String {
    const SPINNER: &[&str] = &["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
    let spin = SPINNER[spinner_tick % SPINNER.len()];

    let gh_line = match (github_username, github_verified) {
        (Some(user), true) => format!(
            "  \x1b[32m✓\x1b[0m GitHub key verified for \x1b[1m@{user}\x1b[0m (github.com/{user}.keys)\r\n"
        ),
        (Some(user), false) => format!(
            "  \x1b[33m•\x1b[0m SSH user: \x1b[1m{user}\x1b[0m (link with your GitHub key on the sign-in page)\r\n"
        ),
        _ => String::new(),
    };

    // OSC 8 clickable hyperlink supported by Ghostty, iTerm2, Kitty, WezTerm, Alacritty, GNOME Terminal.
    let clickable = format!("\x1b]8;;{approve_url}\x1b\\\x1b[1;36;4m{approve_url}\x1b[0m\x1b]8;;\x1b\\");

    format!(
        "\x1b[?25l\x1b[2J\x1b[H\r\n\
         \x1b[1;34m  browsish · SSH Terminal Browser\x1b[0m\r\n\
         \x1b[90m  ────────────────────────────────────────────────────────────\x1b[0m\r\n\r\n\
         \x1b[37m  SSH Key:\x1b[0m  \x1b[1m{fp}\x1b[0m\r\n\
         {gh_line}\r\n\
         \x1b[37m  First-time sign-in required to associate this SSH public key:\x1b[0m\r\n\r\n\
           {clickable}\r\n\r\n\
         \x1b[90m  Once approved, this key is remembered for future `ssh` sessions.\x1b[0m\r\n\
         \x1b[36m  {spin}\x1b[0m \x1b[37mWaiting for browser sign-in...\x1b[0m \x1b[90m(Ctrl+C to cancel)\x1b[0m\r\n",
        fp = client.fingerprint,
    )
}
