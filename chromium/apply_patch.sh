#!/usr/bin/env bash
set -euo pipefail

# Applies the minimal surgical browsish patches into Chromium:
#   - cc/browsish/* (per-LayerTree BVS vector capture + Mojo/socket transport)
#   - cc/raster + cc/tiles BROWSISH_SKIP_RASTER=1 bypass
#   - third_party/blink/renderer/platform/graphics/video_frame_submitter.cc (ExternalTexture I420 video)
#   - headless/lib/common/browsish_bvs.mojom (sandbox-safe Mojo BvsSink)
#   - headless/lib/renderer/browsish_renderer_bridge.{h,cc} (per-local-root Mojo bind, main + OOPIF)
#   - headless/lib/browser/browsish_browser_host.{h,cc} (in-proc multi-tab + DevTools)
#   - headless/app/browsish_main.cc + //headless:browsish single-binary target
#
# Idempotent: safe to re-run whenever chromium/browsish_capture/* changes.

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

resolve_chromium_dir() {
  if [ -n "${BROWSISH_CHROMIUM_DIR:-}" ]; then
    printf '%s\n' "$BROWSISH_CHROMIUM_DIR"
    return
  fi
  if [ -d "$ROOT/vendor/chromium/src" ]; then
    printf '%s\n' "$ROOT/vendor/chromium"
    return
  fi
  local common_git
  if common_git="$(git -C "$ROOT" rev-parse --git-common-dir 2>/dev/null)"; then
    local main_root
    main_root="$(cd "$ROOT" && cd "$common_git/.." && pwd)"
    if [ -d "$main_root/vendor/chromium/src" ]; then
      printf '%s\n' "$main_root/vendor/chromium"
      return
    fi
  fi
  printf '%s\n' "$ROOT/vendor/chromium"
}

CHROOT="$(resolve_chromium_dir)"
SRC="$CHROOT/src"
CAP_SRC="$ROOT/chromium/browsish_capture"
CAP_DST="$SRC/cc/browsish"

if [ ! -d "$SRC/cc" ]; then
  echo "error: Chromium checkout not found at $SRC (set BROWSISH_CHROMIUM_DIR or run chromium/setup.sh)" >&2
  exit 1
fi

echo "==> Applying browsish patches into $SRC"

mkdir -p "$CAP_DST"
cp "$CAP_SRC"/bvs_writer.h "$CAP_SRC"/bvs_writer.cc \
   "$CAP_SRC"/bvs_sk_canvas.h "$CAP_SRC"/bvs_sk_canvas.cc \
   "$CAP_SRC"/scene_capturer.h "$CAP_SRC"/scene_capturer.cc \
   "$CAP_DST/"

cp "$CAP_SRC"/browsish_bvs.mojom "$SRC/headless/lib/common/browsish_bvs.mojom"
cp "$CAP_SRC"/browsish_ffi.h "$SRC/headless/lib/common/browsish_ffi.h"
cp "$CAP_SRC"/browsish_renderer_bridge.h "$SRC/headless/lib/renderer/browsish_renderer_bridge.h"
cp "$CAP_SRC"/browsish_renderer_bridge.cc "$SRC/headless/lib/renderer/browsish_renderer_bridge.cc"
cp "$CAP_SRC"/browsish_browser_host.h "$SRC/headless/lib/browser/browsish_browser_host.h"
cp "$CAP_SRC"/browsish_browser_host.cc "$SRC/headless/lib/browser/browsish_browser_host.cc"
cp "$CAP_SRC"/browsish_main.cc "$SRC/headless/app/browsish_main.cc"

python3 - "$SRC" <<'PY'
import pathlib, sys

src = pathlib.Path(sys.argv[1])

# 1. Expose read-only browsish_display_list() accessor on cc::RasterSource
rs = src / "cc/raster/raster_source.h"
text = rs.read_text()
if "browsish_display_list()" not in text:
    needle = "  const std::string& debug_name() const { return debug_name_; }"
    assert needle in text, "needle not found in raster_source.h"
    text = text.replace(
        needle,
        needle + "\n  const DisplayItemList* browsish_display_list() const { return display_list_.get(); }",
        1,
    )
    rs.write_text(text)
    print("patched cc/raster/raster_source.h")

# 2. Add cc/browsish/* sources and libvpx/opus deps to //cc:cc in cc/BUILD.gn
gn = src / "cc/BUILD.gn"
text = gn.read_text()
gn_changed = False
if '"browsish/bvs_writer.cc"' not in text:
    needle = '    "trees/layer_tree_host_impl.cc",'
    assert needle in text, "needle not found in cc/BUILD.gn"
    addition = (
        needle + '\n'
        '    "browsish/bvs_sk_canvas.cc",\n'
        '    "browsish/bvs_sk_canvas.h",\n'
        '    "browsish/bvs_writer.cc",\n'
        '    "browsish/bvs_writer.h",\n'
        '    "browsish/scene_capturer.cc",\n'
        '    "browsish/scene_capturer.h",'
    )
    text = text.replace(needle, addition, 1)
    gn_changed = True
if '"//third_party/libvpx"' not in text:
    dep_needle = '    "//media",  # For VideoLayerImpl.'
    assert dep_needle in text, "media dep needle not found in cc/BUILD.gn"
    text = text.replace(
        dep_needle,
        dep_needle + '\n    "//third_party/libvpx",\n    "//third_party/opus",',
        1,
    )
    gn_changed = True
if gn_changed:
    gn.write_text(text)
    print("patched cc/BUILD.gn")

# 3. Call browsish::CaptureActiveTree(*active_tree_, id()) inside LayerTreeHostImpl::GenerateCompositorFrame
lthi = src / "cc/trees/layer_tree_host_impl.cc"
text = lthi.read_text()
if '#include "cc/browsish/scene_capturer.h"' not in text:
    inc_needle = '#include "cc/trees/layer_tree_host_impl.h"'
    assert inc_needle in text, "include needle not found in layer_tree_host_impl.cc"
    text = text.replace(
        inc_needle,
        inc_needle + '\n#include "cc/browsish/scene_capturer.h"',
        1,
    )
old_call = "  if (active_tree_) {\n    browsish::CaptureActiveTree(*active_tree_);\n  }"
new_call = "  if (active_tree_ && !settings_.is_layer_tree_for_ui) {\n    browsish::CaptureActiveTree(*active_tree_, id());\n  }"
if new_call not in text:
    if old_call in text:
        text = text.replace(old_call, new_call, 1)
    else:
        fn_needle = "viz::CompositorFrame LayerTreeHostImpl::GenerateCompositorFrame(\n    FrameData* frame) {\n  CHECK(frame);"
        assert fn_needle in text, "GenerateCompositorFrame needle not found"
        text = text.replace(fn_needle, fn_needle + "\n" + new_call, 1)
    lthi.write_text(text)
    print("patched cc/trees/layer_tree_host_impl.cc")

# 4. Skip software tile rasterization in RasterSource::PlaybackToCanvas when BROWSISH_SKIP_RASTER=1
rs_cc = src / "cc/raster/raster_source.cc"
text = rs_cc.read_text()
if '#include "cc/browsish/bvs_writer.h"' not in text:
    inc_needle = '#include "cc/raster/raster_source.h"'
    assert inc_needle in text, "include needle not found in raster_source.cc"
    text = text.replace(
        inc_needle,
        inc_needle + '\n#include "cc/browsish/bvs_writer.h"',
        1,
    )
if "browsish::ShouldSkipSoftwareRaster()" not in text:
    fn_needle = (
        "void RasterSource::PlaybackToCanvas(\n"
        "    SkCanvas* raster_canvas,\n"
        "    const gfx::Size& content_size,\n"
        "    const gfx::Rect& canvas_bitmap_rect,\n"
        "    const gfx::Rect& canvas_playback_rect,\n"
        "    const gfx::AxisTransform2d& raster_transform,\n"
        "    const PlaybackSettings& settings) const {"
    )
    assert fn_needle in text, "PlaybackToCanvas needle not found in raster_source.cc"
    text = text.replace(
        fn_needle,
        fn_needle + "\n  if (browsish::ShouldSkipSoftwareRaster()) {\n    return;\n  }",
        1,
    )
    rs_cc.write_text(text)
    print("patched cc/raster/raster_source.cc")

# 5. Skip CPU SoftwareImageDecodeCache tasks in TileManager::CreateRasterTask when BROWSISH_SKIP_RASTER=1
tm_cc = src / "cc/tiles/tile_manager.cc"
text = tm_cc.read_text()
if '#include "cc/browsish/bvs_writer.h"' not in text:
    inc_needle = '#include "cc/tiles/tile_manager.h"'
    assert inc_needle in text, "include needle not found in tile_manager.cc"
    text = text.replace(
        inc_needle,
        inc_needle + '\n#include "cc/browsish/bvs_writer.h"',
        1,
    )
if "browsish::ShouldSkipSoftwareRaster()" not in text:
    decode_block = (
        "  PartitionImagesForCheckering(\n"
        "      prioritized_tile, target_color_params, &sync_decoded_images,\n"
        "      &checkered_images, partial_tile_decode ? &invalidated_rect : nullptr,\n"
        "      image_id_to_current_frame_index);\n"
        "\n"
        "  // Get the tasks for the required images.\n"
        "  ImageDecodeCache::TracingInfo tracing_info(\n"
        "      prepare_tiles_count_, prioritized_tile.priority().priority_bin);\n"
        "  bool has_at_raster_images = false;\n"
        "  image_controller_.ConvertImagesToTasks(&sync_decoded_images, &decode_tasks,\n"
        "                                         &has_at_raster_images, tracing_info);\n"
        "  // Notify |decoded_image_tracker_| after |image_controller_| to ensure we've\n"
        "  // taken new refs on the images before releasing the predecode API refs.\n"
        "  decoded_image_tracker_.OnImagesUsedInDraw(sync_decoded_images);"
    )
    assert decode_block in text, "CreateRasterTask decode block not found in tile_manager.cc"
    guarded = (
        "  bool has_at_raster_images = false;\n"
        "  if (!browsish::ShouldSkipSoftwareRaster()) {\n"
        "    PartitionImagesForCheckering(\n"
        "        prioritized_tile, target_color_params, &sync_decoded_images,\n"
        "        &checkered_images, partial_tile_decode ? &invalidated_rect : nullptr,\n"
        "        image_id_to_current_frame_index);\n"
        "\n"
        "    ImageDecodeCache::TracingInfo tracing_info(\n"
        "        prepare_tiles_count_, prioritized_tile.priority().priority_bin);\n"
        "    image_controller_.ConvertImagesToTasks(&sync_decoded_images, &decode_tasks,\n"
        "                                           &has_at_raster_images, tracing_info);\n"
        "    decoded_image_tracker_.OnImagesUsedInDraw(sync_decoded_images);\n"
        "  }"
    )
    text = text.replace(decode_block, guarded, 1)
    tm_cc.write_text(text)
    print("patched cc/tiles/tile_manager.cc")

# 6. Capture decoded software VideoFrames in blink::VideoFrameSubmitter::SubmitFrame
vfs_cc = src / "third_party/blink/renderer/platform/graphics/video_frame_submitter.cc"
text = vfs_cc.read_text()
if '#include "cc/browsish/bvs_writer.h"' not in text:
    inc_needle = '#include "cc/metrics/video_playback_roughness_reporter.h"'
    assert inc_needle in text, "include needle not found in video_frame_submitter.cc"
    text = text.replace(
        inc_needle,
        inc_needle + '\n#include "cc/browsish/bvs_writer.h"',
        1,
    )
if "SendExternalVideoI420" not in text:
    sub_needle = "  auto compositor_frame = CreateCompositorFrame(\n      frame_token, begin_frame_ack, std::move(video_frame), transform);"
    assert sub_needle in text, "CreateCompositorFrame needle not found in video_frame_submitter.cc"
    video_hook = (
        "  if (browsish::BvsClient::Get().IsEnabled() && video_frame && video_frame->HasDirectCpuAccess() && frame_sink_id_.is_valid()) {\n"
        "    const uint64_t surf_id = 0xD000000000000000ULL | (static_cast<uint64_t>(frame_sink_id_.client_id()) << 24) | static_cast<uint64_t>(frame_sink_id_.sink_id());\n"
        "    const gfx::Rect vis = video_frame->visible_rect();\n"
        "    const uint64_t ts_us = static_cast<uint64_t>(std::max<int64_t>(0, video_frame->timestamp().InMicroseconds()));\n"
        "    if (video_frame->format() == media::PIXEL_FORMAT_I420 || video_frame->format() == media::PIXEL_FORMAT_I420A) {\n"
        "      browsish::BvsClient::Get().SendExternalVideoI420(\n"
        "          surf_id, static_cast<uint32_t>(vis.width()), static_cast<uint32_t>(vis.height()), ts_us,\n"
        "          video_frame->visible_data(media::VideoFrame::Plane::kY), video_frame->stride(media::VideoFrame::Plane::kY),\n"
        "          video_frame->visible_data(media::VideoFrame::Plane::kU), video_frame->stride(media::VideoFrame::Plane::kU),\n"
        "          video_frame->visible_data(media::VideoFrame::Plane::kV), video_frame->stride(media::VideoFrame::Plane::kV));\n"
        "    }\n"
        "  }\n"
    )
    text = text.replace(sub_needle, video_hook + sub_needle, 1)
    vfs_cc.write_text(text)
    print("patched third_party/blink/renderer/platform/graphics/video_frame_submitter.cc")

# 6b. Capture rendered renderer audio buffers in media::AudioOutputDeviceThreadCallback::Process
aodtc_h = src / "media/audio/audio_output_device_thread_callback.h"
text = aodtc_h.read_text()
if "SetBrowsishAudioCaptureCallback" not in text:
    needle = "}  // namespace media"
    assert needle in text, "namespace needle not found in audio_output_device_thread_callback.h"
    decl = (
        "using BrowsishAudioCaptureCallback = void (*)(uint32_t stream_id,\n"
        "                                              int sample_rate,\n"
        "                                              int channels,\n"
        "                                              int frames,\n"
        "                                              const float* const* channel_data,\n"
        "                                              uint64_t timestamp_us);\n"
        "MEDIA_EXPORT void SetBrowsishAudioCaptureCallback(\n"
        "    BrowsishAudioCaptureCallback cb);\n\n"
    )
    text = text.replace(needle, decl + needle, 1)
    aodtc_h.write_text(text)
    print("patched media/audio/audio_output_device_thread_callback.h")

aodtc_cc = src / "media/audio/audio_output_device_thread_callback.cc"
text = aodtc_cc.read_text()
if "SetBrowsishAudioCaptureCallback" not in text:
    inc_needle = "#include <atomic>"
    assert inc_needle in text, "atomic needle not found in audio_output_device_thread_callback.cc"
    text = text.replace(
        inc_needle,
        "#include <algorithm>\n#include <array>\n#include <atomic>\n#include <cmath>",
        1,
    )
    ns_needle = "namespace media {"
    assert ns_needle in text, "namespace needle not found in audio_output_device_thread_callback.cc"
    cb_def = (
        "namespace media {\n\n"
        "namespace {\n"
        "std::atomic<BrowsishAudioCaptureCallback> g_browsish_audio_cb{nullptr};\n"
        "}  // namespace\n\n"
        "void SetBrowsishAudioCaptureCallback(BrowsishAudioCaptureCallback cb) {\n"
        "  g_browsish_audio_cb.store(cb, std::memory_order_release);\n"
        "}"
    )
    text = text.replace(ns_needle, cb_def, 1)
    render_needle = (
        "  render_callback_->Render(delay, delay_timestamp, glitch_info,\n"
        "                           output_bus_.get());"
    )
    assert render_needle in text, "Render needle not found in audio_output_device_thread_callback.cc"
    audio_hook = (
        render_needle + "\n"
        "  if (auto cb = g_browsish_audio_cb.load(std::memory_order_acquire);\n"
        "      cb && output_bus_ && !audio_parameters_.IsBitstreamFormat()) {\n"
        "    const int ch = output_bus_->channels();\n"
        "    const int frames = output_bus_->frames();\n"
        "    if (ch > 0 && ch <= 8 && frames > 0) {\n"
        "      std::array<const float*, 8> ptrs{};\n"
        "      float peak = 0.0f;\n"
        "      for (int c = 0; c < ch; ++c) {\n"
        "        auto chan = output_bus_->channel(c);\n"
        "        ptrs[static_cast<size_t>(c)] = chan.data();\n"
        "        for (float s : chan) {\n"
        "          float a = std::fabs(s);\n"
        "          if (a > peak) peak = a;\n"
        "        }\n"
        "      }\n"
        "      if (peak >= 1e-5f) {\n"
        "        const uint32_t sid =\n"
        "            static_cast<uint32_t>((trace_flow_base_id_ ^\n"
        "                                   (trace_flow_base_id_ >> 32)) &\n"
        "                                  0x7FFFFFFFu) |\n"
        "            1u;\n"
        "        const uint64_t ts_us = static_cast<uint64_t>(\n"
        "            std::max<int64_t>(0, (base::TimeTicks::Now() - create_time_)\n"
        "                                     .InMicroseconds()));\n"
        "        cb(sid, audio_parameters_.sample_rate(), ch, frames, ptrs.data(),\n"
        "           ts_us);\n"
        "      }\n"
        "      output_bus_->Zero();\n"
        "    }\n"
        "  }"
    )
    text = text.replace(render_needle, audio_hook, 1)
    aodtc_cc.write_text(text)
    print("patched media/audio/audio_output_device_thread_callback.cc")

# 6c. Forward native Chromium Blink cursor updates from RenderWidgetHostImpl::SetCursor
#     Uses a dedicated header so only render_widget_host_impl.cc & browsish_browser_host.cc recompile.
cursor_hdr = src / "content/public/browser/browsish_cursor_hook.h"
cursor_hdr_content = (
    "#ifndef CONTENT_PUBLIC_BROWSER_BROWSISH_CURSOR_HOOK_H_\n"
    "#define CONTENT_PUBLIC_BROWSER_BROWSISH_CURSOR_HOOK_H_\n\n"
    '#include "content/common/content_export.h"\n\n'
    "namespace content {\n"
    "class WebContents;\n"
    "using BrowsishCursorCallback = void (*)(WebContents* web_contents,\n"
    "                                        int cursor_type);\n"
    "CONTENT_EXPORT void SetBrowsishCursorCallback(\n"
    "    BrowsishCursorCallback cb);\n"
    "}  // namespace content\n\n"
    "#endif  // CONTENT_PUBLIC_BROWSER_BROWSISH_CURSOR_HOOK_H_\n"
)
if not cursor_hdr.exists() or cursor_hdr.read_text() != cursor_hdr_content:
    cursor_hdr.write_text(cursor_hdr_content)
    print("wrote content/public/browser/browsish_cursor_hook.h")

rwh_cc = src / "content/browser/renderer_host/render_widget_host_impl.cc"
text = rwh_cc.read_text()
if "SetBrowsishCursorCallback" not in text:
    inc_needle = '#include "content/browser/renderer_host/render_widget_host_impl.h"'
    assert inc_needle in text, "include needle not found in render_widget_host_impl.cc"
    text = text.replace(
        inc_needle,
        inc_needle
        + '\n#include <atomic>'
        + '\n#include "content/browser/web_contents/web_contents_impl.h"'
        + '\n#include "content/public/browser/browsish_cursor_hook.h"',
        1,
    )
    fn_needle = "void RenderWidgetHostImpl::SetCursor(const ui::Cursor& cursor) {\n  if (view_) {\n    view_->UpdateCursor(cursor);\n  }\n}"
    assert fn_needle in text, "SetCursor needle not found in render_widget_host_impl.cc"
    replacement = (
        "namespace {\n"
        "std::atomic<BrowsishCursorCallback> g_browsish_cursor_cb{nullptr};\n"
        "}  // namespace\n\n"
        "void SetBrowsishCursorCallback(BrowsishCursorCallback cb) {\n"
        "  g_browsish_cursor_cb.store(cb, std::memory_order_release);\n"
        "}\n\n"
        "void RenderWidgetHostImpl::SetCursor(const ui::Cursor& cursor) {\n"
        "  if (auto cb = g_browsish_cursor_cb.load(std::memory_order_acquire)) {\n"
        "    if (WebContents* wc = WebContentsImpl::FromRenderWidgetHostImpl(this)) {\n"
        "      cb(wc, static_cast<int>(cursor.type()));\n"
        "    }\n"
        "  }\n"
        "  if (view_) {\n"
        "    view_->UpdateCursor(cursor);\n"
        "  }\n"
        "}"
    )
    text = text.replace(fn_needle, replacement, 1)
    rwh_cc.write_text(text)
    print("patched content/browser/renderer_host/render_widget_host_impl.cc")

# 7. Allow headless::BrowsishRendererBridge to read WebFrameWidget::LayerTreeHost()->GetId()
wfw = src / "third_party/blink/public/web/web_frame_widget.h"
text = wfw.read_text()
if "BrowsishRendererBridge" not in text:
    fwd_needle = "namespace viz {"
    assert fwd_needle in text, "fwd needle not found in web_frame_widget.h"
    text = text.replace(
        fwd_needle,
        "namespace headless {\nclass BrowsishRendererBridge;\n}  // namespace headless\n\n" + fwd_needle,
        1,
    )
    friend_needle = "  friend class GpuBenchmarkingContext;"
    assert friend_needle in text, "friend needle not found in web_frame_widget.h"
    text = text.replace(
        friend_needle,
        friend_needle + "\n  friend class ::headless::BrowsishRendererBridge;",
        1,
    )
    wfw.write_text(text)
    print("patched third_party/blink/public/web/web_frame_widget.h")

# 8. Hook HeadlessContentRendererClient::RenderFrameCreated -> BrowsishRendererBridge::AttachToFrame
hcrc = src / "headless/lib/renderer/headless_content_renderer_client.cc"
text = hcrc.read_text()
if "BrowsishRendererBridge::AttachToFrame" not in text:
    inc_needle = '#include "headless/lib/renderer/headless_content_renderer_client.h"'
    assert inc_needle in text, "include needle not found in headless_content_renderer_client.cc"
    text = text.replace(
        inc_needle,
        inc_needle + '\n#include "headless/lib/renderer/browsish_renderer_bridge.h"',
        1,
    )
    fn_needle = "void HeadlessContentRendererClient::RenderFrameCreated(\n    content::RenderFrame* render_frame) {"
    assert fn_needle in text, "RenderFrameCreated needle not found"
    text = text.replace(
        fn_needle,
        fn_needle + "\n  BrowsishRendererBridge::AttachToFrame(render_frame);",
        1,
    )
    hcrc.write_text(text)
    print("patched headless/lib/renderer/headless_content_renderer_client.cc")

# 9. Hook HeadlessContentBrowserClient:
#    - RegisterBrowserInterfaceBindersForFrame -> headless::mojom::BrowsishBvsSink
#    - AppendExtraCommandLineSwitches -> propagate --browsish-inproc to sandboxed renderers
hcbc = src / "headless/lib/browser/headless_content_browser_client.cc"
text = hcbc.read_text()
hcbc_changed = False
if '#include "headless/lib/browser/browsish_browser_host.h"' not in text:
    inc_needle = '#include "headless/lib/browser/headless_content_browser_client.h"'
    assert inc_needle in text, "include needle not found in headless_content_browser_client.cc"
    text = text.replace(
        inc_needle,
        inc_needle
        + '\n#include "headless/lib/browser/browsish_browser_host.h"'
        + '\n#include "headless/lib/common/browsish_bvs.mojom.h"',
        1,
    )
    hcbc_changed = True
if "mojom::BrowsishBvsSink" not in text:
    binder_needle = "  map->Add<blink::mojom::BadgeService>(base::BindRepeating(\n      &HeadlessContentBrowserClient::BindBadgeService, base::Unretained(this)));"
    assert binder_needle in text, "binder needle not found in headless_content_browser_client.cc"
    text = text.replace(
        binder_needle,
        binder_needle
        + "\n  map->Add<mojom::BrowsishBvsSink>(base::BindRepeating(\n"
        + "      [](content::RenderFrameHost* rfh,\n"
        + "         mojo::PendingReceiver<mojom::BrowsishBvsSink> receiver) {\n"
        + "        BrowsishBrowserHost::Get().BindBvsSink(rfh, std::move(receiver));\n"
        + "      }));",
        1,
    )
    hcbc_changed = True
if '"browsish-inproc"' not in text:
    sw_needle = "  if (process_type == ::switches::kRendererProcess) {"
    assert sw_needle in text, "renderer switch needle not found in headless_content_browser_client.cc"
    text = text.replace(
        sw_needle,
        sw_needle
        + '\n    if (old_command_line.HasSwitch("browsish-inproc")) {\n'
        + '      command_line->AppendSwitch("browsish-inproc");\n'
        + "    }",
        1,
    )
    hcbc_changed = True
if hcbc_changed:
    hcbc.write_text(text)
    print("patched headless/lib/browser/headless_content_browser_client.cc")

# 10. Declare browsish_server_obj GN arg in headless/headless.gni
hgni = src / "headless/headless.gni"
text = hgni.read_text()
if "browsish_server_obj" not in text:
    needle = "  headless_use_prefs = true"
    assert needle in text, "needle not found in headless/headless.gni"
    text = text.replace(
        needle,
        needle + '\n\n  # Optional localized browsish-server object file for single-binary `//headless:browsish`.\n  browsish_server_obj = ""',
        1,
    )
    hgni.write_text(text)
    print("patched headless/headless.gni")

# 11. Wire mojom("browsish_mojom"), renderer bridge, browser host, and executable("browsish") in headless/BUILD.gn
hgn = src / "headless/BUILD.gn"
text = hgn.read_text()
hgn_changed = False

if 'mojom("browsish_mojom")' not in text:
    needle = 'source_set("headless_renderer") {'
    assert needle in text, "headless_renderer needle not found in headless/BUILD.gn"
    mojom_block = '''mojom("browsish_mojom") {
  sources = [ "lib/common/browsish_bvs.mojom" ]
  public_deps = [ "//mojo/public/mojom/base" ]
}

'''
    text = text.replace(needle, mojom_block + needle, 1)
    hgn_changed = True

if '"lib/renderer/browsish_renderer_bridge.cc"' not in text:
    needle = '    "lib/renderer/headless_content_renderer_client.h",'
    assert needle in text, "renderer sources needle not found in headless/BUILD.gn"
    text = text.replace(
        needle,
        needle
        + '\n    "lib/renderer/browsish_renderer_bridge.cc",'
        + '\n    "lib/renderer/browsish_renderer_bridge.h",',
        1,
    )
    dep_needle = '    "//content/public/common",\n    "//gin",'
    assert dep_needle in text, "renderer deps needle not found in headless/BUILD.gn"
    text = text.replace(
        dep_needle,
        '    ":browsish_mojom",\n    "//cc",\n' + dep_needle,
        1,
    )
    hgn_changed = True

if '"lib/browser/browsish_browser_host.cc"' not in text:
    needle = '    "lib/browser/headless_content_browser_client.h",'
    assert needle in text, "browser sources needle not found in headless/BUILD.gn"
    text = text.replace(
        needle,
        needle
        + '\n    "lib/browser/browsish_browser_host.cc",'
        + '\n    "lib/browser/browsish_browser_host.h",'
        + '\n    "lib/common/browsish_ffi.h",',
        1,
    )
    bdep_needle = '    ":backend_cdp_bindings",\n    ":headless_common",'
    assert bdep_needle in text, "browser deps needle not found in headless/BUILD.gn"
    text = text.replace(
        bdep_needle,
        '    ":browsish_mojom",\n' + bdep_needle,
        1,
    )
    hgn_changed = True

if 'executable("browsish")' not in text:
    target_block = '''

if (browsish_server_obj != "") {
  executable("browsish") {
    configs -= [ "//build/config/compiler:thinlto_optimize_default" ]
    configs += [ "//build/config/compiler:thinlto_optimize_max" ]

    sources = [
      "app/browsish_main.cc",
      "app/headless_shell.cc",
      "public/headless_shell.h",
    ]
    defines = []

    deps = [
      ":headless_shell_lib",
      "//build:branding_buildflags",
      "//components/os_crypt/common:switches",
      "//components/version_info",
      "//content/public/app",
      "//content/public/common",
    ]

    if (proprietary_codecs) {
      deps += [ ":generate_headless_shell_license_file" ]
    }

    if (!headless_use_embedded_resources) {
      data = [
        "$root_out_dir/headless_lib_data.pak",
        "$root_out_dir/headless_lib_strings.pak",
      ]
    }

    if (is_win) {
      deps += [
        "//build/win:default_exe_manifest",
        "//components/crash/core/app:run_as_crashpad_handler",
        "//content:sandbox_helper_win",
        "//sandbox/win:common",
      ]
      configs += [ "//build/config/win:delayloads" ]
    }

    if (is_mac) {
      deps += [ "//sandbox/mac:seatbelt" ]
      frameworks = [
        "CoreFoundation.framework",
        "Security.framework",
      ]
    }

    if (is_linux) {
      libs = [
        "dl",
        "pthread",
        "m",
      ]
    }

    if (bundle_hyphen_data) {
      deps += [ "//third_party/hyphenation-patterns:bundle_hyphen_data" ]
    }

    if (headless_enable_commands) {
      deps += [
        "//components/headless/command_handler",
        "//components/headless/command_handler:switches",
      ]
    }

    if (!is_fuchsia) {
      deps += [ "//components/crash/core/app" ]
    }

    inputs = [ browsish_server_obj ]
    ldflags = [ rebase_path(browsish_server_obj, root_build_dir) ]

    configs += [ ":headless_defines_config" ]
  }
}
'''
    text = text + target_block
    hgn_changed = True

if hgn_changed:
    hgn.write_text(text)
    print("patched headless/BUILD.gn")
else:
    updated = False
    if '"Security.framework"' not in text:
        old_mac = '    if (is_mac) {\n      deps += [ "//sandbox/mac:seatbelt" ]\n    }'
        new_mac = (
            '    if (is_mac) {\n'
            '      deps += [ "//sandbox/mac:seatbelt" ]\n'
            '      frameworks = [\n'
            '        "CoreFoundation.framework",\n'
            '        "Security.framework",\n'
            '      ]\n'
            '    }'
        )
        if old_mac in text:
            text = text.replace(old_mac, new_mac, 1)
            updated = True
    if 'if (is_linux)' not in text and 'executable("browsish")' in text:
        anchor = '    configs += [ ":headless_defines_config" ]\n  }\n}'
        linux_block = (
            '    if (is_linux) {\n'
            '      libs = [\n'
            '        "dl",\n'
            '        "pthread",\n'
            '        "m",\n'
            '      ]\n'
            '    }\n\n'
            '    configs += [ ":headless_defines_config" ]\n  }\n}'
        )
        if anchor in text:
            text = text.replace(anchor, linux_block, 1)
            updated = True
    if updated:
        hgn.write_text(text)
        print("updated headless/BUILD.gn platform link flags")
PY

echo "==> browsish Chromium hook applied cleanly."
