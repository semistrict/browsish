//! Which tabs the HTTP API may look inside.
//!
//! Endpoints that hand out a tab's content (CDP, DevTools, screenshots, page archives, DOM
//! elements) serve agents, and an unlocked password manager would hand them the whole vault.
//! They find their tab with [`AppState::inspectable_tab`], which refuses a password manager's
//! pages. Chromium enforces the same rule on every DevTools client
//! (`chromium/browsish_capture/browsish_vault_extensions.h`), so this mostly gives a clear
//! error; it alone guards what the server reads over its own trusted session.

use std::sync::Arc;

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use bvs_producer_chromium::ChromiumSession;
use serde_json::json;

use crate::{AppState, ProducerBackend, TabEntry, json_resp};

pub(crate) struct InspectableTab {
    pub(crate) tab_id: u32,
    pub(crate) session: Arc<ChromiumSession>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum NotInspectable {
    NoActiveTab,
    NoSuchTab(u32),
    Vault(u32),
}

impl IntoResponse for NotInspectable {
    fn into_response(self) -> Response {
        match self {
            Self::NoActiveTab => json_resp(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({ "error": "no active Chromium session" }),
            ),
            Self::NoSuchTab(id) => json_resp(
                StatusCode::NOT_FOUND,
                json!({ "error": format!("tab {id} not found") }),
            ),
            Self::Vault(id) => json_resp(
                StatusCode::FORBIDDEN,
                json!({
                    "error": format!(
                        "tab {id} is a password manager, which only the person using the browser can see"
                    ),
                    "vault": true,
                }),
            ),
        }
    }
}

impl AppState {
    /// Whether `url` belongs to a password manager extension.
    pub(crate) fn is_vault_url(&self, url: &str) -> bool {
        match &self.backend {
            ProducerBackend::InProcess(host) => host
                .is_vault_url
                .is_some_and(|is_vault_url| is_vault_url(url.as_ptr().cast(), url.len())),
            // No extensions.
            ProducerBackend::ExternalChromium(_) | ProducerBackend::Synthetic => false,
        }
    }

    /// Whether `tab` is a password manager's popup, side panel or page. A popup is one from
    /// the start, before its page has a URL.
    pub(crate) fn is_vault_tab(&self, tab: &TabEntry) -> bool {
        self.is_vault_url(&tab.session.meta_snapshot().url)
            || tab
                .extension_id
                .as_ref()
                .is_some_and(|id| self.is_vault_url(&format!("chrome-extension://{id}/")))
    }

    /// The tab `tab_id`, or the active one, unless it shows a password manager.
    pub(crate) fn inspectable_tab(
        &self,
        tab_id: Option<u32>,
    ) -> Result<InspectableTab, NotInspectable> {
        let pool = self.tab_pool.lock().unwrap();
        let (id, missing) = match tab_id {
            Some(id) => (Some(id), NotInspectable::NoSuchTab(id)),
            None => (pool.active_page_tab_id(), NotInspectable::NoActiveTab),
        };
        let tab = pool
            .tabs
            .iter()
            .find(|t| Some(t.tab_id) == id)
            .ok_or(missing)?;
        if self.is_vault_tab(tab) {
            return Err(NotInspectable::Vault(tab.tab_id));
        }
        Ok(InspectableTab {
            tab_id: tab.tab_id,
            session: Arc::clone(&tab.session),
        })
    }
}
