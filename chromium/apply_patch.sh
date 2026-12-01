#!/usr/bin/env bash
set -euo pipefail

# Applies the minimal surgical browsish capture hook into vendor/chromium/src/cc.
# Idempotent: safe to re-run whenever chromium/browsish_capture/* changes.

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/vendor/chromium/src"
CAP_SRC="$ROOT/chromium/browsish_capture"
CAP_DST="$SRC/cc/browsish"

mkdir -p "$CAP_DST"
cp "$CAP_SRC"/bvs_writer.h "$CAP_SRC"/bvs_writer.cc \
   "$CAP_SRC"/bvs_sk_canvas.h "$CAP_SRC"/bvs_sk_canvas.cc \
   "$CAP_SRC"/scene_capturer.h "$CAP_SRC"/scene_capturer.cc \
   "$CAP_DST/"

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

# 2. Add cc/browsish/* sources to //cc:cc in cc/BUILD.gn
gn = src / "cc/BUILD.gn"
text = gn.read_text()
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
    gn.write_text(text)
    print("patched cc/BUILD.gn")

# 3. Call browsish::CaptureActiveTree(*active_tree_) inside LayerTreeHostImpl::GenerateCompositorFrame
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
if "browsish::CaptureActiveTree(*active_tree_);" not in text:
    fn_needle = "viz::CompositorFrame LayerTreeHostImpl::GenerateCompositorFrame(\n    FrameData* frame) {\n  CHECK(frame);"
    assert fn_needle in text, "GenerateCompositorFrame needle not found"
    text = text.replace(
        fn_needle,
        fn_needle + "\n  if (active_tree_) {\n    browsish::CaptureActiveTree(*active_tree_);\n  }",
        1,
    )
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
PY

echo "==> browsish Chromium hook applied cleanly."
