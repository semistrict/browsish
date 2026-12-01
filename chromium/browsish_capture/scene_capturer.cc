#include "cc/browsish/scene_capturer.h"

#include <atomic>
#include <cstdint>
#include <vector>

#include "cc/browsish/bvs_sk_canvas.h"
#include "cc/browsish/bvs_writer.h"
#include "cc/layers/layer_impl.h"
#include "cc/layers/picture_layer_impl.h"
#include "cc/mojom/layer_type.mojom.h"
#include "cc/paint/display_item_list.h"
#include "cc/raster/raster_source.h"
#include "cc/trees/layer_tree_impl.h"
#include "cc/trees/property_tree.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/transform.h"

namespace browsish {

namespace {

std::atomic<uint64_t> g_frame_seq{0};

}  // namespace

void CaptureActiveTree(const cc::LayerTreeImpl& tree) {
  BvsClient& client = BvsClient::Get();
  if (!client.IsEnabled()) return;

  const gfx::Rect device_vp = tree.GetDeviceViewport();
  const float dpr =
      tree.device_scale_factor() > 0.0f ? tree.device_scale_factor() : 1.0f;
  const float inv_dpr = 1.0f / dpr;
  const float vp_w = static_cast<float>(device_vp.width()) * inv_dpr;
  const float vp_h = static_cast<float>(device_vp.height()) * inv_dpr;
  if (vp_w <= 0.0f || vp_h <= 0.0f) return;

  const uint32_t clear_color =
      static_cast<uint32_t>(tree.background_color().toSkColor());

  // Emit a root ScrollNode so wheel events on the client hit-test cleanly and
  // forward to Chromium CDP; layer transforms currently include scroll offset.
  std::vector<ScrollNodeData> scroll_nodes;
  {
    ScrollNodeData root;
    root.scroll_id = 1;
    root.parent_scroll_id = 0;
    root.viewport_rect = Rect{0.0f, 0.0f, vp_w, vp_h};
    root.content_w = vp_w;
    root.content_h = vp_h * 4.0f;
    root.scroll_x = 0.0f;
    root.scroll_y = 0.0f;
    scroll_nodes.push_back(root);
  }

  std::vector<LayerQuadData> quads;
  for (const cc::LayerImpl* layer : tree) {
    if (!layer || !layer->draws_content()) continue;
    const float opacity = layer->Opacity();
    if (opacity <= 0.0f) continue;

    const gfx::Size bounds = layer->bounds();
    if (bounds.IsEmpty()) continue;

    const gfx::Transform s_xform = layer->ScreenSpaceTransform();
    LayerQuadData q;
    q.layer_id = static_cast<uint32_t>(layer->id());
    q.scroll_id = 0;
    q.clip_scroll_id = 0;
    q.opacity = opacity;
    // ScreenSpaceTransform maps layer CSS pixels -> physical device pixels.
    // Multiply on the left by 1/dpr so output is in logical CSS pixels.
    q.transform[0] = static_cast<float>(s_xform.rc(0, 0)) * inv_dpr;
    q.transform[1] = static_cast<float>(s_xform.rc(0, 1)) * inv_dpr;
    q.transform[2] = static_cast<float>(s_xform.rc(0, 3)) * inv_dpr;
    q.transform[3] = static_cast<float>(s_xform.rc(1, 0)) * inv_dpr;
    q.transform[4] = static_cast<float>(s_xform.rc(1, 1)) * inv_dpr;
    q.transform[5] = static_cast<float>(s_xform.rc(1, 3)) * inv_dpr;

    if (layer->is_clipped()) {
      const gfx::Rect cr = layer->clip_rect();
      q.has_clip = true;
      q.clip_rect = Rect{
          static_cast<float>(cr.x()) * inv_dpr,
          static_cast<float>(cr.y()) * inv_dpr,
          static_cast<float>(cr.right()) * inv_dpr,
          static_cast<float>(cr.bottom()) * inv_dpr,
      };
    }

    const cc::mojom::LayerType type = layer->GetLayerType();
    if (type == cc::mojom::LayerType::kPicture) {
      const auto* pic_layer = static_cast<const cc::PictureLayerImpl*>(layer);
      const cc::RasterSource* raster_src = pic_layer->GetRasterSource();
      if (!raster_src || !raster_src->HasRecordings()) continue;

      if (raster_src->IsSolidColor()) {
        q.kind = 1;
        q.solid_rect = Rect{0.0f, 0.0f, static_cast<float>(bounds.width()),
                            static_cast<float>(bounds.height())};
        q.solid_color =
            static_cast<uint32_t>(raster_src->GetSolidColor().toSkColor());
        quads.push_back(q);
        continue;
      }

      const cc::DisplayItemList* dl = raster_src->browsish_display_list();
      if (!dl || dl->TotalOpCount() == 0) continue;

      const gfx::Rect rec_bounds = raster_src->recorded_bounds();
      const int cw = rec_bounds.width() > 0 ? rec_bounds.right() : bounds.width();
      const int ch = rec_bounds.height() > 0 ? rec_bounds.bottom() : bounds.height();
      BvsSkCanvas bvs_canvas(cw, ch);
      const auto riv = pic_layer->GetRasterInducingValues();
      dl->Raster(&bvs_canvas, nullptr, &riv);

      if (bvs_canvas.op_count() == 0) continue;

      const uint64_t dl_id =
          0x4000000000000000ULL | static_cast<uint64_t>(layer->id());
      const Rect dl_bounds{0.0f, 0.0f, static_cast<float>(cw),
                           static_cast<float>(ch)};
      client.SendDefineDisplayList(dl_id, dl_bounds, bvs_canvas.op_count(),
                                   bvs_canvas.ops_bytes());

      q.kind = 0;
      q.display_list_id = dl_id;
      quads.push_back(q);
    } else if (type == cc::mojom::LayerType::kSolidColor) {
      q.kind = 1;
      q.solid_rect = Rect{0.0f, 0.0f, static_cast<float>(bounds.width()),
                          static_cast<float>(bounds.height())};
      q.solid_color =
          static_cast<uint32_t>(layer->background_color().toSkColor());
      quads.push_back(q);
    }
  }

  if (quads.empty()) return;

  const uint64_t seq = g_frame_seq.fetch_add(1, std::memory_order_relaxed) + 1;
  client.SendSceneFrame(seq, 0, vp_w, vp_h, dpr, clear_color, scroll_nodes,
                        quads);
}

}  // namespace browsish
