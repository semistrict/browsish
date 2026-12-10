use std::collections::HashMap;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rand::RngCore;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use url::Url;

use crate::config::StoredCloudSession;

#[derive(Debug, Clone)]
pub struct CloudAuthDiscovery {
    pub resource: String,
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    pub registration_endpoint: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudInstance {
    pub slug: String,
    pub instance_id: String,
    pub label: String,
    #[serde(default)]
    pub start_url: Option<String>,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub last_opened_at: u64,
    #[serde(default)]
    pub owned: bool,
    #[serde(default)]
    pub selected: bool,
    #[serde(default)]
    pub running: bool,
    #[serde(default)]
    pub active_clients: u32,
    pub read_write_url: String,
    #[serde(default)]
    pub read_url: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudInstanceList {
    #[serde(default)]
    pub selected_instance_id: Option<String>,
    #[serde(default)]
    pub instances: Vec<CloudInstance>,
}

#[derive(Debug)]
pub enum CloudApiError {
    Unauthorized,
    Other(String),
}

impl std::fmt::Display for CloudApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unauthorized => write!(f, "unauthorized"),
            Self::Other(s) => write!(f, "{s}"),
        }
    }
}

#[derive(Debug, Deserialize)]
struct ProtectedResourceMetadata {
    resource: String,
    #[serde(default)]
    authorization_servers: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct AuthorizationServerMetadata {
    authorization_endpoint: String,
    token_endpoint: String,
    registration_endpoint: String,
}

#[derive(Debug, Deserialize)]
struct DcrResponse {
    client_id: String,
}

#[derive(Debug, Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    expires_in: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct McpRpcResponse {
    #[serde(default)]
    result: Option<McpToolCallResult>,
    #[serde(default)]
    error: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
struct McpToolCallResult {
    #[serde(default)]
    content: Vec<McpContentItem>,
    #[serde(default, rename = "isError")]
    is_error: bool,
}

#[derive(Debug, Deserialize)]
struct McpContentItem {
    #[serde(default)]
    text: String,
}

pub fn build_http_client() -> Client {
    Client::builder()
        .timeout(Duration::from_secs(30))
        .user_agent("browsish-desktop/0.1 (macOS)")
        .build()
        .expect("failed to construct reqwest HTTP client")
}

pub fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn generate_pkce_pair() -> (String, String) {
    let mut verifier_bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut verifier_bytes);
    let verifier = URL_SAFE_NO_PAD.encode(verifier_bytes);
    let digest = Sha256::digest(verifier.as_bytes());
    let challenge = URL_SAFE_NO_PAD.encode(digest);
    (verifier, challenge)
}

fn random_state() -> String {
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Probe `<origin>/.well-known/oauth-protected-resource/mcp`.
/// Returns `Ok(None)` if this host is a direct `browsish-server` without Bouncer OAuth.
pub async fn discover_cloud_auth(
    client: &Client,
    origin: &str,
) -> Result<Option<CloudAuthDiscovery>, String> {
    let prm_url = format!(
        "{}/.well-known/oauth-protected-resource/mcp",
        origin.trim_end_matches('/')
    );
    let resp = match client
        .get(&prm_url)
        .timeout(Duration::from_secs(6))
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            tracing::debug!(%prm_url, %err, "cloud OAuth probe failed; assuming direct server");
            return Ok(None);
        }
    };
    if !resp.status().is_success() {
        return Ok(None);
    }
    let Ok(prm) = resp.json::<ProtectedResourceMetadata>().await else {
        return Ok(None);
    };
    let Some(issuer) = prm.authorization_servers.first() else {
        return Ok(None);
    };
    let as_url = format!(
        "{}/.well-known/oauth-authorization-server",
        issuer.trim_end_matches('/')
    );
    let as_resp = client
        .get(&as_url)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("failed to fetch OAuth server metadata: {e}"))?;
    if !as_resp.status().is_success() {
        return Err(format!(
            "OAuth server metadata returned HTTP {}",
            as_resp.status()
        ));
    }
    let meta = as_resp
        .json::<AuthorizationServerMetadata>()
        .await
        .map_err(|e| format!("invalid OAuth server metadata: {e}"))?;

    Ok(Some(CloudAuthDiscovery {
        resource: prm.resource,
        authorization_endpoint: meta.authorization_endpoint,
        token_endpoint: meta.token_endpoint,
        registration_endpoint: meta.registration_endpoint,
    }))
}

/// Opens `url` in the user's own browser. When Browsish itself is the default browser, `open` would
/// hand the URL straight back to this app (as a remote tab), so it goes to Safari instead.
pub fn open_system_browser(url: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let mut open = std::process::Command::new("open");
        if default_browser_is_this_app(url) {
            open.args(["-b", "com.apple.Safari"]);
        }
        open.arg(url)
            .spawn()
            .map_err(|e| format!("failed to open system browser: {e}"))?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = url;
        Err("system browser launch only implemented on macOS".to_owned())
    }
}

#[cfg(target_os = "macos")]
fn default_browser_is_this_app(url: &str) -> bool {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSBundle, NSString, NSURL};

    let Some(target) = NSURL::URLWithString(&NSString::from_str(url)) else {
        return false;
    };
    let Some(handler) = NSWorkspace::sharedWorkspace().URLForApplicationToOpenURL(&target) else {
        return false;
    };
    let path = |u: &NSURL| u.path().map(|p| p.to_string().trim_end_matches('/').to_owned());
    path(&handler).is_some() && path(&handler) == path(&NSBundle::mainBundle().bundleURL())
}

/// Interactive OAuth 2.1 + PKCE + Dynamic Client Registration login flow over a loopback callback.
pub async fn sign_in_interactive<F>(
    client: &Client,
    origin: &str,
    discovery: &CloudAuthDiscovery,
    open_browser: F,
) -> Result<StoredCloudSession, String>
where
    F: FnOnce(&str) -> Result<(), String>,
{
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("failed to bind OAuth loopback listener: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("failed to read loopback port: {e}"))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}/callback");

    // RFC 7591 Dynamic Client Registration (public PKCE native client)
    let reg_body = serde_json::json!({
        "client_name": "Browsish",
        "redirect_uris": [redirect_uri],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none"
    });
    let reg_resp = client
        .post(&discovery.registration_endpoint)
        .json(&reg_body)
        .send()
        .await
        .map_err(|e| format!("OAuth client registration failed: {e}"))?;
    if !reg_resp.status().is_success() {
        let status = reg_resp.status();
        let text = reg_resp.text().await.unwrap_or_default();
        return Err(format!("OAuth client registration failed ({status}): {text}"));
    }
    let reg: DcrResponse = reg_resp
        .json()
        .await
        .map_err(|e| format!("invalid OAuth registration response: {e}"))?;

    let (code_verifier, code_challenge) = generate_pkce_pair();
    let expected_state = random_state();

    let mut auth_url = Url::parse(&discovery.authorization_endpoint)
        .map_err(|e| format!("invalid authorization_endpoint: {e}"))?;
    auth_url
        .query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", &reg.client_id)
        .append_pair("redirect_uri", &redirect_uri)
        .append_pair("scope", "openid offline_access")
        .append_pair("state", &expected_state)
        .append_pair("code_challenge", &code_challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("resource", &discovery.resource);

    open_browser(auth_url.as_str())?;

    // Wait up to 5 minutes for the user to finish signing in via browser.
    let code = tokio::time::timeout(
        Duration::from_secs(300),
        wait_for_oauth_callback(&listener, &expected_state),
    )
    .await
    .map_err(|_| "sign-in timed out after 5 minutes".to_owned())??;

    // Exchange authorization code for ML-DSA-65 JWT access token + refresh token.
    let mut form = HashMap::new();
    form.insert("grant_type", "authorization_code");
    form.insert("code", code.as_str());
    form.insert("redirect_uri", redirect_uri.as_str());
    form.insert("client_id", reg.client_id.as_str());
    form.insert("code_verifier", code_verifier.as_str());
    form.insert("resource", discovery.resource.as_str());

    let tok_resp = client
        .post(&discovery.token_endpoint)
        .form(&form)
        .send()
        .await
        .map_err(|e| format!("token exchange request failed: {e}"))?;
    if !tok_resp.status().is_success() {
        let status = tok_resp.status();
        let text = tok_resp.text().await.unwrap_or_default();
        return Err(format!("token exchange failed ({status}): {text}"));
    }
    let tok: TokenResponse = tok_resp
        .json()
        .await
        .map_err(|e| format!("invalid token response: {e}"))?;

    let expires_at_unix = now_unix_secs().saturating_add(tok.expires_in.unwrap_or(3600));
    Ok(StoredCloudSession {
        origin: origin.trim_end_matches('/').to_owned(),
        client_id: reg.client_id,
        token_endpoint: discovery.token_endpoint.clone(),
        resource: discovery.resource.clone(),
        access_token: tok.access_token,
        refresh_token: tok.refresh_token,
        expires_at_unix,
        last_instance_slug: None,
    })
}

async fn wait_for_oauth_callback(
    listener: &TcpListener,
    expected_state: &str,
) -> Result<String, String> {
    loop {
        let (mut stream, _) = listener
            .accept()
            .await
            .map_err(|e| format!("loopback accept failed: {e}"))?;
        let mut buf = vec![0u8; 8192];
        let n = stream
            .read(&mut buf)
            .await
            .map_err(|e| format!("loopback read failed: {e}"))?;
        let req_text = String::from_utf8_lossy(&buf[..n]);
        let first_line = req_text.lines().next().unwrap_or("");
        let path = first_line.split_whitespace().nth(1).unwrap_or("/");
        if !path.starts_with("/callback") {
            let _ = stream
                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await;
            continue;
        }
        let parsed = Url::parse(&format!("http://127.0.0.1{path}"))
            .map_err(|e| format!("invalid callback URL: {e}"))?;
        let params: HashMap<String, String> = parsed.query_pairs().into_owned().collect();

        if let Some(err) = params.get("error") {
            let desc = params
                .get("error_description")
                .map(String::as_str)
                .unwrap_or("");
            let body = format!(
                "<!doctype html><html><body style='font-family:-apple-system,sans-serif;padding:40px;background:#111;color:#eee'><h2>Sign-in failed</h2><p>{err}: {desc}</p></body></html>"
            );
            let resp = format!(
                "HTTP/1.1 400 Bad Request\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            return Err(format!("OAuth error: {err} {desc}"));
        }

        let state = params.get("state").map(String::as_str).unwrap_or("");
        if state != expected_state {
            let body = "State mismatch";
            let resp = format!(
                "HTTP/1.1 400 Bad Request\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            return Err("OAuth state mismatch".to_owned());
        }

        let Some(code) = params.get("code").cloned() else {
            return Err("OAuth callback missing authorization code".to_owned());
        };

        let body = "<!doctype html><html><body style='font-family:-apple-system,sans-serif;padding:48px;text-align:center;background:#0f1117;color:#eef2f7'><h2>Signed in to Browsish</h2><p style='color:#94a3b8'>You can close this tab and return to Browsish Desktop.</p><script>setTimeout(()=>window.close(),600)</script></body></html>";
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = stream.write_all(resp.as_bytes()).await;
        return Ok(code);
    }
}

pub async fn refresh_session(
    client: &Client,
    session: &StoredCloudSession,
) -> Result<StoredCloudSession, String> {
    let Some(refresh_token) = session.refresh_token.as_deref() else {
        return Err("no refresh token available".to_owned());
    };
    let mut form = HashMap::new();
    form.insert("grant_type", "refresh_token");
    form.insert("refresh_token", refresh_token);
    form.insert("client_id", session.client_id.as_str());
    form.insert("resource", session.resource.as_str());

    let resp = client
        .post(&session.token_endpoint)
        .form(&form)
        .send()
        .await
        .map_err(|e| format!("token refresh request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("token refresh returned HTTP {}", resp.status()));
    }
    let tok: TokenResponse = resp
        .json()
        .await
        .map_err(|e| format!("invalid refresh response: {e}"))?;
    let expires_at_unix = now_unix_secs().saturating_add(tok.expires_in.unwrap_or(3600));
    Ok(StoredCloudSession {
        origin: session.origin.clone(),
        client_id: session.client_id.clone(),
        token_endpoint: session.token_endpoint.clone(),
        resource: session.resource.clone(),
        access_token: tok.access_token,
        refresh_token: tok.refresh_token.or_else(|| session.refresh_token.clone()),
        expires_at_unix,
        last_instance_slug: session.last_instance_slug.clone(),
    })
}

async fn call_mcp_tool(
    client: &Client,
    origin: &str,
    access_token: &str,
    name: &str,
    arguments: serde_json::Value,
) -> Result<String, CloudApiError> {
    let mcp_url = format!("{}/mcp", origin.trim_end_matches('/'));
    let payload = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": name,
            "arguments": arguments
        }
    });
    let resp = client
        .post(&mcp_url)
        .bearer_auth(access_token)
        .header("Accept", "application/json, text/event-stream")
        .json(&payload)
        .send()
        .await
        .map_err(|e| CloudApiError::Other(format!("MCP request failed: {e}")))?;

    if resp.status().as_u16() == 401 {
        return Err(CloudApiError::Unauthorized);
    }
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(CloudApiError::Other(format!(
            "MCP {name} failed ({status}): {body}"
        )));
    }
    let rpc: McpRpcResponse = resp
        .json()
        .await
        .map_err(|e| CloudApiError::Other(format!("invalid MCP JSON-RPC response: {e}")))?;
    if let Some(err) = rpc.error {
        return Err(CloudApiError::Other(format!("MCP error: {err}")));
    }
    let res = rpc
        .result
        .ok_or_else(|| CloudApiError::Other("MCP response missing result".to_owned()))?;
    let text = res
        .content
        .into_iter()
        .map(|c| c.text)
        .collect::<Vec<_>>()
        .join("\n");
    if res.is_error {
        return Err(CloudApiError::Other(format!("MCP tool error: {text}")));
    }
    Ok(text)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudBrowserStatus {
    pub browser: CloudInstance,
    #[serde(default)]
    pub tabs: Vec<CloudRemoteTab>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudBrowserResetResult {
    pub browser: CloudInstance,
    #[serde(default)]
    pub reset: bool,
}

pub async fn get_browser(
    client: &Client,
    origin: &str,
    access_token: &str,
    wake: bool,
) -> Result<CloudBrowserStatus, CloudApiError> {
    let text = call_mcp_tool(
        client,
        origin,
        access_token,
        "browsish_get_browser",
        serde_json::json!({ "wake": wake }),
    )
    .await?;
    serde_json::from_str(&text)
        .map_err(|e| CloudApiError::Other(format!("invalid get_browser payload: {e}")))
}

pub async fn reset_browser(
    client: &Client,
    origin: &str,
    access_token: &str,
) -> Result<CloudBrowserResetResult, CloudApiError> {
    let text = call_mcp_tool(
        client,
        origin,
        access_token,
        "browsish_reset_browser",
        serde_json::json!({}),
    )
    .await?;
    serde_json::from_str(&text)
        .map_err(|e| CloudApiError::Other(format!("invalid reset_browser payload: {e}")))
}

pub async fn list_instances(
    client: &Client,
    origin: &str,
    access_token: &str,
) -> Result<CloudInstanceList, CloudApiError> {
    let text = call_mcp_tool(
        client,
        origin,
        access_token,
        "browsish_list_instances",
        serde_json::json!({}),
    )
    .await?;
    serde_json::from_str(&text)
        .map_err(|e| CloudApiError::Other(format!("invalid list_instances payload: {e}")))
}

pub async fn create_instance(
    client: &Client,
    origin: &str,
    access_token: &str,
    label: Option<&str>,
    wake: bool,
) -> Result<CloudInstance, CloudApiError> {
    let mut args = serde_json::Map::new();
    if let Some(l) = label.filter(|s| !s.trim().is_empty()) {
        args.insert("label".to_owned(), serde_json::json!(l.trim()));
    }
    args.insert("select".to_owned(), serde_json::json!(true));
    args.insert("wake".to_owned(), serde_json::json!(wake));
    let text = call_mcp_tool(
        client,
        origin,
        access_token,
        "browsish_create_instance",
        serde_json::Value::Object(args),
    )
    .await?;
    serde_json::from_str(&text)
        .map_err(|e| CloudApiError::Other(format!("invalid create_instance payload: {e}")))
}

#[derive(Debug, Clone, Deserialize)]
pub struct CloudRemoteTab {
    pub tab_id: u32,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub is_loading: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstanceStatusPayload {
    #[serde(default)]
    tabs: Vec<CloudRemoteTab>,
}

pub async fn get_instance_tabs(
    client: &Client,
    origin: &str,
    access_token: &str,
    slug: &str,
) -> Result<Vec<CloudRemoteTab>, CloudApiError> {
    let text = call_mcp_tool(
        client,
        origin,
        access_token,
        "browsish_get_instance_status",
        serde_json::json!({ "instance": slug }),
    )
    .await?;
    let payload: InstanceStatusPayload = serde_json::from_str(&text)
        .map_err(|e| CloudApiError::Other(format!("invalid instance status payload: {e}")))?;
    Ok(payload.tabs)
}

pub fn pick_preferred_instance<'a>(
    list: &'a CloudInstanceList,
    preferred_slug: Option<&str>,
) -> Option<&'a CloudInstance> {
    if let Some(slug) = preferred_slug {
        if let Some(inst) = list.instances.iter().find(|i| i.slug == slug) {
            return Some(inst);
        }
    }
    if let Some(sel_id) = list.selected_instance_id.as_deref() {
        if let Some(inst) = list.instances.iter().find(|i| i.instance_id == sel_id) {
            return Some(inst);
        }
    }
    if let Some(inst) = list.instances.iter().find(|i| i.selected) {
        return Some(inst);
    }
    list.instances
        .iter()
        .max_by_key(|i| (i.running, i.last_opened_at, i.created_at))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_challenge_matches_rfc7636_sha256() {
        let (verifier, challenge) = generate_pkce_pair();
        assert_eq!(verifier.len(), 43);
        let expected = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        assert_eq!(challenge, expected);
    }

    #[test]
    fn picks_preferred_or_selected_cloud_instance() {
        let json = r#"{
            "selectedInstanceId": "u1-inst-2",
            "instances": [
                {"slug":"browser-1","instanceId":"u1-inst-1","label":"Personal","running":false,"selected":false,"readWriteUrl":"https://browsish.semistrict.com/i/tok1/"},
                {"slug":"browser-2","instanceId":"u1-inst-2","label":"Work","running":true,"selected":true,"readWriteUrl":"https://browsish.semistrict.com/i/tok2/"}
            ]
        }"#;
        let list: CloudInstanceList = serde_json::from_str(json).unwrap();
        assert_eq!(
            pick_preferred_instance(&list, None).unwrap().slug,
            "browser-2"
        );
        assert_eq!(
            pick_preferred_instance(&list, Some("browser-1"))
                .unwrap()
                .slug,
            "browser-1"
        );
    }
}
