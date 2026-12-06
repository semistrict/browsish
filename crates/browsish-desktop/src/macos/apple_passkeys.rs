use std::cell::RefCell;
use std::ffi::{CStr, c_char, c_void};
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};

use block2::RcBlock;
use dispatch2::DispatchQueue;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, Bool, ProtocolObject};
use objc2::{AnyThread, DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send};
use objc2_app_kit::{NSApplication, NSBackingStoreType, NSWindow, NSWindowStyleMask};
use objc2_authentication_services::{
    ASAuthorization, ASAuthorizationController, ASAuthorizationControllerDelegate,
    ASAuthorizationControllerPresentationContextProviding,
    ASAuthorizationPlatformPublicKeyCredentialAssertion,
    ASAuthorizationPlatformPublicKeyCredentialDescriptor,
    ASAuthorizationPlatformPublicKeyCredentialProvider,
    ASAuthorizationPlatformPublicKeyCredentialRegistration,
    ASAuthorizationPublicKeyCredentialAssertion,
    ASAuthorizationPublicKeyCredentialAssertionRequest, ASAuthorizationPublicKeyCredentialAttachment,
    ASAuthorizationPublicKeyCredentialAttestationKindDirect,
    ASAuthorizationPublicKeyCredentialAttestationKindEnterprise,
    ASAuthorizationPublicKeyCredentialAttestationKindIndirect,
    ASAuthorizationPublicKeyCredentialAttestationKindNone,
    ASAuthorizationPublicKeyCredentialRegistration,
    ASAuthorizationPublicKeyCredentialRegistrationRequest,
    ASAuthorizationPublicKeyCredentialUserVerificationPreferenceDiscouraged,
    ASAuthorizationPublicKeyCredentialUserVerificationPreferencePreferred,
    ASAuthorizationPublicKeyCredentialUserVerificationPreferenceRequired, ASAuthorizationRequest,
    ASAuthorizationSecurityKeyPublicKeyCredentialAssertion,
    ASAuthorizationSecurityKeyPublicKeyCredentialDescriptor,
    ASAuthorizationSecurityKeyPublicKeyCredentialProvider,
    ASAuthorizationSecurityKeyPublicKeyCredentialRegistration,
    ASAuthorizationWebBrowserPlatformPublicKeyCredentialAssertionRequest,
    ASAuthorizationWebBrowserPlatformPublicKeyCredentialProvider,
    ASAuthorizationWebBrowserPlatformPublicKeyCredentialRegistrationRequest,
    ASAuthorizationWebBrowserPublicKeyCredentialManager,
    ASAuthorizationWebBrowserPublicKeyCredentialManagerAuthorizationState,
    ASAuthorizationWebBrowserSecurityKeyPublicKeyCredentialProvider, ASPresentationAnchor,
    ASPublicKeyCredential, ASPublicKeyCredentialClientData,
    ASPublicKeyCredentialClientDataCrossOriginValue,
};
use objc2_foundation::{NSArray, NSData, NSError, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString};
use objc2_local_authentication::{LAContext, LAPolicy};
use serde::Serialize;
use tracing::{info, warn};

use crate::webauthn::{
    CreateAttestationResponse, GetAssertionResponse, ParsedCreateRequest, ParsedGetRequest,
    WebAuthnError,
};

pub const APPLE_BROWSER_PASSKEYS_ENTITLEMENT: &str =
    "com.apple.developer.web-browser.public-key-credential";

// Direct FFI to macOS Security.framework & CoreFoundation for runtime entitlement inspection.
#[link(name = "Security", kind = "framework")]
unsafe extern "C" {
    fn SecTaskCreateFromSelf(allocator: *const c_void) -> *const c_void;
    fn SecTaskCopyValueForEntitlement(
        task: *const c_void,
        entitlement: *const c_void,
        error: *mut *const c_void,
    ) -> *const c_void;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFStringCreateWithCString(
        alloc: *const c_void,
        c_str: *const c_char,
        encoding: u32,
    ) -> *const c_void;
    fn CFGetTypeID(cf: *const c_void) -> usize;
    fn CFBooleanGetTypeID() -> usize;
    fn CFBooleanGetValue(boolean: *const c_void) -> u8;
    fn CFRelease(cf: *const c_void);
}

const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

/// Checks at runtime whether the running `Browsish.app` process carries a boolean entitlement.
pub fn has_boolean_entitlement(entitlement: &str) -> bool {
    let Ok(c_name) = std::ffi::CString::new(entitlement) else {
        return false;
    };
    unsafe {
        let task = SecTaskCreateFromSelf(std::ptr::null());
        if task.is_null() {
            return false;
        }
        let key = CFStringCreateWithCString(
            std::ptr::null(),
            c_name.as_ptr(),
            K_CF_STRING_ENCODING_UTF8,
        );
        if key.is_null() {
            CFRelease(task);
            return false;
        }
        let mut err: *const c_void = std::ptr::null();
        let val = SecTaskCopyValueForEntitlement(task, key, &mut err);
        CFRelease(key);
        CFRelease(task);
        if !err.is_null() {
            CFRelease(err);
        }
        if val.is_null() {
            return false;
        }
        let result = CFGetTypeID(val) == CFBooleanGetTypeID() && CFBooleanGetValue(val) != 0;
        CFRelease(val);
        result
    }
}

pub fn has_apple_browser_passkeys_entitlement() -> bool {
    has_boolean_entitlement(APPLE_BROWSER_PASSKEYS_ENTITLEMENT)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PasskeysCapabilitySnapshot {
    pub has_apple_browser_entitlement: bool,
    pub apple_api_classes_present: bool,
    pub apple_passkeys_auth_state: String,
    pub apple_passkeys_available: bool,
    pub apple_passwords_helper_allowed: bool,
    pub touch_id_available: bool,
    pub active_backend: String,
}

pub fn probe_browser_entitlements() -> PasskeysCapabilitySnapshot {
    let has_entitlement = has_apple_browser_passkeys_entitlement();
    let force_apple = std::env::var("BROWSISH_FORCE_APPLE_PASSKEYS")
        .ok()
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));

    let apple_api_classes_present = AnyClass::get(
        CStr::from_bytes_with_nul(b"ASAuthorizationWebBrowserPublicKeyCredentialManager\0")
            .unwrap(),
    )
    .is_some()
        && AnyClass::get(
            CStr::from_bytes_with_nul(b"ASPublicKeyCredentialClientData\0").unwrap(),
        )
        .is_some();

    let apple_passkeys_auth_state = if !apple_api_classes_present {
        "os_too_old".to_owned()
    } else if !has_entitlement && !force_apple {
        "unentitled".to_owned()
    } else {
        unsafe {
            let mgr = ASAuthorizationWebBrowserPublicKeyCredentialManager::new();
            let state = mgr.authorizationStateForPlatformCredentials();
            match state {
                ASAuthorizationWebBrowserPublicKeyCredentialManagerAuthorizationState::Authorized => {
                    "authorized".to_owned()
                }
                ASAuthorizationWebBrowserPublicKeyCredentialManagerAuthorizationState::NotDetermined => {
                    "not_determined".to_owned()
                }
                ASAuthorizationWebBrowserPublicKeyCredentialManagerAuthorizationState::Denied => {
                    "denied".to_owned()
                }
                other => format!("unknown({})", other.0),
            }
        }
    };

    let touch_id_available = unsafe {
        let ctx = LAContext::new();
        ctx.canEvaluatePolicy_error(LAPolicy::DeviceOwnerAuthentication)
            .is_ok()
    };

    let apple_passkeys_available = (has_entitlement || force_apple)
        && apple_api_classes_present
        && apple_passkeys_auth_state != "denied"
        && apple_passkeys_auth_state != "not_supported";

    let active_backend = if apple_passkeys_available {
        "apple_passkeys".to_owned()
    } else if touch_id_available {
        "touch_id_fallback".to_owned()
    } else {
        "local_fallback".to_owned()
    };

    PasskeysCapabilitySnapshot {
        has_apple_browser_entitlement: has_entitlement,
        apple_api_classes_present,
        apple_passkeys_auth_state,
        apple_passkeys_available,
        apple_passwords_helper_allowed: has_entitlement,
        touch_id_available,
        active_backend,
    }
}

/// Triggers native macOS Touch ID / Apple Watch / macOS user password verification via `LAContext`.
pub fn authenticate_user_with_touch_id(
    reason: &str,
    canceled: &Arc<AtomicBool>,
) -> Result<(), WebAuthnError> {
    if canceled.load(Ordering::SeqCst) {
        return Err(WebAuthnError::new(
            "AbortError",
            "Passkey request was canceled",
        ));
    }

    let ctx = unsafe { LAContext::new() };
    if unsafe { ctx.canEvaluatePolicy_error(LAPolicy::DeviceOwnerAuthentication) }.is_err() {
        return Err(WebAuthnError::new(
            "NotAllowedError",
            "macOS user authentication (Touch ID / password) is unavailable in this session",
        ));
    }

    let (tx, rx) = mpsc::channel::<Result<(), WebAuthnError>>();
    let tx_slot = Arc::new(Mutex::new(Some(tx)));
    let tx_cb = Arc::clone(&tx_slot);

    let reply = RcBlock::new(move |success: Bool, err: *mut NSError| {
        let res = if success.as_bool() {
            Ok(())
        } else {
            let msg = if let Some(err_ref) = unsafe { err.as_ref() } {
                err_ref.localizedDescription().to_string()
            } else {
                "Touch ID verification failed".to_owned()
            };
            Err(WebAuthnError::new("NotAllowedError", msg))
        };
        if let Some(sender) = tx_cb.lock().unwrap().take() {
            let _ = sender.send(res);
        }
    });

    let reason_ns = NSString::from_str(reason);
    unsafe {
        ctx.evaluatePolicy_localizedReason_reply(
            LAPolicy::DeviceOwnerAuthentication,
            &reason_ns,
            &reply,
        );
    }

    loop {
        if canceled.load(Ordering::SeqCst) {
            unsafe { ctx.invalidate() };
            return Err(WebAuthnError::new(
                "AbortError",
                "Passkey request was canceled",
            ));
        }
        match rx.recv_timeout(std::time::Duration::from_millis(100)) {
            Ok(res) => return res,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return Err(WebAuthnError::new(
                    "AbortError",
                    "Touch ID prompt closed unexpectedly",
                ));
            }
        }
    }
}

enum AppleAuthOutcome {
    Create(CreateAttestationResponse),
    Get(GetAssertionResponse),
    Error(WebAuthnError),
}

struct DelegateIvars {
    tx: RefCell<Option<mpsc::Sender<AppleAuthOutcome>>>,
    is_create: bool,
    fallback_window: RefCell<Option<Retained<NSWindow>>>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = DelegateIvars]
    struct BrowsishAuthDelegate;

    unsafe impl NSObjectProtocol for BrowsishAuthDelegate {}

    unsafe impl ASAuthorizationControllerPresentationContextProviding for BrowsishAuthDelegate {
        #[unsafe(method_id(presentationAnchorForAuthorizationController:))]
        unsafe fn presentation_anchor(
            &self,
            _controller: &ASAuthorizationController,
        ) -> Retained<ASPresentationAnchor> {
            let mtm = MainThreadMarker::from(self);
            let app = NSApplication::sharedApplication(mtm);
            let win = if let Some(w) = app.keyWindow().or_else(|| app.mainWindow()) {
                w
            } else if let Some(w) = self.ivars().fallback_window.borrow().clone() {
                w
            } else {
                let rect = NSRect::new(NSPoint::new(100.0, 100.0), NSSize::new(400.0, 300.0));
                let w = unsafe {
                    NSWindow::initWithContentRect_styleMask_backing_defer(
                        NSWindow::alloc(mtm),
                        rect,
                        NSWindowStyleMask::Titled,
                        NSBackingStoreType::Buffered,
                        false,
                    )
                };
                *self.ivars().fallback_window.borrow_mut() = Some(w.clone());
                w
            };
            Retained::into_super(Retained::into_super(win))
        }
    }

    unsafe impl ASAuthorizationControllerDelegate for BrowsishAuthDelegate {
        #[unsafe(method(authorizationController:didCompleteWithAuthorization:))]
        unsafe fn did_complete_with_authorization(
            &self,
            _controller: &ASAuthorizationController,
            authorization: &ASAuthorization,
        ) {
            let outcome = unsafe { extract_authorization_outcome(authorization, self.ivars().is_create) };
            if let Some(tx) = self.ivars().tx.borrow_mut().take() {
                let _ = tx.send(outcome);
            }
        }

        #[unsafe(method(authorizationController:didCompleteWithError:))]
        unsafe fn did_complete_with_error(
            &self,
            _controller: &ASAuthorizationController,
            error: &NSError,
        ) {
            let code = error.code();
            let desc = error.localizedDescription().to_string();
            // ASAuthorizationErrorCanceled == 1001: user explicitly dismissed the sheet; do NOT fallback.
            let err = if code == 1001 {
                WebAuthnError::new("NotAllowedError", "User canceled passkey prompt")
            } else {
                warn!(code, desc = %desc, "Apple AuthenticationServices passkey error; permitting graceful fallback");
                WebAuthnError::fallback(
                    "NotSupportedError",
                    format!("Apple Passkeys unavailable (code {code}): {desc}"),
                )
            };
            if let Some(tx) = self.ivars().tx.borrow_mut().take() {
                let _ = tx.send(AppleAuthOutcome::Error(err));
            }
        }
    }
);

impl BrowsishAuthDelegate {
    fn new(
        mtm: MainThreadMarker,
        tx: mpsc::Sender<AppleAuthOutcome>,
        is_create: bool,
    ) -> Retained<Self> {
        let this = mtm.alloc::<Self>().set_ivars(DelegateIvars {
            tx: RefCell::new(Some(tx)),
            is_create,
            fallback_window: RefCell::new(None),
        });
        unsafe { msg_send![super(this), init] }
    }
}

fn nsdata_to_vec(data: &NSData) -> Vec<u8> {
    data.to_vec()
}

fn attachment_to_string(att: ASAuthorizationPublicKeyCredentialAttachment) -> String {
    match att {
        ASAuthorizationPublicKeyCredentialAttachment::Platform => "platform".to_owned(),
        ASAuthorizationPublicKeyCredentialAttachment::CrossPlatform => "cross-platform".to_owned(),
        _ => "platform".to_owned(),
    }
}

unsafe fn extract_authorization_outcome(
    authorization: &ASAuthorization,
    is_create: bool,
) -> AppleAuthOutcome {
    let cred = unsafe { authorization.credential() };
    let obj: &NSObject = unsafe { &*((&*cred as *const ProtocolObject<_>).cast::<NSObject>()) };

    if is_create {
        if let Some(reg) = obj.downcast_ref::<ASAuthorizationPlatformPublicKeyCredentialRegistration>()
        {
            let Some(att) = (unsafe { reg.rawAttestationObject() }) else {
                return AppleAuthOutcome::Error(WebAuthnError::fallback(
                    "UnknownError",
                    "Apple platform registration missing rawAttestationObject",
                ));
            };
            let attachment = attachment_to_string(unsafe { reg.attachment() });
            let transports = if attachment == "platform" {
                vec!["internal".into(), "hybrid".into()]
            } else {
                vec!["hybrid".into(), "usb".into()]
            };
            return AppleAuthOutcome::Create(CreateAttestationResponse {
                credential_id: nsdata_to_vec(&*unsafe { reg.credentialID() }),
                client_data_json: nsdata_to_vec(&*unsafe { reg.rawClientDataJSON() }),
                attestation_object: nsdata_to_vec(&att),
                authenticator_data: None,
                public_key_spki: None,
                public_key_algorithm: None,
                transports,
                authenticator_attachment: attachment,
            });
        }
        if let Some(reg) =
            obj.downcast_ref::<ASAuthorizationSecurityKeyPublicKeyCredentialRegistration>()
        {
            let Some(att) = (unsafe { reg.rawAttestationObject() }) else {
                return AppleAuthOutcome::Error(WebAuthnError::fallback(
                    "UnknownError",
                    "Apple security key registration missing rawAttestationObject",
                ));
            };
            return AppleAuthOutcome::Create(CreateAttestationResponse {
                credential_id: nsdata_to_vec(&*unsafe { reg.credentialID() }),
                client_data_json: nsdata_to_vec(&*unsafe { reg.rawClientDataJSON() }),
                attestation_object: nsdata_to_vec(&att),
                authenticator_data: None,
                public_key_spki: None,
                public_key_algorithm: None,
                transports: vec!["usb".into(), "nfc".into()],
                authenticator_attachment: "cross-platform".into(),
            });
        }
    } else {
        if let Some(assertion) =
            obj.downcast_ref::<ASAuthorizationPlatformPublicKeyCredentialAssertion>()
        {
            let attachment = attachment_to_string(unsafe { assertion.attachment() });
            let user_id = nsdata_to_vec(&*unsafe { assertion.userID() });
            return AppleAuthOutcome::Get(GetAssertionResponse {
                credential_id: nsdata_to_vec(&*unsafe { assertion.credentialID() }),
                client_data_json: nsdata_to_vec(&*unsafe { assertion.rawClientDataJSON() }),
                authenticator_data: nsdata_to_vec(&*unsafe { assertion.rawAuthenticatorData() }),
                signature: nsdata_to_vec(&*unsafe { assertion.signature() }),
                user_handle: (!user_id.is_empty()).then_some(user_id),
                authenticator_attachment: attachment,
            });
        }
        if let Some(assertion) =
            obj.downcast_ref::<ASAuthorizationSecurityKeyPublicKeyCredentialAssertion>()
        {
            let user_id = nsdata_to_vec(&*unsafe { assertion.userID() });
            return AppleAuthOutcome::Get(GetAssertionResponse {
                credential_id: nsdata_to_vec(&*unsafe { assertion.credentialID() }),
                client_data_json: nsdata_to_vec(&*unsafe { assertion.rawClientDataJSON() }),
                authenticator_data: nsdata_to_vec(&*unsafe { assertion.rawAuthenticatorData() }),
                signature: nsdata_to_vec(&*unsafe { assertion.signature() }),
                user_handle: (!user_id.is_empty()).then_some(user_id),
                authenticator_attachment: "cross-platform".into(),
            });
        }
    }

    AppleAuthOutcome::Error(WebAuthnError::fallback(
        "NotSupportedError",
        "Unexpected credential type returned by AuthenticationServices",
    ))
}

unsafe fn build_client_data(
    challenge: &[u8],
    origin: &str,
    top_origin: Option<&str>,
    cross_origin: bool,
) -> Retained<ASPublicKeyCredentialClientData> {
    let challenge_data = NSData::with_bytes(challenge);
    let origin_ns = NSString::from_str(origin);
    let client_data = unsafe {
        ASPublicKeyCredentialClientData::initWithChallenge_origin(
            ASPublicKeyCredentialClientData::alloc(),
            &challenge_data,
            &origin_ns,
        )
    };
    if let Some(top) = top_origin {
        let top_ns = NSString::from_str(top);
        unsafe { client_data.setTopOrigin(Some(&top_ns)) };
    }
    if cross_origin {
        unsafe {
            client_data.setCrossOrigin(
                ASPublicKeyCredentialClientDataCrossOriginValue::CrossOrigin,
            );
        }
    }
    client_data
}

fn map_uv_preference(uv: Option<&str>) -> Option<&'static NSString> {
    unsafe {
        match uv {
            Some("required") => ASAuthorizationPublicKeyCredentialUserVerificationPreferenceRequired,
            Some("discouraged") => {
                ASAuthorizationPublicKeyCredentialUserVerificationPreferenceDiscouraged
            }
            _ => ASAuthorizationPublicKeyCredentialUserVerificationPreferencePreferred,
        }
    }
}

fn map_attestation_pref(att: Option<&str>) -> Option<&'static NSString> {
    unsafe {
        match att {
            Some("direct") => ASAuthorizationPublicKeyCredentialAttestationKindDirect,
            Some("indirect") => ASAuthorizationPublicKeyCredentialAttestationKindIndirect,
            Some("enterprise") => ASAuthorizationPublicKeyCredentialAttestationKindEnterprise,
            _ => ASAuthorizationPublicKeyCredentialAttestationKindNone,
        }
    }
}

/// Runs Apple's native Web Browser Passkeys registration sheet (`ASAuthorizationWebBrowserPlatformPublicKeyCredentialProvider`).
/// Requires `com.apple.developer.web-browser.public-key-credential`; gracefully returns
/// `WebAuthnError { should_fallback: true }` when unentitled or unsupported so Browsish falls back to Touch ID.
pub fn perform_apple_passkeys_create(
    req: &ParsedCreateRequest,
    canceled: &Arc<AtomicBool>,
) -> Result<CreateAttestationResponse, WebAuthnError> {
    let caps = probe_browser_entitlements();
    if !caps.apple_passkeys_available {
        return Err(WebAuthnError::fallback(
            "NotSupportedError",
            format!(
                "Apple browser passkeys not active (entitled={}, state={})",
                caps.has_apple_browser_entitlement, caps.apple_passkeys_auth_state
            ),
        ));
    }

    let req_cloned = req.clone();
    let (tx, rx) = mpsc::channel::<AppleAuthOutcome>();
    let (ctrl_tx, ctrl_rx) = mpsc::channel::<(usize, usize)>();

    DispatchQueue::main().exec_async(move || {
        let Some(mtm) = MainThreadMarker::new() else {
            let _ = tx.send(AppleAuthOutcome::Error(WebAuthnError::fallback(
                "UnknownError",
                "main thread unavailable",
            )));
            return;
        };

        unsafe {
            let client_data = build_client_data(
                &req_cloned.challenge,
                &req_cloned.origin,
                req_cloned.top_origin.as_deref(),
                req_cloned.cross_origin,
            );
            let rp_id = NSString::from_str(&req_cloned.rp_id);
            let user_name = NSString::from_str(&req_cloned.user_name);
            let user_display = NSString::from_str(&req_cloned.user_display_name);
            let user_id = NSData::with_bytes(&req_cloned.user_id);

            let mut requests: Vec<Retained<ASAuthorizationRequest>> = Vec::new();

            if req_cloned.authenticator_attachment.as_deref() != Some("cross-platform") {
                let platform_provider =
                    ASAuthorizationPlatformPublicKeyCredentialProvider::initWithRelyingPartyIdentifier(
                        ASAuthorizationPlatformPublicKeyCredentialProvider::alloc(),
                        &rp_id,
                    );
                let platform_req = platform_provider
                    .createCredentialRegistrationRequestWithClientData_name_userID(
                        &client_data,
                        &user_name,
                        &user_id,
                    );
                platform_req.setShouldShowHybridTransport(true);
                if let Some(uv) = map_uv_preference(req_cloned.user_verification.as_deref()) {
                    platform_req.setUserVerificationPreference(uv);
                }
                if let Some(att) = map_attestation_pref(req_cloned.attestation.as_deref()) {
                    platform_req.setAttestationPreference(att);
                }
                if !req_cloned.exclude_credential_ids.is_empty() {
                    let descs: Vec<Retained<ASAuthorizationPlatformPublicKeyCredentialDescriptor>> =
                        req_cloned
                            .exclude_credential_ids
                            .iter()
                            .map(|id| {
                                let d = NSData::with_bytes(id);
                                ASAuthorizationPlatformPublicKeyCredentialDescriptor::initWithCredentialID(
                                    ASAuthorizationPlatformPublicKeyCredentialDescriptor::alloc(),
                                    &d,
                                )
                            })
                            .collect();
                    let arr = NSArray::from_retained_slice(&descs);
                    ASAuthorizationWebBrowserPlatformPublicKeyCredentialRegistrationRequest::setExcludedCredentials(
                        &*platform_req,
                        Some(&arr),
                    );
                }
                requests.push(Retained::into_super(platform_req));
            }

            if req_cloned.authenticator_attachment.as_deref() != Some("platform") {
                let sk_provider =
                    ASAuthorizationSecurityKeyPublicKeyCredentialProvider::initWithRelyingPartyIdentifier(
                        ASAuthorizationSecurityKeyPublicKeyCredentialProvider::alloc(),
                        &rp_id,
                    );
                let sk_req = sk_provider
                    .createCredentialRegistrationRequestWithClientData_displayName_name_userID(
                        &client_data,
                        &user_display,
                        &user_name,
                        &user_id,
                    );
                if let Some(uv) = map_uv_preference(req_cloned.user_verification.as_deref()) {
                    sk_req.setUserVerificationPreference(uv);
                }
                if let Some(att) = map_attestation_pref(req_cloned.attestation.as_deref()) {
                    sk_req.setAttestationPreference(att);
                }
                if !req_cloned.exclude_credential_ids.is_empty() {
                    let descs: Vec<
                        Retained<ASAuthorizationSecurityKeyPublicKeyCredentialDescriptor>,
                    > = req_cloned
                        .exclude_credential_ids
                        .iter()
                        .map(|id| {
                            let d = NSData::with_bytes(id);
                            let transports = NSArray::new();
                            ASAuthorizationSecurityKeyPublicKeyCredentialDescriptor::initWithCredentialID_transports(
                                ASAuthorizationSecurityKeyPublicKeyCredentialDescriptor::alloc(),
                                &d,
                                &transports,
                            )
                        })
                        .collect();
                    let arr = NSArray::from_retained_slice(&descs);
                    sk_req.setExcludedCredentials(&arr);
                }
                requests.push(Retained::into_super(sk_req));
            }

            let req_array = NSArray::from_retained_slice(&requests);
            let controller = ASAuthorizationController::initWithAuthorizationRequests(
                ASAuthorizationController::alloc(),
                &req_array,
            );
            let delegate = BrowsishAuthDelegate::new(mtm, tx, true);
            controller.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
            controller.setPresentationContextProvider(Some(ProtocolObject::from_ref(&*delegate)));

            let ctrl_ptr = Retained::into_raw(controller) as usize;
            let del_ptr = Retained::into_raw(delegate) as usize;
            let _ = ctrl_tx.send((ctrl_ptr, del_ptr));

            info!(rp_id = %req_cloned.rp_id, "presenting Apple Passkeys registration sheet");
            let ctrl_ref = &*(ctrl_ptr as *const ASAuthorizationController);
            ctrl_ref.performRequests();
        }
    });

    let ptrs = ctrl_rx.recv().ok();
    let res = wait_for_outcome(rx, canceled, ptrs);
    match res {
        AppleAuthOutcome::Create(c) => Ok(c),
        AppleAuthOutcome::Error(e) => Err(e),
        AppleAuthOutcome::Get(_) => Err(WebAuthnError::fallback(
            "UnknownError",
            "unexpected assertion response for create",
        )),
    }
}

/// Runs Apple's native Web Browser Passkeys assertion sheet (`ASAuthorizationWebBrowserPlatformPublicKeyCredentialProvider`).
pub fn perform_apple_passkeys_get(
    req: &ParsedGetRequest,
    canceled: &Arc<AtomicBool>,
) -> Result<GetAssertionResponse, WebAuthnError> {
    let caps = probe_browser_entitlements();
    if !caps.apple_passkeys_available {
        return Err(WebAuthnError::fallback(
            "NotSupportedError",
            format!(
                "Apple browser passkeys not active (entitled={}, state={})",
                caps.has_apple_browser_entitlement, caps.apple_passkeys_auth_state
            ),
        ));
    }

    let req_cloned = req.clone();
    let (tx, rx) = mpsc::channel::<AppleAuthOutcome>();
    let (ctrl_tx, ctrl_rx) = mpsc::channel::<(usize, usize)>();

    DispatchQueue::main().exec_async(move || {
        let Some(mtm) = MainThreadMarker::new() else {
            let _ = tx.send(AppleAuthOutcome::Error(WebAuthnError::fallback(
                "UnknownError",
                "main thread unavailable",
            )));
            return;
        };

        unsafe {
            let client_data = build_client_data(
                &req_cloned.challenge,
                &req_cloned.origin,
                req_cloned.top_origin.as_deref(),
                req_cloned.cross_origin,
            );
            let rp_id = NSString::from_str(&req_cloned.rp_id);

            let platform_provider =
                ASAuthorizationPlatformPublicKeyCredentialProvider::initWithRelyingPartyIdentifier(
                    ASAuthorizationPlatformPublicKeyCredentialProvider::alloc(),
                    &rp_id,
                );
            let platform_req =
                platform_provider.createCredentialAssertionRequestWithClientData(&client_data);
            platform_req.setShouldShowHybridTransport(true);
            if let Some(uv) = map_uv_preference(req_cloned.user_verification.as_deref()) {
                platform_req.setUserVerificationPreference(uv);
            }
            if !req_cloned.allow_credential_ids.is_empty() {
                let descs: Vec<Retained<ASAuthorizationPlatformPublicKeyCredentialDescriptor>> =
                    req_cloned
                        .allow_credential_ids
                        .iter()
                        .map(|id| {
                            let d = NSData::with_bytes(id);
                            ASAuthorizationPlatformPublicKeyCredentialDescriptor::initWithCredentialID(
                                ASAuthorizationPlatformPublicKeyCredentialDescriptor::alloc(),
                                &d,
                            )
                        })
                        .collect();
                let arr = NSArray::from_retained_slice(&descs);
                platform_req.setAllowedCredentials(&arr);
            }

            let sk_provider =
                ASAuthorizationSecurityKeyPublicKeyCredentialProvider::initWithRelyingPartyIdentifier(
                    ASAuthorizationSecurityKeyPublicKeyCredentialProvider::alloc(),
                    &rp_id,
                );
            let sk_req = sk_provider.createCredentialAssertionRequestWithClientData(&client_data);
            if let Some(uv) = map_uv_preference(req_cloned.user_verification.as_deref()) {
                sk_req.setUserVerificationPreference(uv);
            }
            if !req_cloned.allow_credential_ids.is_empty() {
                let descs: Vec<
                    Retained<ASAuthorizationSecurityKeyPublicKeyCredentialDescriptor>,
                > = req_cloned
                    .allow_credential_ids
                    .iter()
                    .map(|id| {
                        let d = NSData::with_bytes(id);
                        let transports = NSArray::new();
                        ASAuthorizationSecurityKeyPublicKeyCredentialDescriptor::initWithCredentialID_transports(
                            ASAuthorizationSecurityKeyPublicKeyCredentialDescriptor::alloc(),
                            &d,
                            &transports,
                        )
                    })
                    .collect();
                let arr = NSArray::from_retained_slice(&descs);
                sk_req.setAllowedCredentials(&arr);
            }

            let requests: Vec<Retained<ASAuthorizationRequest>> = vec![
                Retained::into_super(platform_req),
                Retained::into_super(sk_req),
            ];
            let req_array = NSArray::from_retained_slice(&requests);
            let controller = ASAuthorizationController::initWithAuthorizationRequests(
                ASAuthorizationController::alloc(),
                &req_array,
            );
            let delegate = BrowsishAuthDelegate::new(mtm, tx, false);
            controller.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
            controller.setPresentationContextProvider(Some(ProtocolObject::from_ref(&*delegate)));

            let ctrl_ptr = Retained::into_raw(controller) as usize;
            let del_ptr = Retained::into_raw(delegate) as usize;
            let _ = ctrl_tx.send((ctrl_ptr, del_ptr));

            info!(rp_id = %req_cloned.rp_id, "presenting Apple Passkeys sign-in sheet");
            let ctrl_ref = &*(ctrl_ptr as *const ASAuthorizationController);
            ctrl_ref.performRequests();
        }
    });

    let ptrs = ctrl_rx.recv().ok();
    let res = wait_for_outcome(rx, canceled, ptrs);
    match res {
        AppleAuthOutcome::Get(g) => Ok(g),
        AppleAuthOutcome::Error(e) => Err(e),
        AppleAuthOutcome::Create(_) => Err(WebAuthnError::fallback(
            "UnknownError",
            "unexpected registration response for get",
        )),
    }
}

fn wait_for_outcome(
    rx: mpsc::Receiver<AppleAuthOutcome>,
    canceled: &Arc<AtomicBool>,
    ptrs: Option<(usize, usize)>,
) -> AppleAuthOutcome {
    let release_ptrs = |ptrs: Option<(usize, usize)>| {
        if let Some((ctrl_ptr, del_ptr)) = ptrs {
            DispatchQueue::main().exec_async(move || unsafe {
                if let Some(nn) = NonNull::new(ctrl_ptr as *mut ASAuthorizationController) {
                    let _ = Retained::from_raw(nn.as_ptr());
                }
                if let Some(nn) = NonNull::new(del_ptr as *mut BrowsishAuthDelegate) {
                    let _ = Retained::from_raw(nn.as_ptr());
                }
            });
        }
    };

    loop {
        if canceled.load(Ordering::SeqCst) {
            if let Some((ctrl_ptr, _)) = ptrs {
                DispatchQueue::main().exec_async(move || unsafe {
                    if let Some(nn) = NonNull::new(ctrl_ptr as *mut ASAuthorizationController) {
                        nn.as_ref().cancel();
                    }
                });
            }
            // Wait briefly for delegate error callback before releasing objects.
            let _ = rx.recv_timeout(std::time::Duration::from_millis(250));
            release_ptrs(ptrs);
            return AppleAuthOutcome::Error(WebAuthnError::new(
                "AbortError",
                "Passkey request was canceled",
            ));
        }
        match rx.recv_timeout(std::time::Duration::from_millis(100)) {
            Ok(outcome) => {
                release_ptrs(ptrs);
                return outcome;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                release_ptrs(ptrs);
                return AppleAuthOutcome::Error(WebAuthnError::fallback(
                    "AbortError",
                    "Apple Passkeys controller disconnected",
                ));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_entitlement_probe_degrades_gracefully_in_unentitled_dev_binary() {
        let caps = probe_browser_entitlements();
        // Dev test binaries are not signed with Apple's restricted browser entitlement
        assert!(!caps.has_apple_browser_entitlement);
        assert!(
            caps.apple_api_classes_present,
            "macOS 13.5+ should expose ASAuthorizationWebBrowserPublicKeyCredentialManager"
        );
        assert_eq!(caps.apple_passkeys_auth_state, "unentitled");
        assert!(!caps.apple_passkeys_available);
        assert!(!caps.apple_passwords_helper_allowed);
        assert!(
            caps.active_backend == "touch_id_fallback" || caps.active_backend == "local_fallback",
            "expected graceful fallback backend, got {}",
            caps.active_backend
        );
    }

    #[test]
    fn apple_passkeys_returns_fallback_error_when_unentitled() {
        let req = crate::webauthn::parse_get_request_json(
            r#"{"origin":"https://github.com","publicKey":{"rpId":"github.com","challenge":"AQIDBA"}}"#,
        )
        .unwrap();
        let canceled = Arc::new(AtomicBool::new(false));
        let err = perform_apple_passkeys_get(&req, &canceled).unwrap_err();
        assert!(
            err.should_fallback,
            "unentitled Apple Passkeys call must signal should_fallback=true, got: {err:?}"
        );
    }
}
