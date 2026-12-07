#pragma once

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Callbacks provided by Chromium's in-process browser host to the embedded Rust
// server. Every function is thread-safe and posts work to BrowserMainThread.
typedef struct BrowsishHostCallbacks {
  void (*open_tab)(uint64_t tab_id,
                   const char* url,
                   size_t url_len,
                   uint32_t width,
                   uint32_t height);
  void (*close_tab)(uint64_t tab_id);
  void (*send_cdp)(uint64_t tab_id, const char* json, size_t json_len);
  void (*shutdown_browser)(void);
  // Generic JSON command channel (prompts, notifications, permissions,
  // extensions). Replies arrive asynchronously on `on_host_event`.
  // May be NULL when running on legacy headless_shell without Chrome host.
  void (*send_host_cmd)(const char* json, size_t json_len);
} BrowsishHostCallbacks;

// Callbacks provided by the embedded Rust server to Chromium's browser host.
// All callbacks must be non-blocking (enqueue onto an async channel and return).
typedef struct BrowsishRustCallbacks {
  void (*on_bvs_envelope)(uint64_t tab_id,
                          uint64_t conn_id,
                          const uint8_t* data,
                          size_t len);
  void (*on_cdp_message)(uint64_t tab_id, const char* json, size_t len);
  void (*on_tab_closed)(uint64_t tab_id);
  void (*on_host_event)(const char* json, size_t len);
} BrowsishRustCallbacks;

// Exported by Rust `libbrowsish_server.a` (localized single-binary).
int browsish_inproc_start(int argc,
                          const char** argv,
                          const BrowsishHostCallbacks* host);
void browsish_inproc_on_bvs_envelope(uint64_t tab_id,
                                     uint64_t conn_id,
                                     const uint8_t* data,
                                     size_t len);
void browsish_inproc_on_cdp_message(uint64_t tab_id,
                                    const char* json,
                                    size_t len);
void browsish_inproc_on_tab_closed(uint64_t tab_id);
void browsish_inproc_on_host_event(const char* json, size_t len);
int browsish_server_main(int argc, const char** argv);

#ifdef __cplusplus
}
#endif
