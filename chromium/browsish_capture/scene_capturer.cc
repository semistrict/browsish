#include "cc/browsish/scene_capturer.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

#include "base/memory/raw_ref.h"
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
#include "cc/paint/image_provider.h"
#include "cc/paint/paint_image.h"
#include "cc/paint/paint_record.h"
#include "cc/paint/paint_worklet_input.h"
#include "cc/raster/raster_source.h"
#include "cc/trees/clip_node.h"
#include "cc/trees/effect_node.h"
#include "cc/trees/layer_tree_impl.h"
#include "cc/trees/property_tree.h"
#include "cc/trees/scroll_node.h"
#include "cc/trees/sticky_position_constraint.h"
#include "cc/trees/transform_node.h"
#include "gpu/command_buffer/client/client_shared_image.h"
#include "third_party/skia/include/core/SkImage.h"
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

// overscroll-behavior on one axis as bvs_proto::OverscrollBehavior: 0 auto (or chain, which
// passes scrolls on as auto does), 1 contain, 2 none.
uint8_t OverscrollBits(cc::OverscrollBehavior::Type type) {
  switch (type) {
    case cc::OverscrollBehavior::Type::kContain:
      return 1;
    case cc::OverscrollBehavior::Type::kNone:
      return 2;
    default:
      return 0;
  }
}

// How a scroller takes wheel input (bvs_proto::ScrollInput), so viewers move the scroller
// cc's InputHandler::FindNodeToLatch will move with each wheel event.
uint8_t ScrollInputBits(const cc::ScrollNode& node) {
  return static_cast<uint8_t>(
      (node.user_scrollable_horizontal ? 1 : 0) |
      (node.user_scrollable_vertical ? 2 : 0) |
      (node.scrolls_inner_viewport ? 4 : 0) |
      (node.scrolls_outer_viewport ? 8 : 0) |
      (OverscrollBits(node.overscroll_behavior.x) << 4) |
      (OverscrollBits(node.overscroll_behavior.y) << 6));
}

// Fills in what a layer's display list leaves to the compositor: CSS paint() images, and the
// background-color and clip-path animations Blink runs as native paint worklets. The list only
// names their inputs; the compositor paints a record for each, again on every animation frame.
// Without a provider their boxes are not drawn at all until the animation ends.
class PaintWorkletRecords final : public cc::ImageProvider {
 public:
  explicit PaintWorkletRecords(const cc::PaintWorkletRecordMap& records)
      : records_(records) {}

  // Ordinary images draw as they do without a provider, undecoded: BvsSkCanvas sends the
  // encoded original.
  ScopedResult GetRasterContent(const cc::DrawImage& draw_image) override {
    sk_sp<SkImage> image = draw_image.paint_image().GetSwSkImage();
    if (!image) return ScopedResult();
    return ScopedResult(cc::DecodedDrawImage(
        std::move(image), /*dark_mode_color_filter=*/nullptr,
        /*src_rect_offset=*/SkSize::Make(0.0f, 0.0f),
        /*scale_adjustment=*/SkSize::Make(1.0f, 1.0f),
        draw_image.filter_quality(), /*is_budgeted=*/true));
  }

  std::optional<cc::PaintRecord> GetPaintRecord(
      const cc::PaintImage& paint_image) override {
    if (!paint_image.IsPaintWorklet()) return std::nullopt;
    const auto it = records_->find(paint_image.GetPaintWorkletInput());
    return it == records_->end() ? std::nullopt : it->second.second;
  }

 private:
  const raw_ref<const cc::PaintWorkletRecordMap> records_;
};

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
  // 120fps optimistic local scroll (APZ) on cached SkPicture layers, preserving
  // the full nested scroll hierarchy (`parent_scroll_id`) so overflow-auto
  // tables, code blocks, and carousels scroll in 1:1 lockstep with the page.
  const cc::ScrollTree& scroll_tree = tree.property_trees()->scroll_tree();
  const cc::ClipTree& clip_tree = tree.property_trees()->clip_tree();
  const cc::EffectTree& effect_tree = tree.property_trees()->effect_tree();
  const cc::TransformTree& transform_tree =
      tree.property_trees()->transform_tree();

  std::vector<ScrollNodeData> scroll_nodes;
  std::unordered_map<int, ScrollNodeData> scroll_by_id;
  std::unordered_map<int, uint32_t> xform_to_scroll_id;

  auto cum_srv_offset = [&](uint32_t sid) -> std::pair<float, float> {
    float sx = 0.0f;
    float sy = 0.0f;
    uint32_t cur = sid;
    for (int depth = 0; cur != 0 && depth < 16; ++depth) {
      auto it = scroll_by_id.find(static_cast<int>(cur));
      if (it == scroll_by_id.end()) break;
      sx += it->second.scroll_x;
      sy += it->second.scroll_y;
      uint32_t parent = it->second.parent_scroll_id;
      if (parent == cur) break;
      cur = parent;
    }
    return {sx, sy};
  };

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

    // Find the nearest emitted ancestor ScrollNode that this container actually
    // scrolls with in TransformTree (not separated by position:fixed / sticky).
    uint32_t parent_sid = 0;
    if (!snode.scrolls_inner_viewport && !snode.scrolls_outer_viewport) {
      int tid = transform_tree.Node(snode.transform_id).parent_id;
      while (tid > 0 && tid < static_cast<int>(transform_tree.size())) {
        const cc::TransformNode& tn = transform_tree.Node(tid);
        if (tn.sticky_position_constraint_id != cc::kInvalidPropertyNodeId) {
          break;
        }
        auto xit = xform_to_scroll_id.find(tid);
        if (xit != xform_to_scroll_id.end()) {
          parent_sid = xit->second;
          break;
        }
        tid = tn.parent_id;
      }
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
      // Express nested container's viewport_rect in parent-unscrolled space so
      // clients subtract cum_pred(parent_scroll_id) to track it at 120fps.
      if (parent_sid != 0) {
        auto [psx, psy] = cum_srv_offset(parent_sid);
        vp_rect.Offset(psx, psy);
      }
    }

    ScrollNodeData data;
    data.scroll_id = static_cast<uint32_t>(snode.id);
    data.parent_scroll_id = parent_sid;
    data.viewport_rect =
        Rect{vp_rect.x(), vp_rect.y(), vp_rect.right(), vp_rect.bottom()};
    data.content_w = static_cast<float>(content.width());
    data.content_h = static_cast<float>(content.height());
    data.scroll_x = offset.x();
    data.scroll_y = offset.y();
    data.input_bits = ScrollInputBits(snode);
    scroll_nodes.push_back(data);
    scroll_by_id[snode.id] = data;
    xform_to_scroll_id[snode.transform_id] = data.scroll_id;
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
    // The viewport, scrollable on neither axis.
    root.input_bits = 8;
    scroll_nodes.push_back(root);
  }

  const gfx::RectF dl_prebuffer(-vp_w, -vp_h * 1.5f, vp_w * 3.0f, vp_h * 4.0f);

  auto sticky_fn = [](float p, float a, float b) -> float {
    return (b > a) ? std::clamp(p - a, 0.0f, b - a) : 0.0f;
  };

  auto chain_matches_traversed = [&](uint32_t sid,
                                     const std::unordered_set<uint32_t>& seen) {
    uint32_t cur = sid;
    for (int depth = 0; cur != 0 && depth < 16; ++depth) {
      if (!seen.count(cur)) return false;
      auto it = scroll_by_id.find(static_cast<int>(cur));
      if (it == scroll_by_id.end()) return false;
      uint32_t parent = it->second.parent_scroll_id;
      if (parent == cur) break;
      cur = parent;
    }
    return true;
  };

  auto apply_scroll_decomposition = [&](LayerQuadData& q, int start_xform_id) {
    std::vector<uint32_t> traversed_scrolls;
    std::unordered_set<uint32_t> traversed_set;
    std::vector<int> sticky_tids;
    std::vector<uint32_t> sticky_scroll_above;

    int tid = start_xform_id;
    while (tid > 0 && tid < static_cast<int>(transform_tree.size())) {
      auto xit = xform_to_scroll_id.find(tid);
      if (xit != xform_to_scroll_id.end()) {
        traversed_scrolls.push_back(xit->second);
        traversed_set.insert(xit->second);
        for (size_t i = 0; i < sticky_scroll_above.size(); ++i) {
          if (sticky_scroll_above[i] == 0) {
            sticky_scroll_above[i] = xit->second;
          }
        }
      }
      const cc::TransformNode& tnode = transform_tree.Node(tid);
      if (tnode.sticky_position_constraint_id != cc::kInvalidPropertyNodeId &&
          transform_tree.GetStickyPositionData(tid) != nullptr) {
        sticky_tids.push_back(tid);
        sticky_scroll_above.push_back(0);
      }
      tid = tnode.parent_id;
    }

    if (traversed_scrolls.empty()) return;

    // Pick the innermost traversed scroll node whose parent_scroll_id chain
    // lies wholly within `traversed_set`.
    uint32_t chosen_sid = 0;
    for (uint32_t sid : traversed_scrolls) {
      if (chain_matches_traversed(sid, traversed_set)) {
        chosen_sid = sid;
        break;
      }
    }
    if (chosen_sid == 0) return;

    if (sticky_tids.empty()) {
      auto [csx, csy] = cum_srv_offset(chosen_sid);
      q.scroll_id = chosen_sid;
      q.transform[2] += csx;
      q.transform[5] += csy;
      return;
    }

    // Single sticky constraint: emit exact piecewise-linear transition range
    // [start, end] so the client evaluates sticky clamping locally at 120fps
    // across engage and disengage thresholds without detaching or snapping.
    if (sticky_tids.size() == 1) {
      const cc::StickyPositionNodeData* sp =
          transform_tree.GetStickyPositionData(sticky_tids[0]);
      if (sp) {
        const auto& c = sp->constraints;
        const uint32_t x_anc =
            (sp->x_scroll_ancestor > 0 &&
             scroll_by_id.count(sp->x_scroll_ancestor))
                ? static_cast<uint32_t>(sp->x_scroll_ancestor)
                : 0;
        const uint32_t y_anc =
            (sp->y_scroll_ancestor > 0 &&
             scroll_by_id.count(sp->y_scroll_ancestor))
                ? static_cast<uint32_t>(sp->y_scroll_ancestor)
                : 0;
        const bool want_x = c.is_anchored_left || c.is_anchored_right;
        const bool want_y = c.is_anchored_top || c.is_anchored_bottom;
        uint32_t st_sid = 0;
        if (want_y && y_anc != 0) {
          st_sid = y_anc;
        } else if (want_x && x_anc != 0) {
          st_sid = x_anc;
        } else {
          st_sid = sticky_scroll_above[0];
        }
        const bool same_axis_ancestors =
            !(want_x && want_y && x_anc != 0 && y_anc != 0 && x_anc != y_anc);
        auto sit = scroll_by_id.find(static_cast<int>(st_sid));
        if (st_sid != 0 && same_axis_ancestors && sit != scroll_by_id.end() &&
            chain_matches_traversed(st_sid, traversed_set)) {
          const ScrollNodeData& sdata = sit->second;
          const auto& sbox = c.scroll_container_relative_sticky_box_rect;
          const auto& cbox = c.scroll_container_relative_containing_block_rect;

          auto pick_axis_range = [](float cur_scroll, float cur_offset,
                                    bool has_start_edge, float start_a,
                                    float start_b, bool has_end_edge,
                                    float end_a, float end_b, float& out_a,
                                    float& out_b) {
            const bool valid_start = has_start_edge && start_b > start_a + 0.5f;
            const bool valid_end = has_end_edge && end_b > end_a + 0.5f;
            if (valid_start && valid_end) {
              if (end_b >= start_a - 0.5f) {
                out_a = std::min(end_a, start_a);
                out_b = std::max(end_b, start_b);
              } else if (cur_offset < -0.5f || cur_scroll <= end_b + 0.5f) {
                out_a = end_a;
                out_b = end_b;
              } else {
                out_a = start_a;
                out_b = start_b;
              }
            } else if (valid_start) {
              out_a = start_a;
              out_b = start_b;
            } else if (valid_end) {
              out_a = end_a;
              out_b = end_b;
            }
          };

          float ax = 0.0f, bx = 0.0f;
          float ay = 0.0f, by = 0.0f;
          if (want_x && (x_anc == 0 || x_anc == st_sid)) {
            float la = 0.0f, lb = 0.0f, ra = 0.0f, rb = 0.0f;
            if (c.is_anchored_left) {
              float avail = cbox.right() - sbox.right();
              if (avail > 0.5f) {
                la = sbox.x() - c.constraint_box_rect.x() - c.left_offset;
                lb = la + avail;
              }
            }
            if (c.is_anchored_right) {
              float avail = cbox.x() - sbox.x();
              if (avail < -0.5f) {
                rb = sbox.right() + c.right_offset - c.constraint_box_rect.right();
                ra = rb + avail;
              }
            }
            pick_axis_range(sdata.scroll_x, sp->total_sticky_box_sticky_offset.x(),
                            c.is_anchored_left, la, lb, c.is_anchored_right, ra,
                            rb, ax, bx);
          }
          if (want_y && (y_anc == 0 || y_anc == st_sid)) {
            float ta = 0.0f, tb = 0.0f, ba = 0.0f, bb = 0.0f;
            if (c.is_anchored_top) {
              float avail = cbox.bottom() - sbox.bottom();
              if (avail > 0.5f) {
                ta = sbox.y() - c.constraint_box_rect.y() - c.top_offset;
                tb = ta + avail;
              }
            }
            if (c.is_anchored_bottom) {
              float avail = cbox.y() - sbox.y();
              if (avail < -0.5f) {
                bb = sbox.bottom() + c.bottom_offset - c.constraint_box_rect.bottom();
                ba = bb + avail;
              }
            }
            pick_axis_range(sdata.scroll_y, sp->total_sticky_box_sticky_offset.y(),
                            c.is_anchored_top, ta, tb, c.is_anchored_bottom, ba,
                            bb, ay, by);
          }

          const float max_x = std::max(
              0.0f, sdata.content_w - (sdata.viewport_rect.right - sdata.viewport_rect.left));
          const float max_y = std::max(
              0.0f, sdata.content_h - (sdata.viewport_rect.bottom - sdata.viewport_rect.top));
          const bool always_pinned_x =
              max_x <= 1.0f || (bx > ax && ax <= 0.5f && bx >= max_x - 0.5f);
          const bool always_pinned_y =
              max_y <= 1.0f || (by > ay && ay <= 0.5f && by >= max_y - 0.5f);

          // If sticky spans the entire scroll range on every scrollable axis and
          // has no parent scroll above st_sid, it is permanently viewport-pinned.
          if (chosen_sid == st_sid && sdata.parent_scroll_id == 0 &&
              always_pinned_x && always_pinned_y && (bx > ax || by > ay)) {
            return;
          }

          if (bx > ax || by > ay) {
            auto [csx, csy] = cum_srv_offset(chosen_sid);
            const float cur_st_x = sticky_fn(sdata.scroll_x, ax, bx);
            const float cur_st_y = sticky_fn(sdata.scroll_y, ay, by);
            q.scroll_id = chosen_sid;
            q.transform[2] += csx - cur_st_x;
            q.transform[5] += csy - cur_st_y;
            q.has_sticky = true;
            q.sticky_scroll_id = st_sid;
            q.sticky_start_x = ax;
            q.sticky_end_x = bx;
            q.sticky_start_y = ay;
            q.sticky_end_y = by;
            return;
          }
        }
      }
    }

    // Fallback for nested sticky-inside-sticky or cross-axis chains: if a sticky
    // ancestor is currently stuck against `st_sid`, attach to `st_sid`'s outer
    // parent scroll node (instead of pinning to viewport 0) so sticky elements
    // inside scrolling panels still move when the outer document scrolls.
    bool sticky_pinned = false;
    uint32_t pinned_outer_sid = 0;
    for (size_t i = 0; i < sticky_tids.size(); ++i) {
      const cc::StickyPositionNodeData* sp =
          transform_tree.GetStickyPositionData(sticky_tids[i]);
      uint32_t st_sid = sticky_scroll_above[i];
      if (sp) {
        if (sp->y_scroll_ancestor > 0 && scroll_by_id.count(sp->y_scroll_ancestor)) {
          st_sid = static_cast<uint32_t>(sp->y_scroll_ancestor);
        } else if (sp->x_scroll_ancestor > 0 && scroll_by_id.count(sp->x_scroll_ancestor)) {
          st_sid = static_cast<uint32_t>(sp->x_scroll_ancestor);
        }
      }
      auto sit = scroll_by_id.find(static_cast<int>(st_sid));
      if (!sp || sit == scroll_by_id.end()) continue;
      const auto& c = sp->constraints;
      const ScrollNodeData& sdata = sit->second;
      const bool has_room_below =
          c.scroll_container_relative_containing_block_rect.bottom() >
          sdata.scroll_y + c.top_offset +
              c.scroll_container_relative_sticky_box_rect.height() + 1.0f;
      const bool top_stuck =
          c.is_anchored_top && has_room_below &&
          (std::abs(sp->total_sticky_box_sticky_offset.y()) > 0.5f ||
           c.scroll_container_relative_sticky_box_rect.y() <=
               c.top_offset + 1.0f);
      const bool scrolls_y =
          sdata.content_h >
          (sdata.viewport_rect.bottom - sdata.viewport_rect.top) + 1.0f;
      const bool scrolls_x =
          sdata.content_w >
          (sdata.viewport_rect.right - sdata.viewport_rect.left) + 1.0f;
      const bool y_stuck =
          top_stuck ||
          (!c.is_anchored_top &&
           std::abs(sp->total_sticky_box_sticky_offset.y()) > 0.5f);
      const bool x_stuck =
          std::abs(sp->total_sticky_box_sticky_offset.x()) > 0.5f;
      if ((!scrolls_y || y_stuck) && (!scrolls_x || x_stuck) &&
          (y_stuck || x_stuck)) {
        sticky_pinned = true;
        pinned_outer_sid = sdata.parent_scroll_id;
        // Keep walking outward: if an outer sticky is also stuck, its parent_scroll_id wins.
      }
    }
    if (!sticky_pinned) {
      auto [csx, csy] = cum_srv_offset(chosen_sid);
      q.scroll_id = chosen_sid;
      q.transform[2] += csx;
      q.transform[5] += csy;
    } else if (pinned_outer_sid != 0 &&
               chain_matches_traversed(pinned_outer_sid, traversed_set)) {
      auto [csx, csy] = cum_srv_offset(pinned_outer_sid);
      q.scroll_id = pinned_outer_sid;
      q.transform[2] += csx;
      q.transform[5] += csy;
    }
  };

  // Extracts non-viewport, non-ScrollNode extra clips from cc::ClipTree in
  // their own scroll container's unscrolled coordinate space so optimistic
  // scrolling never clips nested tables or overflow:hidden boxes against a
  // stale server screen rect (nor crushes offscreen layers to [0,0,0,0]).
  auto apply_layer_clip = [&](LayerQuadData& q, int clip_idx) {
    q.clip_scroll_id = 0;
    q.has_clip = false;
    if (clip_idx <= 1 || clip_idx >= static_cast<int>(clip_tree.size())) {
      return;
    }

    auto matches_layer_scroll_node_box = [&](uint32_t c_sid,
                                             const gfx::RectF& unscr) -> bool {
      uint32_t cur = q.scroll_id;
      for (int depth = 0; cur != 0 && depth < 16; ++depth) {
        auto it = scroll_by_id.find(static_cast<int>(cur));
        if (it == scroll_by_id.end()) break;
        if (it->second.parent_scroll_id == c_sid) {
          const Rect& vp = it->second.viewport_rect;
          if (std::abs(unscr.x() - vp.left) <= 1.5f &&
              std::abs(unscr.y() - vp.top) <= 1.5f &&
              std::abs(unscr.right() - vp.right) <= 1.5f &&
              std::abs(unscr.bottom() - vp.bottom) <= 1.5f) {
            return true;
          }
        }
        uint32_t parent = it->second.parent_scroll_id;
        if (parent == cur) break;
        cur = parent;
      }
      return false;
    };

    std::unordered_map<uint32_t, gfx::RectF> clips_by_scroll;
    int cid = clip_idx;
    while (cid > 1 && cid < static_cast<int>(clip_tree.size())) {
      const cc::ClipNode& cn = clip_tree.Node(cid);
      cid = cn.parent_id;
      if (!cn.AppliesLocalClip()) continue;
      // Only skip fully unbounded clips (both axes infinite). Single-axis clips
      // like `overflow-x: clip; overflow-y: visible` have one finite axis and one
      // ~33M px Blink LayoutUnit sentinel axis — clamp the unbounded axis instead
      // of dropping the finite clip.
      if (cn.clip.width() >= 1e5f && cn.clip.height() >= 1e5f) continue;

      // Find which scroll node this clip's transform scrolls with.
      uint32_t c_sid = 0;
      bool clip_is_sticky = false;
      int tid = cn.transform_id;
      while (tid > 0 && tid < static_cast<int>(transform_tree.size())) {
        const cc::TransformNode& tn = transform_tree.Node(tid);
        if (tn.sticky_position_constraint_id != cc::kInvalidPropertyNodeId) {
          clip_is_sticky = true;
          break;
        }
        auto xit = xform_to_scroll_id.find(tid);
        if (xit != xform_to_scroll_id.end()) {
          c_sid = xit->second;
          break;
        }
        tid = tn.parent_id;
      }
      if (clip_is_sticky && q.scroll_id != 0) {
        // Clip lives inside a sticky subtree; do not freeze it in screen space.
        continue;
      }

      constexpr float kMaxClipCoord = 1e5f;
      const float cl = std::clamp(cn.clip.x(), -kMaxClipCoord, kMaxClipCoord);
      const float ct = std::clamp(cn.clip.y(), -kMaxClipCoord, kMaxClipCoord);
      const float cr_x =
          std::clamp(cn.clip.right(), -kMaxClipCoord, kMaxClipCoord);
      const float cb =
          std::clamp(cn.clip.bottom(), -kMaxClipCoord, kMaxClipCoord);
      gfx::RectF scr(cl, ct, std::max(0.0f, cr_x - cl),
                     std::max(0.0f, cb - ct));
      if (cn.transform_id > 0 &&
          cn.transform_id < static_cast<int>(transform_tree.size())) {
        scr = transform_tree.ToScreen(cn.transform_id).MapRect(scr);
      }
      scr.Scale(inv_dpr);

      // Ignore root viewport-sized fixed clips (canvas already clips viewport).
      if (c_sid == 0 && scr.x() <= 0.5f && scr.y() <= 0.5f &&
          scr.right() >= vp_w - 0.5f && scr.bottom() >= vp_h - 0.5f) {
        continue;
      }

      if (c_sid != 0) {
        auto [csx, csy] = cum_srv_offset(c_sid);
        scr.Offset(csx, csy);
      }
      if (matches_layer_scroll_node_box(c_sid, scr)) {
        continue;
      }

      auto it = clips_by_scroll.find(c_sid);
      if (it == clips_by_scroll.end()) {
        clips_by_scroll[c_sid] = scr;
      } else {
        it->second.Intersect(scr);
      }
    }

    if (clips_by_scroll.empty()) return;

    // For non-scrolling layers, all ancestor clips apply in fixed screen space
    // for this frame; intersect every bucket in screen coordinates so neither
    // fixed nor scrolled container clips are dropped.
    if (q.scroll_id == 0 && clips_by_scroll.size() > 1) {
      bool has_acc = false;
      gfx::RectF acc;
      for (const auto& [sid, rect] : clips_by_scroll) {
        gfx::RectF screen_r = rect;
        if (sid != 0) {
          auto [csx, csy] = cum_srv_offset(sid);
          screen_r.Offset(-csx, -csy);
        }
        if (!has_acc) {
          acc = screen_r;
          has_acc = true;
        } else {
          acc.Intersect(screen_r);
        }
      }
      q.clip_scroll_id = 0;
      q.has_clip = true;
      q.clip_rect = Rect{acc.x(), acc.y(), acc.right(), acc.bottom()};
      return;
    }

    // Prefer a clip attached to the layer's scroll chain (so it moves with the
    // layer during optimistic scroll); fall back to fixed (c_sid == 0) clip.
    uint32_t chosen_clip_sid = 0;
    bool found = false;
    uint32_t cur = q.scroll_id;
    for (int depth = 0; cur != 0 && depth < 16; ++depth) {
      if (clips_by_scroll.count(cur)) {
        chosen_clip_sid = cur;
        found = true;
        break;
      }
      auto it = scroll_by_id.find(static_cast<int>(cur));
      if (it == scroll_by_id.end()) break;
      uint32_t parent = it->second.parent_scroll_id;
      if (parent == cur) break;
      cur = parent;
    }
    if (!found) {
      if (clips_by_scroll.count(0)) {
        chosen_clip_sid = 0;
        found = true;
      } else {
        chosen_clip_sid = clips_by_scroll.begin()->first;
        found = true;
      }
    }
    if (found) {
      const gfx::RectF& cr = clips_by_scroll.at(chosen_clip_sid);
      q.clip_scroll_id = chosen_clip_sid;
      q.has_clip = true;
      q.clip_rect = Rect{cr.x(), cr.y(), cr.right(), cr.bottom()};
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
      opacity = eff.screen_space_opacity;
      // Walk the full EffectNode ancestor chain so nested composited layers
      // inside a RenderPass mask (kDstIn/kDstOut/kClear), ancestor CSS blur
      // filter, or ancestor mix-blend-mode inherit those effects instead of
      // only inspecting the leaf node.
      bool skip_destructive_mask = false;
      int cur_eff_idx = eff_idx;
      while (cur_eff_idx > 0 &&
             cur_eff_idx < static_cast<int>(effect_tree.size())) {
        const cc::EffectNode& cur_eff = effect_tree.Node(cur_eff_idx);
        if (cur_eff.blend_mode == SkBlendMode::kDstIn ||
            cur_eff.blend_mode == SkBlendMode::kDstOut ||
            cur_eff.blend_mode == SkBlendMode::kClear) {
          skip_destructive_mask = true;
          break;
        }
        if (blend_mode == 0 && cur_eff.blend_mode != SkBlendMode::kSrcOver) {
          blend_mode = BvsSkCanvas::MapBlendMode(cur_eff.blend_mode);
        }
        for (const cc::FilterOperation& fop : cur_eff.filters.operations()) {
          if (fop.type() == cc::FilterOperation::BLUR && fop.amount() > 0.0f) {
            filter_blur = filter_blur > 0.0f
                              ? std::hypot(filter_blur, fop.amount())
                              : fop.amount();
          }
        }
        cur_eff_idx = cur_eff.parent_id;
      }
      if (skip_destructive_mask) {
        continue;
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
        apply_scroll_decomposition(bq, bd_xform_id);
        apply_layer_clip(bq, bd_eff.clip_id);
        if (bq.has_clip && bq.clip_scroll_id == 0 &&
            (bq.clip_rect.right <= bq.clip_rect.left ||
             bq.clip_rect.bottom <= bq.clip_rect.top)) {
          continue;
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
    apply_scroll_decomposition(q, layer->transform_tree_index());
    apply_layer_clip(q, layer->clip_tree_index());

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
      const cc::PaintWorkletRecordMap& worklets =
          pic_layer->GetPaintWorkletRecordMap();
      PaintWorkletRecords worklet_records(worklets);
      dl->Raster(&bvs_canvas, worklets.empty() ? nullptr : &worklet_records,
                 &riv);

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
                           scroll_nodes, quads,
                           client.TakeTextCaret(tree.source_frame_number()));
}

void CaptureUndamagedTree(const cc::LayerTreeImpl& tree, int layer_tree_id) {
  auto client = BvsClient::ForTree(layer_tree_id);
  if (client && client->IsEnabled() &&
      client->HasUntoldPress(tree.source_frame_number())) {
    CaptureActiveTree(tree, layer_tree_id);
  }
}

}  // namespace browsish
