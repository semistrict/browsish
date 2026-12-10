#ifndef BROWSISH_IOS_H
#define BROWSISH_IOS_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct BrowsishIosHost BrowsishIosHost;

typedef struct {
    void *user_data;
    void (*eval_js)(void *user_data, const char *utf8_ptr, size_t utf8_len);
    void (*set_metal_frame)(
        void *user_data,
        double x,
        double y,
        double width,
        double height,
        bool visible
    );
    void (*write_clipboard)(void *user_data, const char *utf8_ptr, size_t utf8_len);
    void (*wake_main)(void *user_data);
} BrowsishIosCallbacks;

void browsish_ios_init_logging(void);

void browsish_ios_begin_cookie_mirroring(void);

void browsish_ios_set_cookies_json(const char *json_utf8, size_t json_len);

BrowsishIosHost *browsish_ios_host_create(
    void *ca_metal_layer,
    double initial_scale,
    BrowsishIosCallbacks callbacks
);

void browsish_ios_host_destroy(BrowsishIosHost *host);

void browsish_ios_on_js_message(
    BrowsishIosHost *host,
    const char *json_utf8,
    size_t json_len
);

void browsish_ios_tick(
    BrowsishIosHost *host,
    double scale,
    bool is_foreground
);

void browsish_ios_render(
    BrowsishIosHost *host,
    double scale,
    bool sync_present
);

void browsish_ios_open_external_url(
    BrowsishIosHost *host,
    const char *url_utf8,
    size_t url_len
);

void browsish_ios_did_receive_memory_warning(BrowsishIosHost *host);

bool browsish_ios_has_active_animation(const BrowsishIosHost *host);

bool browsish_ios_is_zoomed(const BrowsishIosHost *host);

bool browsish_ios_is_fast_fling(const BrowsishIosHost *host);

void browsish_ios_cancel_fling(BrowsishIosHost *host);

void browsish_ios_touch_scroll_begin(
    BrowsishIosHost *host,
    float anchor_x,
    float anchor_y,
    float view_w,
    float view_h
);

void browsish_ios_touch_scroll_move(
    BrowsishIosHost *host,
    float cur_x,
    float cur_y,
    float dx,
    float dy
);

void browsish_ios_touch_scroll_end(
    BrowsishIosHost *host,
    float vx_px_per_ms,
    float vy_px_per_ms
);

#ifdef __cplusplus
}
#endif

#endif /* BROWSISH_IOS_H */
