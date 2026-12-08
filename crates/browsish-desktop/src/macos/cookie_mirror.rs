//! Mirrors the web view's cookie store into [`link_access::JAR`], so the app's own connections
//! to a capability link carry the access token the web view holds for it (see link_access.rs).

use std::ptr::NonNull;

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2::{MainThreadMarker, MainThreadOnly, define_class, msg_send};
use objc2_foundation::{NSArray, NSHTTPCookie, NSObject, NSObjectProtocol};
use objc2_web_kit::{WKHTTPCookieStore, WKHTTPCookieStoreObserver};

use crate::link_access::{self, StoredCookie};

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    struct BrowsishCookieMirror;

    unsafe impl NSObjectProtocol for BrowsishCookieMirror {}

    unsafe impl WKHTTPCookieStoreObserver for BrowsishCookieMirror {
        #[unsafe(method(cookiesDidChangeInCookieStore:))]
        unsafe fn cookies_did_change(&self, cookie_store: &WKHTTPCookieStore) {
            refresh(cookie_store);
        }
    }
);

/// Starts mirroring `cookie_store` for the rest of the process. The store does not retain its
/// observers, so the mirror is leaked: it lives exactly as long as the app.
pub fn start(cookie_store: &WKHTTPCookieStore, mtm: MainThreadMarker) {
    link_access::begin_mirroring();
    let mirror: Retained<BrowsishCookieMirror> =
        unsafe { msg_send![super(mtm.alloc::<BrowsishCookieMirror>().set_ivars(())), init] };
    unsafe { cookie_store.addObserver(ProtocolObject::from_ref(&*mirror)) };
    std::mem::forget(mirror);
    refresh(cookie_store);
}

fn refresh(cookie_store: &WKHTTPCookieStore) {
    let on_cookies = RcBlock::new(|cookies: NonNull<NSArray<NSHTTPCookie>>| {
        let cookies = unsafe { cookies.as_ref() };
        link_access::JAR.replace_all(cookies.iter().map(|c| StoredCookie {
            name: c.name().to_string(),
            value: c.value().to_string(),
            domain: c.domain().to_string(),
            path: c.path().to_string(),
            secure: c.isSecure(),
        }));
    });
    unsafe { cookie_store.getAllCookies(&on_cookies) };
}
