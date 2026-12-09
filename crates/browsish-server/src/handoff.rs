//! End-to-end encrypted session handoff (`Loopin <-> Browsish v1`).
//!
//! The container holds an ephemeral in-memory P-256 ECDH keypair generated on
//! startup. The Cloudflare Worker proxies `/api/handoff/pubkey` and
//! `/api/handoff/session` verbatim without ever holding the private key or
//! decrypting session cookies/storage.

use std::ffi::c_char;
use std::sync::Arc;
use std::time::Duration;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{StatusCode, header};
use axum::response::IntoResponse;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bvs_producer_chromium::ChromiumSession;
use hkdf::Hkdf;
use p256::elliptic_curve::sec1::ToEncodedPoint;
use p256::{PublicKey, SecretKey};
use rand_core::OsRng;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::{AppState, ProducerBackend, TabEntry, inproc_tab_handles, multiplayer, now_epoch_ms};

pub const HANDOFF_VERSION: u32 = 1;
pub const HANDOFF_SUITE: &str = "ECDH-P256+HKDF-SHA256+AES-256-GCM";
pub const MAX_PAYLOAD_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_CLOCK_SKEW_MS: i64 = 5 * 60 * 1000;

const KID_PREFIX: &[u8] = b"browsish-handoff-v1:kid:";
const SALT_PREFIX: &[u8] = b"browsish-handoff-v1:salt:";
const HKDF_INFO: &[u8] = b"browsish-handoff-v1:aes-256-gcm";
const AAD_PREFIX: &str = "browsish-handoff-v1:aad:";
const SEED_HOST_TIMEOUT: Duration = Duration::from_secs(60);

pub struct HandoffKeypair {
    secret_key: SecretKey,
    public_key_bytes: [u8; 65],
    public_key_b64: String,
    key_id: String,
}

impl HandoffKeypair {
    pub fn generate() -> Self {
        Self::from_secret_key(SecretKey::random(&mut OsRng))
    }

    pub fn from_secret_key(secret_key: SecretKey) -> Self {
        let encoded = secret_key.public_key().to_encoded_point(false);
        let raw = encoded.as_bytes();
        assert_eq!(
            raw.len(),
            65,
            "uncompressed P-256 SEC1 point must be 65 bytes"
        );
        assert_eq!(
            raw[0], 0x04,
            "uncompressed P-256 SEC1 point must start with 0x04"
        );
        let mut public_key_bytes = [0u8; 65];
        public_key_bytes.copy_from_slice(raw);

        let public_key_b64 = URL_SAFE_NO_PAD.encode(public_key_bytes);

        let mut kid_hasher = Sha256::new();
        kid_hasher.update(KID_PREFIX);
        kid_hasher.update(public_key_bytes);
        let kid_digest = kid_hasher.finalize();
        let key_id = URL_SAFE_NO_PAD.encode(&kid_digest[..16]);

        Self {
            secret_key,
            public_key_bytes,
            public_key_b64,
            key_id,
        }
    }

    pub fn pubkey_json(&self) -> Value {
        json!({
            "v": HANDOFF_VERSION,
            "suite": HANDOFF_SUITE,
            "keyId": self.key_id,
            "publicKey": self.public_key_b64,
        })
    }

    pub fn decrypt_envelope(
        &self,
        envelope: &HandoffEnvelope,
        now_ms: i64,
    ) -> Result<SessionHandoffPayload, HandoffError> {
        if envelope.v != HANDOFF_VERSION {
            return Err(HandoffError::BadRequest(format!(
                "Unsupported handoff envelope version: {}",
                envelope.v
            )));
        }
        if envelope.suite != HANDOFF_SUITE {
            return Err(HandoffError::BadRequest(format!(
                "Unsupported handoff cipher suite: {}",
                envelope.suite
            )));
        }
        if envelope.key_id != self.key_id {
            return Err(HandoffError::KeyMismatch);
        }

        let eph_pub_bytes = URL_SAFE_NO_PAD
            .decode(&envelope.ephemeral_public_key)
            .map_err(|_| HandoffError::BadRequest("Invalid ephemeralPublicKey encoding".into()))?;
        if eph_pub_bytes.len() != 65 || eph_pub_bytes[0] != 0x04 {
            return Err(HandoffError::BadRequest(
                "ephemeralPublicKey must be a 65-byte uncompressed P-256 point".into(),
            ));
        }
        let eph_public = PublicKey::from_sec1_bytes(&eph_pub_bytes).map_err(|_| {
            HandoffError::BadRequest("ephemeralPublicKey is not a valid P-256 point".into())
        })?;

        let iv_bytes = URL_SAFE_NO_PAD
            .decode(&envelope.iv)
            .map_err(|_| HandoffError::BadRequest("Invalid iv encoding".into()))?;
        if iv_bytes.len() != 12 {
            return Err(HandoffError::BadRequest(
                "iv must be exactly 12 bytes".into(),
            ));
        }

        let ciphertext = URL_SAFE_NO_PAD
            .decode(&envelope.ciphertext)
            .map_err(|_| HandoffError::BadRequest("Invalid ciphertext encoding".into()))?;
        if ciphertext.len() < 16 {
            return Err(HandoffError::BadRequest(
                "ciphertext must be at least 16 bytes".into(),
            ));
        }

        let shared =
            p256::ecdh::diffie_hellman(self.secret_key.to_nonzero_scalar(), eph_public.as_affine());
        let shared_bytes = shared.raw_secret_bytes();

        let mut salt_hasher = Sha256::new();
        salt_hasher.update(SALT_PREFIX);
        salt_hasher.update(&eph_pub_bytes);
        salt_hasher.update(self.public_key_bytes);
        salt_hasher.update(&iv_bytes);
        let salt = salt_hasher.finalize();

        let hkdf = Hkdf::<Sha256>::new(Some(salt.as_slice()), shared_bytes.as_slice());
        let mut aes_key = Zeroizing::new([0u8; 32]);
        hkdf.expand(HKDF_INFO, aes_key.as_mut())
            .map_err(|_| HandoffError::BadRequest("HKDF key derivation failed".into()))?;

        let aad = format!(
            "{AAD_PREFIX}{}:{}",
            envelope.key_id, envelope.ephemeral_public_key
        );

        let cipher = Aes256Gcm::new_from_slice(aes_key.as_ref())
            .map_err(|_| HandoffError::BadRequest("Failed to initialize AES-256-GCM".into()))?;
        let plaintext = Zeroizing::new(
            cipher
                .decrypt(
                    Nonce::from_slice(&iv_bytes),
                    Payload {
                        msg: ciphertext.as_slice(),
                        aad: aad.as_bytes(),
                    },
                )
                .map_err(|_| {
                    HandoffError::BadRequest("Failed to decrypt handoff envelope".into())
                })?,
        );

        let mut payload: SessionHandoffPayload = serde_json::from_slice(plaintext.as_slice())
            .map_err(|_| {
                HandoffError::BadRequest("Decrypted handoff payload is not valid JSON".into())
            })?;

        validate_payload(&mut payload, now_ms)?;
        Ok(payload)
    }
}

fn validate_payload(payload: &mut SessionHandoffPayload, now_ms: i64) -> Result<(), HandoffError> {
    if payload.v != HANDOFF_VERSION {
        return Err(HandoffError::BadRequest(format!(
            "Unsupported handoff payload version: {}",
            payload.v
        )));
    }

    let parsed_url = url::Url::parse(&payload.url)
        .map_err(|_| HandoffError::BadRequest("Invalid handoff url".into()))?;
    if !matches!(parsed_url.scheme(), "http" | "https") || parsed_url.host().is_none() {
        return Err(HandoffError::BadRequest(
            "Handoff url must be an http: or https: URL".into(),
        ));
    }

    let expected_origin = parsed_url.origin().ascii_serialization();
    if !payload.origin.is_empty() {
        let parsed_origin = url::Url::parse(&payload.origin)
            .map_err(|_| HandoffError::BadRequest("Invalid handoff origin".into()))?;
        if !matches!(parsed_origin.scheme(), "http" | "https")
            || parsed_origin.origin().ascii_serialization() != expected_origin
        {
            return Err(HandoffError::BadRequest(
                "Handoff origin does not match url origin".into(),
            ));
        }
    }
    payload.origin = expected_origin;

    let skew = (i128::from(now_ms) - i128::from(payload.ts)).abs();
    if skew > i128::from(MAX_CLOCK_SKEW_MS) {
        return Err(HandoffError::BadRequest(
            "Handoff payload timestamp outside allowed clock skew".into(),
        ));
    }

    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
pub enum HandoffError {
    BadRequest(String),
    KeyMismatch,
}

#[derive(Debug, Deserialize)]
pub struct HandoffRequest {
    pub envelope: HandoffEnvelope,
    #[serde(default)]
    pub context: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct HandoffEnvelope {
    pub v: u32,
    pub suite: String,
    #[serde(rename = "keyId")]
    pub key_id: String,
    #[serde(rename = "ephemeralPublicKey")]
    pub ephemeral_public_key: String,
    pub iv: String,
    pub ciphertext: String,
}

fn default_cookie_path() -> String {
    "/".to_owned()
}

fn default_same_site() -> String {
    "unspecified".to_owned()
}

#[derive(Debug, Serialize, Deserialize)]
pub struct HandoffCookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    #[serde(default, rename = "hostOnly")]
    pub host_only: bool,
    #[serde(default = "default_cookie_path")]
    pub path: String,
    #[serde(default)]
    pub secure: bool,
    #[serde(default, rename = "httpOnly")]
    pub http_only: bool,
    #[serde(default = "default_same_site", rename = "sameSite")]
    pub same_site: String,
    #[serde(default)]
    pub session: bool,
    #[serde(
        default,
        rename = "expirationDate",
        skip_serializing_if = "Option::is_none"
    )]
    pub expiration_date: Option<f64>,
    #[serde(
        default,
        rename = "partitionTopLevelSite",
        skip_serializing_if = "Option::is_none"
    )]
    pub partition_top_level_site: Option<String>,
    #[serde(
        default,
        rename = "partitionHasCrossSiteAncestor",
        skip_serializing_if = "Option::is_none"
    )]
    pub partition_has_cross_site_ancestor: Option<bool>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct HandoffIndexedDbIndex {
    pub name: String,
    #[serde(rename = "keyPath")]
    pub key_path: Value,
    #[serde(default)]
    pub unique: bool,
    #[serde(default, rename = "multiEntry")]
    pub multi_entry: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct HandoffIndexedDbRecord {
    #[serde(default)]
    pub key: Value,
    pub value: Value,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct HandoffIndexedDbStore {
    pub name: String,
    #[serde(default, rename = "keyPath")]
    pub key_path: Value,
    #[serde(default, rename = "autoIncrement")]
    pub auto_increment: bool,
    #[serde(default)]
    pub indexes: Vec<HandoffIndexedDbIndex>,
    #[serde(default)]
    pub records: Vec<HandoffIndexedDbRecord>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct HandoffIndexedDb {
    pub name: String,
    pub version: u64,
    #[serde(default)]
    pub stores: Vec<HandoffIndexedDbStore>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SessionHandoffPayload {
    pub v: u32,
    pub ts: i64,
    pub url: String,
    #[serde(default)]
    pub origin: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default)]
    pub cookies: Vec<HandoffCookie>,
    #[serde(default, rename = "localStorage")]
    pub local_storage: Vec<(String, String)>,
    #[serde(default, rename = "sessionStorage")]
    pub session_storage: Vec<(String, String)>,
    #[serde(default, rename = "indexedDb")]
    pub indexed_db: Vec<HandoffIndexedDb>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

fn no_store_json(status: StatusCode, body: Value) -> axum::response::Response {
    (
        status,
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        body.to_string(),
    )
        .into_response()
}

pub(crate) async fn pubkey_handler(State(state): State<Arc<AppState>>) -> axum::response::Response {
    no_store_json(StatusCode::OK, state.handoff_keypair.pubkey_json())
}

pub(crate) async fn session_handler(
    State(state): State<Arc<AppState>>,
    body: Bytes,
) -> axum::response::Response {
    if body.len() > MAX_PAYLOAD_BYTES {
        return no_store_json(
            StatusCode::PAYLOAD_TOO_LARGE,
            json!({ "error": "Handoff payload exceeds 32 MiB limit" }),
        );
    }

    let req: HandoffRequest = match serde_json::from_slice(&body) {
        Ok(r) => r,
        Err(_) => {
            return no_store_json(
                StatusCode::BAD_REQUEST,
                json!({ "error": "Invalid JSON handoff request body" }),
            );
        }
    };

    let now_ms = i64::try_from(now_epoch_ms()).unwrap_or(i64::MAX);
    let payload = match state
        .handoff_keypair
        .decrypt_envelope(&req.envelope, now_ms)
    {
        Ok(p) => p,
        Err(HandoffError::KeyMismatch) => {
            return no_store_json(
                StatusCode::CONFLICT,
                json!({
                    "error": "Handoff key rotated; retry with fresh pubkey",
                    "code": "KEY_MISMATCH",
                }),
            );
        }
        Err(HandoffError::BadRequest(msg)) => {
            return no_store_json(StatusCode::BAD_REQUEST, json!({ "error": msg }));
        }
    };

    let context = req
        .context
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default")
        .to_owned();

    let ProducerBackend::InProcess(host) = state.backend else {
        return no_store_json(
            StatusCode::NOT_IMPLEMENTED,
            json!({ "error": "Session handoff requires full in-process Chrome host" }),
        );
    };
    if !state.chrome_bridge.has_chrome_host() {
        return no_store_json(
            StatusCode::NOT_IMPLEMENTED,
            json!({ "error": "Chrome host API unavailable for session handoff" }),
        );
    }

    let (tab_id, viewport_w, viewport_h) = {
        let mut pool = state.tab_pool.lock().unwrap();
        if pool.shutting_down {
            return no_store_json(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({ "error": "Server is shutting down" }),
            );
        }
        let tab_id = pool.alloc_tab_id();
        let (w, h, _) = pool.last_viewport;
        (tab_id, w, h)
    };

    let tab_id_u64 = u64::from(tab_id);
    let w = (viewport_w.round() as u32).clamp(200, 7680);
    let h = (viewport_h.round() as u32).clamp(120, multiplayer::MAX_VIRTUAL_VIEWPORT_H as u32);

    let send_cdp_cb = host.send_cdp;
    let close_tab_cb = host.close_tab;
    let (session, handle) = ChromiumSession::from_in_process(
        &payload.url,
        Arc::clone(&state.display),
        Some(state.meta_notify_tx.clone()),
        state.page_open_tab_tx(),
        Some(Arc::clone(&state.downloads)),
        move |json_str| {
            send_cdp_cb(
                tab_id_u64,
                json_str.as_ptr().cast::<c_char>(),
                json_str.len(),
            );
        },
        move || {
            inproc_tab_handles().lock().unwrap().remove(&tab_id_u64);
            close_tab_cb(tab_id_u64);
        },
    );

    inproc_tab_handles()
        .lock()
        .unwrap()
        .insert(tab_id_u64, handle);

    let payload_value = match serde_json::to_value(&payload) {
        Ok(v) => v,
        Err(err) => {
            inproc_tab_handles().lock().unwrap().remove(&tab_id_u64);
            return no_store_json(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "error": format!("Failed to serialize handoff payload: {err}") }),
            );
        }
    };

    let host_cmd = json!({
        "cmd": "seed_session",
        "tab_id": tab_id_u64,
        "width": w,
        "height": h,
        "context": context,
        "payload": payload_value,
    });

    tracing::info!(
        tab_id,
        origin = %payload.origin,
        context = %context,
        cookies = payload.cookies.len(),
        local_storage = payload.local_storage.len(),
        session_storage = payload.session_storage.len(),
        indexed_db = payload.indexed_db.len(),
        "browsish: session handoff decrypted, seeding native Chrome tab"
    );

    let reply = match state
        .chrome_bridge
        .call_host_with_timeout(host_cmd, SEED_HOST_TIMEOUT)
        .await
    {
        Ok(r) => r,
        Err(err) => {
            inproc_tab_handles().lock().unwrap().remove(&tab_id_u64);
            tracing::warn!(tab_id, %err, "browsish: native session handoff seeding failed");
            return no_store_json(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": err }));
        }
    };

    session.set_ui_event_tx(tab_id, state.ui_event_tx.clone());
    session.initialize_in_process(viewport_w, viewport_h);
    state.apply_environment(&session);

    let session_arc = Arc::new(session);
    {
        let mut pool = state.tab_pool.lock().unwrap();
        if pool.shutting_down {
            drop(pool);
            inproc_tab_handles().lock().unwrap().remove(&tab_id_u64);
            return no_store_json(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({ "error": "Server is shutting down" }),
            );
        }
        pool.tabs
            .push(TabEntry::tab(tab_id, Arc::clone(&session_arc)));
        pool.active_tab_id = tab_id;
    }
    state.activate_chrome_tab(tab_id);
    state.bump_tab_list();

    let seeded_obj = reply.get("seeded");
    let count = |key: &str, fallback: usize| -> u64 {
        seeded_obj
            .and_then(|s| s.get(key))
            .and_then(Value::as_u64)
            .unwrap_or(fallback as u64)
    };

    no_store_json(
        StatusCode::OK,
        json!({
            "ok": true,
            "tabId": tab_id,
            "url": payload.url,
            "seeded": {
                "cookies": count("cookies", payload.cookies.len()),
                "localStorage": count("localStorage", payload.local_storage.len()),
                "sessionStorage": count("sessionStorage", payload.session_storage.len()),
                "indexedDbDatabases": count("indexedDbDatabases", payload.indexed_db.len()),
            },
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encrypt_for_test(pubkey_json: &Value, plaintext: &[u8], iv: [u8; 12]) -> HandoffEnvelope {
        let key_id = pubkey_json["keyId"].as_str().unwrap().to_owned();
        let server_pub_b64 = pubkey_json["publicKey"].as_str().unwrap();
        let server_pub_bytes = URL_SAFE_NO_PAD.decode(server_pub_b64).unwrap();
        assert_eq!(server_pub_bytes.len(), 65);
        assert_eq!(server_pub_bytes[0], 0x04);
        let server_pub = PublicKey::from_sec1_bytes(&server_pub_bytes).unwrap();

        let eph_secret = SecretKey::random(&mut OsRng);
        let eph_pub_encoded = eph_secret.public_key().to_encoded_point(false);
        let eph_pub_bytes = eph_pub_encoded.as_bytes();
        assert_eq!(eph_pub_bytes.len(), 65);
        let eph_pub_b64 = URL_SAFE_NO_PAD.encode(eph_pub_bytes);

        let shared =
            p256::ecdh::diffie_hellman(eph_secret.to_nonzero_scalar(), server_pub.as_affine());
        let mut salt_hasher = Sha256::new();
        salt_hasher.update(SALT_PREFIX);
        salt_hasher.update(eph_pub_bytes);
        salt_hasher.update(&server_pub_bytes);
        salt_hasher.update(iv);
        let salt = salt_hasher.finalize();

        let hkdf = Hkdf::<Sha256>::new(Some(salt.as_slice()), shared.raw_secret_bytes().as_slice());
        let mut aes_key = [0u8; 32];
        hkdf.expand(HKDF_INFO, &mut aes_key).unwrap();

        let aad = format!("{AAD_PREFIX}{key_id}:{eph_pub_b64}");
        let cipher = Aes256Gcm::new_from_slice(&aes_key).unwrap();
        let ciphertext = cipher
            .encrypt(
                Nonce::from_slice(&iv),
                Payload {
                    msg: plaintext,
                    aad: aad.as_bytes(),
                },
            )
            .unwrap();

        HandoffEnvelope {
            v: 1,
            suite: HANDOFF_SUITE.to_owned(),
            key_id,
            ephemeral_public_key: eph_pub_b64,
            iv: URL_SAFE_NO_PAD.encode(iv),
            ciphertext: URL_SAFE_NO_PAD.encode(ciphertext),
        }
    }

    fn sample_payload(ts: i64, url: &str, origin: &str) -> Value {
        json!({
            "v": 1,
            "ts": ts,
            "url": url,
            "origin": origin,
            "title": "Dashboard",
            "cookies": [
                {
                    "name": "sid",
                    "value": "secret-token",
                    "domain": "app.example.com",
                    "hostOnly": true,
                    "path": "/",
                    "secure": true,
                    "httpOnly": true,
                    "sameSite": "lax",
                    "session": false,
                    "expirationDate": 1900000000.5,
                    "partitionTopLevelSite": "https://example.com",
                    "partitionHasCrossSiteAncestor": false
                }
            ],
            "localStorage": [["theme", "dark"], ["token", "abc"]],
            "sessionStorage": [["tabState", "open"]],
            "indexedDb": [
                {
                    "name": "app-db",
                    "version": 2,
                    "stores": [
                        {
                            "name": "items",
                            "keyPath": "id",
                            "autoIncrement": false,
                            "indexes": [
                                {
                                    "name": "by_date",
                                    "keyPath": "createdAt",
                                    "unique": false,
                                    "multiEntry": false
                                }
                            ],
                            "records": [
                                {
                                    "key": "item-1",
                                    "value": {
                                        "id": "item-1",
                                        "createdAt": { "$__t": "date", "v": 1700000000000_i64 },
                                        "raw": { "$__t": "ab", "b64": "AQID" }
                                    }
                                }
                            ]
                        }
                    ]
                }
            ]
        })
    }

    #[test]
    fn pubkey_format_and_key_id_derivation() {
        let kp = HandoffKeypair::generate();
        let pub_json = kp.pubkey_json();
        assert_eq!(pub_json["v"], 1);
        assert_eq!(pub_json["suite"], HANDOFF_SUITE);

        let raw_pub = URL_SAFE_NO_PAD
            .decode(pub_json["publicKey"].as_str().unwrap())
            .unwrap();
        assert_eq!(raw_pub.len(), 65);
        assert_eq!(raw_pub[0], 0x04);

        let mut expected_hasher = Sha256::new();
        expected_hasher.update(b"browsish-handoff-v1:kid:");
        expected_hasher.update(&raw_pub);
        let expected_kid = URL_SAFE_NO_PAD.encode(&expected_hasher.finalize()[..16]);
        assert_eq!(pub_json["keyId"].as_str().unwrap(), expected_kid);
    }

    #[test]
    fn encrypt_decrypt_round_trip() {
        let kp = HandoffKeypair::generate();
        let now_ms = 1_750_000_000_000_i64;
        let payload_json = sample_payload(
            now_ms - 10_000,
            "https://app.example.com/dashboard?tab=1",
            "https://app.example.com",
        );
        let envelope = encrypt_for_test(
            &kp.pubkey_json(),
            payload_json.to_string().as_bytes(),
            [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        );

        let decrypted = kp.decrypt_envelope(&envelope, now_ms).unwrap();
        assert_eq!(decrypted.v, 1);
        assert_eq!(decrypted.url, "https://app.example.com/dashboard?tab=1");
        assert_eq!(decrypted.origin, "https://app.example.com");
        assert_eq!(decrypted.cookies.len(), 1);
        assert_eq!(decrypted.cookies[0].name, "sid");
        assert!(decrypted.cookies[0].host_only);
        assert_eq!(
            decrypted.cookies[0].partition_top_level_site.as_deref(),
            Some("https://example.com")
        );
        assert_eq!(decrypted.local_storage.len(), 2);
        assert_eq!(decrypted.session_storage.len(), 1);
        assert_eq!(decrypted.indexed_db.len(), 1);
        assert_eq!(decrypted.indexed_db[0].stores[0].records.len(), 1);
    }

    #[test]
    fn key_mismatch_returns_conflict_error() {
        let kp1 = HandoffKeypair::generate();
        let kp2 = HandoffKeypair::generate();
        let now_ms = 1_750_000_000_000_i64;
        let payload_json = sample_payload(
            now_ms,
            "https://app.example.com/",
            "https://app.example.com",
        );
        let envelope = encrypt_for_test(
            &kp1.pubkey_json(),
            payload_json.to_string().as_bytes(),
            [7u8; 12],
        );

        let err = kp2.decrypt_envelope(&envelope, now_ms).unwrap_err();
        assert_eq!(err, HandoffError::KeyMismatch);
    }

    #[test]
    fn rejects_clock_skew_outside_five_minutes() {
        let kp = HandoffKeypair::generate();
        let now_ms = 1_750_000_000_000_i64;

        // 5 minutes + 1 ms in the past -> rejected
        let old = sample_payload(
            now_ms - MAX_CLOCK_SKEW_MS - 1,
            "https://app.example.com/",
            "https://app.example.com",
        );
        let env_old = encrypt_for_test(&kp.pubkey_json(), old.to_string().as_bytes(), [2u8; 12]);
        assert!(matches!(
            kp.decrypt_envelope(&env_old, now_ms),
            Err(HandoffError::BadRequest(_))
        ));

        // 5 minutes + 1 ms in the future -> rejected
        let future = sample_payload(
            now_ms + MAX_CLOCK_SKEW_MS + 1,
            "https://app.example.com/",
            "https://app.example.com",
        );
        let env_future =
            encrypt_for_test(&kp.pubkey_json(), future.to_string().as_bytes(), [3u8; 12]);
        assert!(matches!(
            kp.decrypt_envelope(&env_future, now_ms),
            Err(HandoffError::BadRequest(_))
        ));

        // Exactly 5 minutes -> accepted
        let boundary = sample_payload(
            now_ms - MAX_CLOCK_SKEW_MS,
            "https://app.example.com/",
            "https://app.example.com",
        );
        let env_ok = encrypt_for_test(
            &kp.pubkey_json(),
            boundary.to_string().as_bytes(),
            [4u8; 12],
        );
        assert!(kp.decrypt_envelope(&env_ok, now_ms).is_ok());
    }

    #[test]
    fn rejects_invalid_and_non_http_urls() {
        let kp = HandoffKeypair::generate();
        let now_ms = 1_750_000_000_000_i64;

        for bad_url in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "chrome://settings",
            "data:text/html,<h1>hi</h1>",
            "not-a-url",
        ] {
            let payload_json = sample_payload(now_ms, bad_url, "");
            let env = encrypt_for_test(
                &kp.pubkey_json(),
                payload_json.to_string().as_bytes(),
                [5u8; 12],
            );
            assert!(
                matches!(
                    kp.decrypt_envelope(&env, now_ms),
                    Err(HandoffError::BadRequest(_))
                ),
                "expected rejection for {bad_url}"
            );
        }

        // Origin mismatch rejected
        let mismatch = sample_payload(
            now_ms,
            "https://app.example.com/page",
            "https://evil.example.com",
        );
        let env_mismatch = encrypt_for_test(
            &kp.pubkey_json(),
            mismatch.to_string().as_bytes(),
            [6u8; 12],
        );
        assert!(matches!(
            kp.decrypt_envelope(&env_mismatch, now_ms),
            Err(HandoffError::BadRequest(_))
        ));
    }

    #[test]
    fn rejects_tampered_ciphertext_and_bad_parameters() {
        let kp = HandoffKeypair::generate();
        let now_ms = 1_750_000_000_000_i64;
        let payload_json = sample_payload(
            now_ms,
            "https://app.example.com/",
            "https://app.example.com",
        );
        let envelope = encrypt_for_test(
            &kp.pubkey_json(),
            payload_json.to_string().as_bytes(),
            [8u8; 12],
        );

        // Tamper 1 bit of ciphertext
        let mut tampered_ct = URL_SAFE_NO_PAD.decode(&envelope.ciphertext).unwrap();
        tampered_ct[0] ^= 0x01;
        let mut tampered = HandoffEnvelope {
            ciphertext: URL_SAFE_NO_PAD.encode(tampered_ct),
            ..envelope
        };
        assert!(matches!(
            kp.decrypt_envelope(&tampered, now_ms),
            Err(HandoffError::BadRequest(_))
        ));

        // Wrong suite
        tampered.suite = "ECDH-P256+HKDF-SHA256+AES-128-GCM".to_owned();
        assert!(matches!(
            kp.decrypt_envelope(&tampered, now_ms),
            Err(HandoffError::BadRequest(_))
        ));
    }
}
