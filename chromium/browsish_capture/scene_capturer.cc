#include "cc/browsish/scene_capturer.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <unordered_map>
#include <unordered_set>
#include <vector>

#include "base/unguessable_token.h"
#include "cc/browsish/bvs_sk_canvas.h"
#include "cc/browsish/bvs_writer.h"
#include "cc/layers/layer_impl.h"
#include "cc/layers/picture_layer_impl.h"
#include "cc/layers/surface_layer_impl.h"
#include "cc/layers/texture_layer_impl.h"
#include "cc/mojom/layer_type.mojom.h"
#include "cc/paint/display_item_list.h"
#include "cc/paint/filter_operation.h"
#include "cc/raster/raster_source.h"
#include "cc/trees/clip_node.h"
#include "cc/trees/effect_node.h"
#include "cc/trees/layer_tree_impl.h"
#include "cc/trees/property_tree.h"
#include "cc/trees/scroll_node.h"
#include "cc/trees/sticky_position_constraint.h"
#include "cc/trees/transform_node.h"
#include "gpu/command_buffer/client/client_shared_image.h"
#include "third_party/skia/include/core/SkImageInfo.h"
#include "third_party/skia/include/core/SkPixmap.h"
#include "ui/gfx/geometry/point_f.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/transform.h"

namespace browsish {

namespace {

std::atomic<uint64_t> g_frame_seq{0};

uint64_t EmbedTokenId(const base::UnguessableToken& token) {
  if (token.is_empty()) {
    return 0;
  }
  uint64_t h = token.GetHighForSerialization() ^
               (token.GetLowForSerialization() * 0x9E3779B97F4A7C15ULL);
  h ^= h >> 30;
  h *= 0xBF58476D1CE4E5B9ULL;
  h ^= h >> 27;
  h *= 0x94D049BB133111EBULL;
  h ^= h >> 31;
  return 0xC000000000000000ULL | (h & 0x0FFFFFFFFFFFFFFFULL);
}

}  // namespace

void CaptureActiveTree(const cc::LayerTreeImpl& tree, int layer_tree_id) {
  auto client_handle = BvsClient::ForTree(layer_tree_id);
  if (!client_handle || !client_handle->IsEnabled()) return;
  BvsClient& client = *client_handle;

  uint64_t self_token =
      EmbedTokenId(tree.local_surface_id_from_parent().embed_token());
  if (self_token == 0) {
    self_token = 0xC000000000000000ULL | ProcessNamespace28();
  }
  const uint64_t id_ns = (self_token & 0x0FFFFFFFULL) << 32;

  const gfx::Rect device_vp = tree.GetDeviceViewport();
  const float dpr =
      tree.device_scale_factor() > 0.0f ? tree.device_scale_factor() : 1.0f;
  const float inv_dpr = 1.0f / dpr;
  const float vp_w = static_cast<float>(device_vp.width()) * inv_dpr;
  const float vp_h = static_cast<float>(device_vp.height()) * inv_dpr;
  if (vp_w <= 0.0f || vp_h <= 0.0f) return;

  const uint32_t clear_color =
      static_cast<uint32_t>(tree.background_color().toSkColor());

  // Extract real scrollable nodes from cc::ScrollTree so the client can run
  // 120fps optimistic local scroll (APZ) on cached SkPicture layers.
  const cc::ScrollTree& scroll_tree = tree.property_trees()->scroll_tree();
  std::vector<ScrollNodeData> scroll_nodes;
  std::unordered_map<int, ScrollNodeData> scroll_by_id;

  for (const cc::ScrollNode& snode : scroll_tree.nodes()) {
    if (snode.id <= 0) continue;
    if (!snode.is_composited || snode.transform_id == cc::kInvalidPropertyNodeId) {
      continue;
    }
    if (!snode.user_scrollable_horizontal && !snode.user_scrollable_vertical) {
      continue;
    }
    const gfx::Size container = scroll_tree.container_bounds(snode.id);
    const gfx::Size content = snode.bounds;
    if (container.IsEmpty()) continue;
    if (content.width() <= container.width() &&
        content.height() <= container.height()) {
      continue;
    }

    const gfx::PointF offset =
        scroll_tree.current_scroll_offset(snode.element_id);
    gfx::RectF vp_rect;
    if (snode.scrolls_inner_viewport || snode.scrolls_outer_viewport) {
      vp_rect = gfx::RectF(0.0f, 0.0f, vp_w, vp_h);
    } else {
      const gfx::Transform s_xform = scroll_tree.ScreenSpaceTransform(snode.id);
      vp_rect = gfx::RectF(
          static_cast<float>(snode.container_origin.x()),
          static_cast<float>(snode.container_origin.y()),
          static_cast<float>(container.width()),
          static_cast<float>(container.height()));
      vp_rect = s_xform.MapRect(vp_rect);
      vp_rect.Scale(inv_dpr);
      vp_rect.Offset(offset.x(), offset.y());
    }

    ScrollNodeData data;
    data.scroll_id = static_cast<uint32_t>(snode.id);
    data.parent_scroll_id = 0;
    data.viewport_rect =
        Rect{vp_rect.x(), vp_rect.y(), vp_rect.right(), vp_rect.bottom()};
    data.content_w = static_cast<float>(content.width());
    data.content_h = static_cast<float>(content.height());
    data.scroll_x = offset.x();
    data.scroll_y = offset.y();
    scroll_nodes.push_back(data);
    scroll_by_id[snode.id] = data;
  }

  // Fallback root scroll node if page isn't scrollable yet so hit-tests stay valid.
  if (scroll_nodes.empty()) {
    ScrollNodeData root;
    root.scroll_id = 1;
    root.parent_scroll_id = 0;
    root.viewport_rect = Rect{0.0f, 0.0f, vp_w, vp_h};
    root.content_w = vp_w;
    root.content_h = vp_h;
    root.scroll_x = 0.0f;
    root.scroll_y = 0.0f;
    scroll_nodes.push_back(root);
  }

  auto find_scroll_ancestor = [&](int scroll_idx) -> const ScrollNodeData* {
    int cur = scroll_idx;
    while (cur > 0 && cur < static_cast<int>(scroll_tree.size())) {
      auto it = scroll_by_id.find(cur);
      if (it != scroll_by_id.end()) {
        return &it->second;
      }
      cur = scroll_tree.Node(cur).parent_id;
    }
    return nullptr;
  };

  const cc::ClipTree& clip_tree = tree.property_trees()->clip_tree();
  const cc::EffectTree& effect_tree = tree.property_trees()->effect_tree();
  const cc::TransformTree& transform_tree =
      tree.property_trees()->transform_tree();
  const gfx::RectF dl_prebuffer(-vp_w, -vp_h * 1.5f, vp_w * 3.0f, vp_h * 4.0f);

  auto apply_scroll_decomposition = [&](LayerQuadData& q, int layer_scroll_idx,
                                        int start_xform_id) {
    const ScrollNodeData* sdata = find_scroll_ancestor(layer_scroll_idx);
    if (!sdata) return;
    const int scroll_xform_id =
        scroll_tree.Node(static_cast<int>(sdata->scroll_id)).transform_id;
    bool scrolls_visually = false;
    bool sticky_pinned = false;
    int tid = start_xform_id;
    while (tid > 0 && tid < static_cast<int>(transform_tree.size())) {
      if (tid == scroll_xform_id) {
        scrolls_visually = true;
        break;
      }
      const cc::TransformNode& tnode = transform_tree.Node(tid);
      if (tnode.sticky_position_constraint_id != cc::kInvalidPropertyNodeId) {
        if (const cc::StickyPositionNodeData* sp =
                transform_tree.GetStickyPositionData(tid)) {
          const auto& c = sp->constraints;
          const bool has_room_below =
              c.scroll_container_relative_containing_block_rect.bottom() >
              sdata->scroll_y + c.top_offset +
                  c.scroll_container_relative_sticky_box_rect.height() + 1.0f;
          const bool top_stuck =
              c.is_anchored_top && has_room_below &&
              (std::abs(sp->total_sticky_box_sticky_offset.y()) > 0.5f ||
               c.scroll_container_relative_sticky_box_rect.y() <=
                   c.top_offset + 1.0f);
          const bool scrolls_y =
              sdata->content_h >
              (sdata->viewport_rect.bottom - sdata->viewport_rect.top) + 1.0f;
          const bool scrolls_x =
              sdata->content_w >
              (sdata->viewport_rect.right - sdata->viewport_rect.left) + 1.0f;
          const bool y_stuck =
              top_stuck ||
              (!c.is_anchored_top &&
               std::abs(sp->total_sticky_box_sticky_offset.y()) > 0.5f);
          const bool x_stuck =
              std::abs(sp->total_sticky_box_sticky_offset.x()) > 0.5f;
          if ((!scrolls_y || y_stuck) && (!scrolls_x || x_stuck) &&
              (y_stuck || x_stuck)) {
            sticky_pinned = true;
            break;
          }
        }
      }
      tid = tnode.parent_id;
    }
    if (scrolls_visually && !sticky_pinned) {
      q.scroll_id = sdata->scroll_id;
      q.clip_scroll_id = sdata->scroll_id;
      q.transform[2] += sdata->scroll_x;
      q.transform[5] += sdata->scroll_y;
    }
  };

  std::unordered_set<int> emitted_backdrop_effects;
  std::vector<LayerQuadData> quads;
  for (const cc::LayerImpl* layer : tree) {
    if (!layer || !layer->draws_content()) continue;

    float opacity = layer->Opacity();
    uint8_t blend_mode = 0;
    float filter_blur = 0.0f;

    const int eff_idx = layer->effect_tree_index();
    if (eff_idx >= 0 && eff_idx < static_cast<int>(effect_tree.size())) {
      const cc::EffectNode& eff = effect_tree.Node(eff_idx);
      if (!eff.is_drawn || eff.screen_space_opacity <= 0.0f) {
        continue;
      }
      // Skip Chromium's internal RenderPass mask layers (e.g. rounded-corner
      // overflow:hidden dropdown masks with SkBlendMode::kDstIn). Drawing a
      // kDstIn mask onto the flattened root canvas multiplies everything
      // outside the mask rect by alpha=0 (wiping the page black/transparent).
      if (eff.blend_mode == SkBlendMode::kDstIn ||
          eff.blend_mode == SkBlendMode::kDstOut ||
          eff.blend_mode == SkBlendMode::kClear) {
        continue;
      }
      opacity = eff.screen_space_opacity;
      blend_mode = BvsSkCanvas::MapBlendMode(eff.blend_mode);
      for (const cc::FilterOperation& fop : eff.filters.operations()) {
        if (fop.type() == cc::FilterOperation::BLUR && fop.amount() > 0.0f) {
          filter_blur = std::max(filter_blur, fop.amount());
        }
      }
    }
    if (opacity <= 0.0f) continue;

    const gfx::Size bounds = layer->bounds();
    if (bounds.IsEmpty()) continue;

    const gfx::Transform s_xform = layer->ScreenSpaceTransform();

    // Backdrop filters belong to the EffectNode's RenderSurface, not to each
    // individual PictureLayerImpl inside it. When an animated descendant splits
    // a backdrop-filter container (e.g. a sticky header with an animated SVG
    // logo) into multiple layers sharing the same EffectNode, emit a single
    // transparent backdrop-blur quad in the EffectNode's own transform space
    // right before the first layer of that effect subtree.
    if (eff_idx > 0 && eff_idx < static_cast<int>(effect_tree.size())) {
      std::vector<int> pending_bd_effects;
      int cur = eff_idx;
      while (cur > 0 && cur < static_cast<int>(effect_tree.size())) {
        if (emitted_backdrop_effects.count(cur)) break;
        const cc::EffectNode& cur_eff = effect_tree.Node(cur);
        float bd_blur = 0.0f;
        for (const cc::FilterOperation& fop :
             cur_eff.backdrop_filters.operations()) {
          if (fop.type() == cc::FilterOperation::BLUR && fop.amount() > 0.0f) {
            bd_blur = std::max(bd_blur, fop.amount());
          }
        }
        if (bd_blur > 0.0f && cur_eff.is_drawn &&
            cur_eff.screen_space_opacity > 0.0f) {
          pending_bd_effects.push_back(cur);
        }
        cur = cur_eff.parent_id;
      }
      // Emit outermost-to-innermost so nested backdrop filters stack properly.
      for (auto it = pending_bd_effects.rbegin();
           it != pending_bd_effects.rend(); ++it) {
        const int bd_id = *it;
        emitted_backdrop_effects.insert(bd_id);
        const cc::EffectNode& bd_eff = effect_tree.Node(bd_id);
        float bd_blur = 0.0f;
        for (const cc::FilterOperation& fop :
             bd_eff.backdrop_filters.operations()) {
          if (fop.type() == cc::FilterOperation::BLUR && fop.amount() > 0.0f) {
            bd_blur = std::max(bd_blur, fop.amount());
          }
        }
        if (bd_blur <= 0.0f) continue;

        bool has_eff_bounds = false;
        Rect bf_local{0.0f, 0.0f, static_cast<float>(bounds.width()),
                      static_cast<float>(bounds.height())};
        if (bd_eff.backdrop_filter_bounds.has_value()) {
          const SkRect b = bd_eff.backdrop_filter_bounds->getBounds();
          if (!b.isEmpty()) {
            bf_local = Rect{b.left(), b.top(), b.right(), b.bottom()};
            has_eff_bounds = true;
          }
        }

        const bool use_eff_xform =
            has_eff_bounds && bd_eff.transform_id > 0 &&
            bd_eff.transform_id < static_cast<int>(transform_tree.size());
        const gfx::Transform bd_xform =
            use_eff_xform ? transform_tree.ToScreen(bd_eff.transform_id)
                          : s_xform;
        const int bd_xform_id =
            use_eff_xform ? bd_eff.transform_id : layer->transform_tree_index();

        LayerQuadData bq;
        bq.layer_id = 0x80000000u | static_cast<uint32_t>(bd_id);
        bq.scroll_id = 0;
        bq.clip_scroll_id = 0;
        bq.opacity = bd_eff.screen_space_opacity;
        bq.blend_mode = 0;
        bq.filter_blur_sigma = 0.0f;
        bq.backdrop_blur_sigma = bd_blur;
        bq.transform[0] = static_cast<float>(bd_xform.rc(0, 0)) * inv_dpr;
        bq.transform[1] = static_cast<float>(bd_xform.rc(0, 1)) * inv_dpr;
        bq.transform[2] = static_cast<float>(bd_xform.rc(0, 3)) * inv_dpr;
        bq.transform[3] = static_cast<float>(bd_xform.rc(1, 0)) * inv_dpr;
        bq.transform[4] = static_cast<float>(bd_xform.rc(1, 1)) * inv_dpr;
        bq.transform[5] = static_cast<float>(bd_xform.rc(1, 3)) * inv_dpr;
        apply_scroll_decomposition(bq, layer->scroll_tree_index(), bd_xform_id);

        if (bd_eff.clip_id > 1 &&
            bd_eff.clip_id < static_cast<int>(clip_tree.size())) {
          const gfx::RectF& cr =
              clip_tree.Node(bd_eff.clip_id)
                  .cached_accumulated_rect_in_screen_space;
          if (!cr.IsEmpty() && cr.width() < 1e6f && cr.height() < 1e6f) {
            bq.has_clip = true;
            bq.clip_rect = Rect{
                cr.x() * inv_dpr,
                cr.y() * inv_dpr,
                cr.right() * inv_dpr,
                cr.bottom() * inv_dpr,
            };
          }
        }
        bq.kind = 1;
        bq.solid_rect = bf_local;
        bq.solid_color = 0x00000000u;
        quads.push_back(bq);
      }
    }

    LayerQuadData q;
    q.layer_id = static_cast<uint32_t>(layer->id());
    q.scroll_id = 0;
    q.clip_scroll_id = 0;
    q.opacity = opacity;
    q.blend_mode = blend_mode;
    q.filter_blur_sigma = filter_blur;
    q.backdrop_blur_sigma = 0.0f;
    q.transform[0] = static_cast<float>(s_xform.rc(0, 0)) * inv_dpr;
    q.transform[1] = static_cast<float>(s_xform.rc(0, 1)) * inv_dpr;
    q.transform[2] = static_cast<float>(s_xform.rc(0, 3)) * inv_dpr;
    q.transform[3] = static_cast<float>(s_xform.rc(1, 0)) * inv_dpr;
    q.transform[4] = static_cast<float>(s_xform.rc(1, 1)) * inv_dpr;
    q.transform[5] = static_cast<float>(s_xform.rc(1, 3)) * inv_dpr;

    // Decompose the scroll offset out of ScreenSpaceTransform so the client can
    // translate this cached SkPicture locally at 120fps on wheel/touch input.
    apply_scroll_decomposition(q, layer->scroll_tree_index(),
                               layer->transform_tree_index());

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

      const uint64_t dl_id = 0x4000000000000000ULL | id_ns |
                             static_cast<uint64_t>(layer->id());

      // Avoid 60Hz re-rasterization and wire churn for animated layers (e.g.
      // off-screen loading spinners) that lie more than 1.5 viewports away from
      // the visible viewport. Layers are still captured well before entering view.
      gfx::RectF screen_bounds = s_xform.MapRect(gfx::RectF(
          0.0f, 0.0f, static_cast<float>(bounds.width()),
          static_cast<float>(bounds.height())));
      screen_bounds.Scale(inv_dpr);
      if (!screen_bounds.Intersects(dl_prebuffer)) {
        if (client.HasDisplayList(dl_id)) {
          q.kind = 0;
          q.display_list_id = dl_id;
          quads.push_back(q);
        }
        continue;
      }

      const gfx::Rect rec_bounds = raster_src->recorded_bounds();
      const int cw =
          rec_bounds.width() > 0 ? rec_bounds.right() : bounds.width();
      const int ch =
          rec_bounds.height() > 0 ? rec_bounds.bottom() : bounds.height();
      BvsSkCanvas bvs_canvas(cw, ch, client);
      const auto riv = pic_layer->GetRasterInducingValues();
      dl->Raster(&bvs_canvas, nullptr, &riv);

      if (bvs_canvas.op_count() == 0) continue;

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
    } else if (type == cc::mojom::LayerType::kTexture) {
      const auto* tex_layer = static_cast<const cc::TextureLayerImpl*>(layer);
      const auto& tr = tex_layer->transferable_resource();
      auto si = tr.shared_image();
      if (!si || !si->is_software()) continue;

      auto mapping = si->Map();
      if (!mapping) continue;

      SkPixmap src_pm = mapping->GetSkPixmapForPlane(0);
      const int w = src_pm.width();
      const int h = src_pm.height();
      if (w <= 0 || h <= 0 || !src_pm.addr()) continue;

      const size_t row_bytes = static_cast<size_t>(w) * 4;
      std::vector<uint8_t> rgba(row_bytes * static_cast<size_t>(h));
      SkImageInfo dst_info = SkImageInfo::Make(w, h, kRGBA_8888_SkColorType,
                                               kUnpremul_SkAlphaType);
      if (!src_pm.readPixels(dst_info, rgba.data(), row_bytes, 0, 0)) {
        continue;
      }

      const bool flip_y =
          (si->surface_origin() == kBottomLeft_GrSurfaceOrigin) ||
          (tex_layer->uv_top_left().y() > tex_layer->uv_bottom_right().y());
      if (flip_y && h > 1) {
        for (int y = 0; y < h / 2; ++y) {
          auto top_it = rgba.begin() + static_cast<std::ptrdiff_t>(y) *
                                           static_cast<std::ptrdiff_t>(row_bytes);
          auto bot_it = rgba.begin() + static_cast<std::ptrdiff_t>(h - 1 - y) *
                                           static_cast<std::ptrdiff_t>(row_bytes);
          std::swap_ranges(top_it, top_it + static_cast<std::ptrdiff_t>(row_bytes),
                           bot_it);
        }
      }

      const uint64_t surface_id = 0xE000000000000000ULL | id_ns |
                                  static_cast<uint64_t>(layer->id());
      client.SendUpdateExternalTexture(
          surface_id, kTexRgba8888, static_cast<uint32_t>(w),
          static_cast<uint32_t>(h), 0, true, rgba.data(), rgba.size());

      q.kind = 2;
      q.surface_id = surface_id;
      q.dst_rect = Rect{0.0f, 0.0f, static_cast<float>(bounds.width()),
                        static_cast<float>(bounds.height())};
      quads.push_back(q);
    } else if (type == cc::mojom::LayerType::kSurface) {
      const auto* surf_layer = static_cast<const cc::SurfaceLayerImpl*>(layer);
      const viz::SurfaceId& sid = surf_layer->range().end();
      uint64_t surface_id = 0;
      if (surf_layer->surface_hit_testable()) {
        // OOPIF child frame surface keyed by shared UnguessableToken embed_token.
        surface_id = EmbedTokenId(sid.local_surface_id().embed_token());
      }
      if (surface_id == 0 && sid.frame_sink_id().is_valid()) {
        // Video or non-OOPIF embedded surface keyed by FrameSinkId.
        const auto& fsid = sid.frame_sink_id();
        surface_id = ExternalSurfaceId(fsid.client_id(), fsid.sink_id());
      }
      if (surface_id != 0) {
        RegisterSurfaceOwner(surface_id, layer_tree_id);
        q.kind = 2;
        q.surface_id = surface_id;
        q.dst_rect = Rect{0.0f, 0.0f, static_cast<float>(bounds.width()),
                          static_cast<float>(bounds.height())};
        quads.push_back(q);
      }
    }
  }

  if (quads.empty()) return;

  const uint64_t seq = g_frame_seq.fetch_add(1, std::memory_order_relaxed) + 1;
  client.SendRendererScene(self_token, seq, 0, vp_w, vp_h, dpr, clear_color,
                           scroll_nodes, quads);
}

}  // namespace browsish
