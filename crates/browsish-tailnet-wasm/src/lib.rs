//! WASM bindings for `browsish-tailnet-wasm`.

mod dns;
mod engine;
mod http1;
mod random;

use wasm_bindgen::prelude::*;

use crate::engine::{EngineInitConfig, HttpRequestInput, TailnetEngine};

#[wasm_bindgen]
pub struct WasmTailnet {
    inner: TailnetEngine,
}

#[wasm_bindgen]
impl WasmTailnet {
    #[wasm_bindgen(constructor)]
    pub fn new(config_json: &str) -> Result<WasmTailnet, JsValue> {
        let cfg: EngineInitConfig = serde_json::from_str(config_json)
            .map_err(|e| JsValue::from_str(&format!("invalid config JSON: {e}")))?;
        let inner = TailnetEngine::new(cfg).map_err(|e| JsValue::from_str(&e))?;
        Ok(WasmTailnet { inner })
    }

    pub fn export_keys_json(&self) -> String {
        serde_json::to_string(&self.inner.export_keys()).unwrap_or_default()
    }

    pub fn set_exit_node(&mut self, exit_node: &str) {
        self.inner.set_exit_node(exit_node);
    }

    pub fn start_control(&mut self, authority: &str) {
        self.inner.start_control(authority);
    }

    pub fn take_control_output(&mut self) -> Vec<u8> {
        self.inner.take_control_output()
    }

    pub fn feed_control(&mut self, data: &[u8]) -> Result<(), JsValue> {
        self.inner
            .feed_control(data)
            .map_err(|e| JsValue::from_str(&e))
    }

    pub fn desired_derp_json(&self) -> String {
        match self.inner.desired_derp_target() {
            Some(t) => serde_json::to_string(&t).unwrap_or_default(),
            None => String::new(),
        }
    }

    pub fn start_derp(&mut self, region_id: i32, host: &str, port: u16, now_ms: f64) {
        self.inner.start_derp(region_id, host, port, now_ms as u64);
    }

    pub fn take_derp_output(&mut self) -> Vec<u8> {
        self.inner.take_derp_output()
    }

    pub fn feed_derp(&mut self, data: &[u8], now_ms: f64) -> Result<(), JsValue> {
        self.inner
            .feed_derp(data, now_ms as u64)
            .map_err(|e| JsValue::from_str(&e))
    }

    pub fn is_tailnet_ready(&self) -> bool {
        self.inner.is_tailnet_ready()
    }

    pub fn is_tunnel_ready(&self) -> bool {
        self.inner.is_tunnel_ready()
    }

    pub fn can_route_host(&self, host: &str) -> bool {
        self.inner.can_route_host(host)
    }

    pub fn start_request(&mut self, req_json: &str, body: &[u8], now_ms: f64) -> Result<u32, JsValue> {
        let input: HttpRequestInput = serde_json::from_str(req_json)
            .map_err(|e| JsValue::from_str(&format!("invalid request JSON: {e}")))?;
        self.inner
            .start_request(input, body, now_ms as u64)
            .map_err(|e| JsValue::from_str(&e))
    }

    pub fn cancel_request(&mut self, id: u32) {
        self.inner.cancel_request(id);
    }

    pub fn tick(&mut self, now_ms: f64) {
        self.inner.tick(now_ms as u64);
    }

    pub fn poll_completed_meta_json(&mut self) -> String {
        match self.inner.poll_completed_meta() {
            Some(m) => serde_json::to_string(&m).unwrap_or_default(),
            None => String::new(),
        }
    }

    pub fn take_completed_body(&mut self, id: u32) -> Vec<u8> {
        self.inner.take_completed_body(id)
    }

    pub fn status_json(&self) -> String {
        serde_json::to_string(&self.inner.status()).unwrap_or_default()
    }
}
