use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use p256::ecdsa::signature::Signer as _;
use p256::ecdsa::{DerSignature, SigningKey};
use p256::pkcs8::EncodePublicKey as _;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use url::Url;

/// Fixed 16-byte AAGUID identifying Browsish's local macOS Touch ID fallback authenticator.
const BROWSISH_FALLBACK_AAGUID: [u8; 16] = [
    0x62, 0x72, 0x6f, 0x77, 0x73, 0x69, 0x73, 0x68, 0x2d, 0x74, 0x6f, 0x75, 0x63, 0x68, 0x69, 0x64,
];

/// COSE algorithm identifier for ES256 (ECDSA w/ SHA-256 over P-256).
pub const COSE_ALG_ES256: i64 = -7;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebAuthnError {
    pub name: String,
    pub message: String,
    /// When true, the caller may gracefully degrade to a fallback authenticator.
    pub should_fallback: bool,
}

impl WebAuthnError {
    pub fn new(name: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            message: message.into(),
            should_fallback: false,
        }
    }

    pub fn fallback(name: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            message: message.into(),
            should_fallback: true,
        }
    }

    pub fn to_json(&self) -> Value {
        json!({
            "name": self.name,
            "message": self.message,
        })
    }
}

#[derive(Debug, Clone)]
pub struct ParsedCreateRequest {
    pub origin: String,
    pub top_origin: Option<String>,
    pub cross_origin: bool,
    pub rp_id: String,
    pub rp_name: String,
    pub challenge: Vec<u8>,
    pub user_id: Vec<u8>,
    pub user_name: String,
    pub user_display_name: String,
    pub exclude_credential_ids: Vec<Vec<u8>>,
    pub authenticator_attachment: Option<String>,
    pub user_verification: Option<String>,
    pub attestation: Option<String>,
    pub allows_es256: bool,
}

#[derive(Debug, Clone)]
pub struct ParsedGetRequest {
    pub origin: String,
    pub top_origin: Option<String>,
    pub cross_origin: bool,
    pub rp_id: String,
    pub challenge: Vec<u8>,
    pub allow_credential_ids: Vec<Vec<u8>>,
    pub user_verification: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CreateAttestationResponse {
    pub credential_id: Vec<u8>,
    pub client_data_json: Vec<u8>,
    pub attestation_object: Vec<u8>,
    pub authenticator_data: Option<Vec<u8>>,
    pub public_key_spki: Option<Vec<u8>>,
    pub public_key_algorithm: Option<i64>,
    pub transports: Vec<String>,
    pub authenticator_attachment: String,
}

#[derive(Debug, Clone)]
pub struct GetAssertionResponse {
    pub credential_id: Vec<u8>,
    pub client_data_json: Vec<u8>,
    pub authenticator_data: Vec<u8>,
    pub signature: Vec<u8>,
    pub user_handle: Option<Vec<u8>>,
    pub authenticator_attachment: String,
}

impl CreateAttestationResponse {
    pub fn to_proxy_response_json(&self) -> String {
        let id_b64 = URL_SAFE_NO_PAD.encode(&self.credential_id);
        let mut response = serde_json::Map::new();
        response.insert(
            "clientDataJSON".into(),
            Value::String(URL_SAFE_NO_PAD.encode(&self.client_data_json)),
        );
        response.insert(
            "attestationObject".into(),
            Value::String(URL_SAFE_NO_PAD.encode(&self.attestation_object)),
        );
        response.insert(
            "transports".into(),
            Value::Array(
                self.transports
                    .iter()
                    .map(|t| Value::String(t.clone()))
                    .collect(),
            ),
        );
        if let Some(auth_data) = &self.authenticator_data {
            response.insert(
                "authenticatorData".into(),
                Value::String(URL_SAFE_NO_PAD.encode(auth_data)),
            );
        }
        if let Some(spki) = &self.public_key_spki {
            response.insert(
                "publicKey".into(),
                Value::String(URL_SAFE_NO_PAD.encode(spki)),
            );
        }
        if let Some(alg) = self.public_key_algorithm {
            response.insert("publicKeyAlgorithm".into(), Value::Number(alg.into()));
        }

        json!({
            "id": id_b64,
            "rawId": id_b64,
            "type": "public-key",
            "authenticatorAttachment": self.authenticator_attachment,
            "response": Value::Object(response),
            "clientExtensionResults": {},
        })
        .to_string()
    }
}

impl GetAssertionResponse {
    pub fn to_proxy_response_json(&self) -> String {
        let id_b64 = URL_SAFE_NO_PAD.encode(&self.credential_id);
        let mut response = serde_json::Map::new();
        response.insert(
            "clientDataJSON".into(),
            Value::String(URL_SAFE_NO_PAD.encode(&self.client_data_json)),
        );
        response.insert(
            "authenticatorData".into(),
            Value::String(URL_SAFE_NO_PAD.encode(&self.authenticator_data)),
        );
        response.insert(
            "signature".into(),
            Value::String(URL_SAFE_NO_PAD.encode(&self.signature)),
        );
        if let Some(uh) = &self.user_handle {
            if !uh.is_empty() {
                response.insert("userHandle".into(), Value::String(URL_SAFE_NO_PAD.encode(uh)));
            }
        }

        json!({
            "id": id_b64,
            "rawId": id_b64,
            "type": "public-key",
            "authenticatorAttachment": self.authenticator_attachment,
            "response": Value::Object(response),
            "clientExtensionResults": {},
        })
        .to_string()
    }
}

fn decode_b64url_flexible(s: &str) -> Result<Vec<u8>, WebAuthnError> {
    let trimmed = s.trim().trim_end_matches('=');
    URL_SAFE_NO_PAD
        .decode(trimmed)
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(trimmed))
        .map_err(|err| WebAuthnError::new("EncodingError", format!("invalid base64url bytes: {err}")))
}

/// Defense-in-depth RP ID validation on macOS before showing any biometric/passkey prompt.
pub fn validate_rp_id_for_origin(rp_id: &str, origin_str: &str) -> Result<String, WebAuthnError> {
    let url = Url::parse(origin_str)
        .map_err(|_| WebAuthnError::new("SecurityError", "invalid WebAuthn origin URL"))?;
    let host = url
        .host_str()
        .ok_or_else(|| WebAuthnError::new("SecurityError", "WebAuthn origin missing host"))?
        .to_ascii_lowercase();

    let scheme = url.scheme();
    let is_local_dev = host == "localhost" || host == "127.0.0.1" || host == "[::1]";
    if scheme != "https" && !(scheme == "http" && is_local_dev) {
        return Err(WebAuthnError::new(
            "SecurityError",
            format!("WebAuthn requires https origin (got {scheme}://{host})"),
        ));
    }

    let rp = rp_id.trim().trim_end_matches('.').to_ascii_lowercase();
    if rp.is_empty() || rp.contains('/') || rp.contains(':') || rp.contains(' ') {
        return Err(WebAuthnError::new("SecurityError", "invalid rpId"));
    }

    if rp == host {
        return Ok(rp);
    }

    // Reject single-label non-localhost suffixes (e.g. "com", "org", "io").
    if !rp.contains('.') {
        return Err(WebAuthnError::new(
            "SecurityError",
            format!("rpId '{rp}' cannot be a top-level domain suffix"),
        ));
    }

    // Reject common multi-label public suffixes.
    const COMMON_PUBLIC_SUFFIXES: &[&str] = &[
        "co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au", "co.jp", "ne.jp",
        "or.jp", "com.br", "com.cn", "com.mx", "co.nz", "co.in", "com.sg", "com.tw",
    ];
    if COMMON_PUBLIC_SUFFIXES.contains(&rp.as_str()) {
        return Err(WebAuthnError::new(
            "SecurityError",
            format!("rpId '{rp}' is a public suffix"),
        ));
    }

    let suffix = format!(".{rp}");
    if host.ends_with(&suffix) {
        return Ok(rp);
    }

    Err(WebAuthnError::new(
        "SecurityError",
        format!("rpId '{rp}' is not a valid domain suffix of origin host '{host}'"),
    ))
}

fn extract_origin_fields(root: &Value) -> Result<(String, Option<String>, bool), WebAuthnError> {
    // Chrome's chrome.webAuthenticationProxy requestDetailsJson puts origin info either at
    // top-level (`origin` / `topOrigin` / `isCrossOrigin`) or inside `requestDetails`.
    let origin = root
        .get("origin")
        .and_then(|v| v.as_str())
        .or_else(|| {
            root.get("rp")
                .and_then(|rp| rp.get("id"))
                .and_then(|v| v.as_str())
                .map(|id| id)
        })
        .ok_or_else(|| WebAuthnError::new("NotSupportedError", "missing origin in WebAuthn request"))?;

    let normalized_origin = if origin.starts_with("http://") || origin.starts_with("https://") {
        origin.to_owned()
    } else {
        format!("https://{origin}")
    };

    let top_origin = root
        .get("topOrigin")
        .or_else(|| root.get("topFrameOrigin"))
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let cross_origin = root
        .get("isCrossOrigin")
        .or_else(|| root.get("crossOrigin"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    Ok((normalized_origin, top_origin, cross_origin))
}

pub fn parse_create_request_json(request_details_json: &str) -> Result<ParsedCreateRequest, WebAuthnError> {
    let root: Value = serde_json::from_str(request_details_json)
        .map_err(|err| WebAuthnError::new("SyntaxError", format!("invalid create JSON: {err}")))?;
    let pk = root.get("publicKey").unwrap_or(&root);

    let (origin, top_origin, cross_origin) = extract_origin_fields(&root)
        .or_else(|_| extract_origin_fields(pk))?;

    let origin_url = Url::parse(&origin)
        .map_err(|_| WebAuthnError::new("SecurityError", "invalid origin URL"))?;
    let default_rp_id = origin_url
        .host_str()
        .ok_or_else(|| WebAuthnError::new("SecurityError", "origin missing host"))?
        .to_owned();

    let raw_rp_id = pk
        .get("rp")
        .and_then(|rp| rp.get("id"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&default_rp_id);
    let rp_id = validate_rp_id_for_origin(raw_rp_id, &origin)?;
    let rp_name = pk
        .get("rp")
        .and_then(|rp| rp.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or(&rp_id)
        .to_owned();

    let challenge_str = pk
        .get("challenge")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebAuthnError::new("TypeError", "missing challenge"))?;
    let challenge = decode_b64url_flexible(challenge_str)?;

    let user = pk
        .get("user")
        .ok_or_else(|| WebAuthnError::new("TypeError", "missing user"))?;
    let user_id_str = user
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebAuthnError::new("TypeError", "missing user.id"))?;
    let user_id = decode_b64url_flexible(user_id_str)?;
    let user_name = user
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("user")
        .to_owned();
    let user_display_name = user
        .get("displayName")
        .and_then(|v| v.as_str())
        .unwrap_or(&user_name)
        .to_owned();

    let mut exclude_credential_ids = Vec::new();
    if let Some(arr) = pk.get("excludeCredentials").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(id_s) = item.get("id").and_then(|v| v.as_str()) {
                if let Ok(bytes) = decode_b64url_flexible(id_s) {
                    exclude_credential_ids.push(bytes);
                }
            }
        }
    }

    let allows_es256 = match pk.get("pubKeyCredParams").and_then(|v| v.as_array()) {
        Some(params) if !params.is_empty() => params
            .iter()
            .any(|p| p.get("alg").and_then(|v| v.as_i64()) == Some(COSE_ALG_ES256)),
        _ => true,
    };

    let sel = pk.get("authenticatorSelection");
    let authenticator_attachment = sel
        .and_then(|s| s.get("authenticatorAttachment"))
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let user_verification = sel
        .and_then(|s| s.get("userVerification"))
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let attestation = pk
        .get("attestation")
        .and_then(|v| v.as_str())
        .map(str::to_owned);

    Ok(ParsedCreateRequest {
        origin,
        top_origin,
        cross_origin,
        rp_id,
        rp_name,
        challenge,
        user_id,
        user_name,
        user_display_name,
        exclude_credential_ids,
        authenticator_attachment,
        user_verification,
        attestation,
        allows_es256,
    })
}

pub fn parse_get_request_json(request_details_json: &str) -> Result<ParsedGetRequest, WebAuthnError> {
    let root: Value = serde_json::from_str(request_details_json)
        .map_err(|err| WebAuthnError::new("SyntaxError", format!("invalid get JSON: {err}")))?;
    let pk = root.get("publicKey").unwrap_or(&root);

    let (origin, top_origin, cross_origin) = extract_origin_fields(&root)
        .or_else(|_| extract_origin_fields(pk))?;

    let origin_url = Url::parse(&origin)
        .map_err(|_| WebAuthnError::new("SecurityError", "invalid origin URL"))?;
    let default_rp_id = origin_url
        .host_str()
        .ok_or_else(|| WebAuthnError::new("SecurityError", "origin missing host"))?
        .to_owned();

    let raw_rp_id = pk
        .get("rpId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&default_rp_id);
    let rp_id = validate_rp_id_for_origin(raw_rp_id, &origin)?;

    let challenge_str = pk
        .get("challenge")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebAuthnError::new("TypeError", "missing challenge"))?;
    let challenge = decode_b64url_flexible(challenge_str)?;

    let mut allow_credential_ids = Vec::new();
    if let Some(arr) = pk.get("allowCredentials").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(id_s) = item.get("id").and_then(|v| v.as_str()) {
                if let Ok(bytes) = decode_b64url_flexible(id_s) {
                    allow_credential_ids.push(bytes);
                }
            }
        }
    }

    let user_verification = pk
        .get("userVerification")
        .and_then(|v| v.as_str())
        .map(str::to_owned);

    Ok(ParsedGetRequest {
        origin,
        top_origin,
        cross_origin,
        rp_id,
        challenge,
        allow_credential_ids,
        user_verification,
    })
}

/// Minimal deterministic CBOR encoding helpers for COSE_Key (ES256) and WebAuthn attestationObject.
fn cbor_uint(out: &mut Vec<u8>, major: u8, n: u64) {
    let tag = major << 5;
    if n < 24 {
        out.push(tag | (n as u8));
    } else if n <= u8::MAX as u64 {
        out.push(tag | 24);
        out.push(n as u8);
    } else if n <= u16::MAX as u64 {
        out.push(tag | 25);
        out.extend_from_slice(&(n as u16).to_be_bytes());
    } else if n <= u32::MAX as u64 {
        out.push(tag | 26);
        out.extend_from_slice(&(n as u32).to_be_bytes());
    } else {
        out.push(tag | 27);
        out.extend_from_slice(&n.to_be_bytes());
    }
}

fn cbor_int(out: &mut Vec<u8>, n: i64) {
    if n >= 0 {
        cbor_uint(out, 0, n as u64);
    } else {
        cbor_uint(out, 1, (-1 - n) as u64);
    }
}

fn cbor_bytes(out: &mut Vec<u8>, b: &[u8]) {
    cbor_uint(out, 2, b.len() as u64);
    out.extend_from_slice(b);
}

fn cbor_text(out: &mut Vec<u8>, s: &str) {
    cbor_uint(out, 3, s.len() as u64);
    out.extend_from_slice(s.as_bytes());
}

fn encode_cose_es256_public_key(x: &[u8], y: &[u8]) -> Vec<u8> {
    // COSE_Key map with 5 entries in canonical CTAP2 order: 1, 3, -1, -2, -3
    let mut out = Vec::with_capacity(80);
    cbor_uint(&mut out, 5, 5);
    cbor_int(&mut out, 1);
    cbor_int(&mut out, 2); // kty: EC2
    cbor_int(&mut out, 3);
    cbor_int(&mut out, COSE_ALG_ES256); // alg: ES256 (-7)
    cbor_int(&mut out, -1);
    cbor_int(&mut out, 1); // crv: P-256
    cbor_int(&mut out, -2);
    cbor_bytes(&mut out, x);
    cbor_int(&mut out, -3);
    cbor_bytes(&mut out, y);
    out
}

fn encode_none_attestation_object(auth_data: &[u8]) -> Vec<u8> {
    // CBOR map { "fmt": "none", "attStmt": {}, "authData": <bytes> }
    let mut out = Vec::with_capacity(auth_data.len() + 48);
    cbor_uint(&mut out, 5, 3);
    cbor_text(&mut out, "fmt");
    cbor_text(&mut out, "none");
    cbor_text(&mut out, "attStmt");
    cbor_uint(&mut out, 5, 0);
    cbor_text(&mut out, "authData");
    cbor_bytes(&mut out, auth_data);
    out
}

pub fn build_client_data_json(
    typ: &str,
    challenge: &[u8],
    origin: &str,
    cross_origin: bool,
) -> Vec<u8> {
    json!({
        "type": typ,
        "challenge": URL_SAFE_NO_PAD.encode(challenge),
        "origin": origin,
        "crossOrigin": cross_origin,
    })
    .to_string()
    .into_bytes()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredCredential {
    credential_id_b64: String,
    rp_id: String,
    user_id_b64: String,
    user_name: String,
    user_display_name: String,
    private_key_scalar_b64: String,
    sign_count: u32,
    created_at_ms: u64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct StoredCredentialFile {
    version: u32,
    credentials: Vec<StoredCredential>,
}

/// Local device-bound ES256 (P-256) platform authenticator store used as a graceful fallback
/// when Apple's restricted `com.apple.developer.web-browser.public-key-credential` entitlement
/// is unavailable. Private keys stay strictly on the local Mac and never cross the network.
pub struct LocalTouchIdAuthenticator {
    store_path: PathBuf,
    lock: Mutex<()>,
}

impl LocalTouchIdAuthenticator {
    pub fn new(store_path: PathBuf) -> Self {
        Self {
            store_path,
            lock: Mutex::new(()),
        }
    }

    pub fn default_store_path() -> PathBuf {
        let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
        PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("Browsish")
            .join("webauthn_credentials.json")
    }

    fn load_file(&self) -> StoredCredentialFile {
        let Ok(raw) = std::fs::read_to_string(&self.store_path) else {
            return StoredCredentialFile {
                version: 1,
                credentials: Vec::new(),
            };
        };
        serde_json::from_str(&raw).unwrap_or(StoredCredentialFile {
            version: 1,
            credentials: Vec::new(),
        })
    }

    fn save_file(&self, file: &StoredCredentialFile) -> Result<(), WebAuthnError> {
        if let Some(parent) = self.store_path.parent() {
            std::fs::create_dir_all(parent).map_err(|err| {
                WebAuthnError::new("UnknownError", format!("failed creating key dir: {err}"))
            })?;
        }
        let json = serde_json::to_string_pretty(file).map_err(|err| {
            WebAuthnError::new("UnknownError", format!("failed serializing keys: {err}"))
        })?;
        write_private_file(&self.store_path, json.as_bytes()).map_err(|err| {
            WebAuthnError::new("UnknownError", format!("failed writing key store: {err}"))
        })?;
        Ok(())
    }

    /// Creates a new local P-256 passkey after caller-supplied user verification (e.g. macOS Touch ID).
    pub fn create<F>(
        &self,
        req: &ParsedCreateRequest,
        verify_user: F,
    ) -> Result<CreateAttestationResponse, WebAuthnError>
    where
        F: FnOnce(&str) -> Result<(), WebAuthnError>,
    {
        if !req.allows_es256 {
            return Err(WebAuthnError::new(
                "NotSupportedError",
                "Relying Party does not accept ES256 (-7) credentials",
            ));
        }

        let _guard = self.lock.lock().unwrap();
        let mut store = self.load_file();

        // Enforce excludeCredentials per WebAuthn spec.
        for excl in &req.exclude_credential_ids {
            let excl_b64 = URL_SAFE_NO_PAD.encode(excl);
            if store
                .credentials
                .iter()
                .any(|c| c.rp_id == req.rp_id && c.credential_id_b64 == excl_b64)
            {
                return Err(WebAuthnError::new(
                    "InvalidStateError",
                    "A matching credential already exists on this device",
                ));
            }
        }

        let reason = format!(
            "Create a passkey for {} ({}) in Browsish",
            req.rp_id, req.user_name
        );
        verify_user(&reason)?;

        // Generate 32-byte credential ID and P-256 signing key.
        let mut cred_id = [0u8; 32];
        rand::fill(&mut cred_id);
        let mut scalar_bytes = [0u8; 32];
        let signing_key = loop {
            rand::fill(&mut scalar_bytes);
            if let Ok(sk) = SigningKey::from_slice(&scalar_bytes) {
                break sk;
            }
        };

        let verifying_key = signing_key.verifying_key();
        let encoded_point = verifying_key.to_encoded_point(false);
        let x = encoded_point
            .x()
            .ok_or_else(|| WebAuthnError::new("UnknownError", "missing P-256 X coordinate"))?;
        let y = encoded_point
            .y()
            .ok_or_else(|| WebAuthnError::new("UnknownError", "missing P-256 Y coordinate"))?;
        let cose_pub = encode_cose_es256_public_key(x.as_slice(), y.as_slice());

        let spki_der = verifying_key
            .to_public_key_der()
            .ok()
            .map(|d| d.as_bytes().to_vec());

        // Build authenticatorData: rpIdHash (32) || flags (1) || signCount (4) || attestedCredentialData
        // Flags: UP (0x01) | UV (0x04) | AT (0x40) = 0x45 (device-bound: BE=0, BS=0)
        let rp_id_hash = Sha256::digest(req.rp_id.as_bytes());
        let mut auth_data = Vec::with_capacity(37 + 16 + 2 + cred_id.len() + cose_pub.len());
        auth_data.extend_from_slice(&rp_id_hash);
        auth_data.push(0x01 | 0x04 | 0x40);
        auth_data.extend_from_slice(&1u32.to_be_bytes());
        auth_data.extend_from_slice(&BROWSISH_FALLBACK_AAGUID);
        auth_data.extend_from_slice(&(cred_id.len() as u16).to_be_bytes());
        auth_data.extend_from_slice(&cred_id);
        auth_data.extend_from_slice(&cose_pub);

        let attestation_object = encode_none_attestation_object(&auth_data);
        let client_data_json =
            build_client_data_json("webauthn.create", &req.challenge, &req.origin, req.cross_origin);

        // Replace any existing discoverable credential for the same (rp_id, user_id).
        let user_id_b64 = URL_SAFE_NO_PAD.encode(&req.user_id);
        store
            .credentials
            .retain(|c| !(c.rp_id == req.rp_id && c.user_id_b64 == user_id_b64));
        store.credentials.push(StoredCredential {
            credential_id_b64: URL_SAFE_NO_PAD.encode(cred_id),
            rp_id: req.rp_id.clone(),
            user_id_b64,
            user_name: req.user_name.clone(),
            user_display_name: req.user_display_name.clone(),
            private_key_scalar_b64: URL_SAFE_NO_PAD.encode(signing_key.to_bytes()),
            sign_count: 1,
            created_at_ms: now_unix_ms(),
        });
        self.save_file(&store)?;

        Ok(CreateAttestationResponse {
            credential_id: cred_id.to_vec(),
            client_data_json,
            attestation_object,
            authenticator_data: Some(auth_data),
            public_key_spki: spki_der,
            public_key_algorithm: Some(COSE_ALG_ES256),
            transports: vec!["internal".into()],
            authenticator_attachment: "platform".into(),
        })
    }

    /// Signs a WebAuthn assertion using a local P-256 passkey after caller-supplied user verification.
    pub fn get<F>(
        &self,
        req: &ParsedGetRequest,
        verify_user: F,
    ) -> Result<GetAssertionResponse, WebAuthnError>
    where
        F: FnOnce(&str) -> Result<(), WebAuthnError>,
    {
        let _guard = self.lock.lock().unwrap();
        let mut store = self.load_file();

        let allow_b64: Vec<String> = req
            .allow_credential_ids
            .iter()
            .map(|id| URL_SAFE_NO_PAD.encode(id))
            .collect();

        let matched_idx = store.credentials.iter().rposition(|c| {
            if c.rp_id != req.rp_id {
                return false;
            }
            if allow_b64.is_empty() {
                true
            } else {
                allow_b64.iter().any(|allowed| allowed == &c.credential_id_b64)
            }
        });

        let Some(idx) = matched_idx else {
            return Err(WebAuthnError::new(
                "NotAllowedError",
                format!("No matching passkey found for {}", req.rp_id),
            ));
        };

        let user_label = store.credentials[idx].user_name.clone();
        let reason = format!(
            "Sign in to {} as {} with Browsish",
            req.rp_id, user_label
        );
        verify_user(&reason)?;

        let cred = &mut store.credentials[idx];
        cred.sign_count = cred.sign_count.saturating_add(1);
        let sign_count = cred.sign_count;
        let cred_id = decode_b64url_flexible(&cred.credential_id_b64)?;
        let user_handle = decode_b64url_flexible(&cred.user_id_b64).ok();
        let scalar = decode_b64url_flexible(&cred.private_key_scalar_b64)?;
        let signing_key = SigningKey::from_slice(&scalar).map_err(|err| {
            WebAuthnError::new("UnknownError", format!("corrupt stored P-256 key: {err}"))
        })?;

        let client_data_json =
            build_client_data_json("webauthn.get", &req.challenge, &req.origin, req.cross_origin);
        let client_data_hash = Sha256::digest(&client_data_json);

        // authenticatorData: rpIdHash (32) || flags (UP|UV = 0x05) || signCount (4)
        let rp_id_hash = Sha256::digest(req.rp_id.as_bytes());
        let mut auth_data = Vec::with_capacity(37);
        auth_data.extend_from_slice(&rp_id_hash);
        auth_data.push(0x01 | 0x04);
        auth_data.extend_from_slice(&sign_count.to_be_bytes());

        let mut signed_payload = Vec::with_capacity(auth_data.len() + client_data_hash.len());
        signed_payload.extend_from_slice(&auth_data);
        signed_payload.extend_from_slice(&client_data_hash);

        let sig: DerSignature = signing_key.sign(&signed_payload);
        let sig_bytes = sig.as_bytes().to_vec();

        self.save_file(&store)?;

        Ok(GetAssertionResponse {
            credential_id: cred_id,
            client_data_json,
            authenticator_data: auth_data,
            signature: sig_bytes,
            user_handle,
            authenticator_attachment: "platform".into(),
        })
    }

    pub fn has_credential_for(&self, rp_id: &str, allow_ids: &[Vec<u8>]) -> bool {
        let _guard = self.lock.lock().unwrap();
        let store = self.load_file();
        if allow_ids.is_empty() {
            return store.credentials.iter().any(|c| c.rp_id == rp_id);
        }
        let allow_b64: Vec<String> = allow_ids.iter().map(|id| URL_SAFE_NO_PAD.encode(id)).collect();
        store
            .credentials
            .iter()
            .any(|c| c.rp_id == rp_id && allow_b64.contains(&c.credential_id_b64))
    }
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn write_private_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(tmp, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::signature::Verifier as _;
    use p256::ecdsa::VerifyingKey;
    use p256::pkcs8::DecodePublicKey as _;

    #[test]
    fn validates_rp_id_against_origin_strictly() {
        assert_eq!(
            validate_rp_id_for_origin("github.com", "https://github.com").unwrap(),
            "github.com"
        );
        assert_eq!(
            validate_rp_id_for_origin("github.com", "https://gist.github.com").unwrap(),
            "github.com"
        );
        assert_eq!(
            validate_rp_id_for_origin("localhost", "http://localhost:8080").unwrap(),
            "localhost"
        );
        // Reject cross-domain spoofing, public suffixes, and non-https remote origins
        assert!(validate_rp_id_for_origin("google.com", "https://evil.example").is_err());
        assert!(validate_rp_id_for_origin("com", "https://github.com").is_err());
        assert!(validate_rp_id_for_origin("co.uk", "https://bank.co.uk").is_err());
        assert!(validate_rp_id_for_origin("example.com", "http://example.com").is_err());
    }

    #[test]
    fn local_touch_id_authenticator_creates_and_verifies_es256_signature() {
        let store_path = PathBuf::from(format!(
            "/tmp/browsish-webauthn-test-{}-{}.json",
            std::process::id(),
            now_unix_ms()
        ));
        let auth = LocalTouchIdAuthenticator::new(store_path.clone());

        let create_json = json!({
            "origin": "https://webauthn.io",
            "publicKey": {
                "rp": { "id": "webauthn.io", "name": "WebAuthn.io" },
                "user": {
                    "id": URL_SAFE_NO_PAD.encode(b"user-42"),
                    "name": "alice@example.com",
                    "displayName": "Alice"
                },
                "challenge": URL_SAFE_NO_PAD.encode(b"registration-challenge-123"),
                "pubKeyCredParams": [{ "type": "public-key", "alg": -7 }],
                "authenticatorSelection": { "authenticatorAttachment": "platform", "userVerification": "required" }
            }
        })
        .to_string();

        let create_req = parse_create_request_json(&create_json).unwrap();
        let created = auth.create(&create_req, |_reason| Ok(())).unwrap();
        assert_eq!(created.authenticator_attachment, "platform");
        assert_eq!(created.public_key_algorithm, Some(-7));
        let spki = created.public_key_spki.as_ref().unwrap();
        let vk = VerifyingKey::from_public_key_der(spki).unwrap();

        // Verify JSON serialization matches chrome.webAuthenticationProxy format
        let created_proxy: Value = serde_json::from_str(&created.to_proxy_response_json()).unwrap();
        assert_eq!(created_proxy["type"], "public-key");
        assert!(created_proxy["response"]["attestationObject"].is_string());

        // Now perform a get() assertion and cryptographically verify the ECDSA-SHA256 signature!
        let get_json = json!({
            "origin": "https://webauthn.io",
            "publicKey": {
                "rpId": "webauthn.io",
                "challenge": URL_SAFE_NO_PAD.encode(b"login-challenge-999"),
                "allowCredentials": [{
                    "type": "public-key",
                    "id": URL_SAFE_NO_PAD.encode(&created.credential_id)
                }]
            }
        })
        .to_string();

        let get_req = parse_get_request_json(&get_json).unwrap();
        let assertion = auth.get(&get_req, |_reason| Ok(())).unwrap();
        assert_eq!(assertion.credential_id, created.credential_id);
        assert_eq!(assertion.user_handle.as_deref(), Some(b"user-42".as_slice()));

        let mut signed = Vec::new();
        signed.extend_from_slice(&assertion.authenticator_data);
        signed.extend_from_slice(&Sha256::digest(&assertion.client_data_json));
        let der_sig = DerSignature::try_from(assertion.signature.as_slice()).unwrap();
        vk.verify(&signed, &der_sig)
            .expect("WebAuthn ES256 assertion signature must verify cleanly");

        let _ = std::fs::remove_file(&store_path);
    }
}
