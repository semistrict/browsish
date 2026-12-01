#pragma once

#include <cstdint>
#include <vector>

#include "base/memory/raw_ref.h"
#include "cc/browsish/bvs_writer.h"
#include "third_party/skia/include/utils/SkNoDrawCanvas.h"

class SkTypeface;

namespace browsish {

// Zero-raster SkCanvas subclass that records Skia draw calls straight into
// BVS v1 PaintOp bytecode while streaming fonts (SFNT) and images (compressed)
// once per unique ID over BvsClient.
class BvsSkCanvas final : public SkNoDrawCanvas {
 public:
  BvsSkCanvas(int width,
              int height,
              BvsClient& client = BvsClient::Get(),
              int depth = 0);
  ~BvsSkCanvas() override;

  static uint8_t MapBlendMode(SkBlendMode mode);

  uint32_t op_count() const { return op_count_; }
  const std::vector<uint8_t>& ops_bytes() const { return ops_.data(); }

 protected:
  void willSave() override;
  SaveLayerStrategy getSaveLayerStrategy(const SaveLayerRec& rec) override;
  void willRestore() override;

  void didTranslate(SkScalar dx, SkScalar dy) override;
  void didScale(SkScalar sx, SkScalar sy) override;
  void didConcat44(const SkM44& m) override;
  void didSetM44(const SkM44& m) override;

  void onClipRect(const SkRect& rect,
                  SkClipOp op,
                  ClipEdgeStyle edge_style) override;
  void onClipRRect(const SkRRect& rrect,
                   SkClipOp op,
                   ClipEdgeStyle edge_style) override;
  void onClipPath(const SkPath& path,
                  SkClipOp op,
                  ClipEdgeStyle edge_style) override;

  void onDrawPaint(const SkPaint& paint) override;
  void onDrawRect(const SkRect& rect, const SkPaint& paint) override;
  void onDrawRRect(const SkRRect& rrect, const SkPaint& paint) override;
  void onDrawDRRect(const SkRRect& outer,
                    const SkRRect& inner,
                    const SkPaint& paint) override;
  void onDrawOval(const SkRect& oval, const SkPaint& paint) override;
  void onDrawArc(const SkRect& oval,
                 SkScalar start_angle,
                 SkScalar sweep_angle,
                 bool use_center,
                 const SkPaint& paint) override;
  void onDrawPath(const SkPath& path, const SkPaint& paint) override;
  void onDrawPoints(PointMode mode,
                    size_t count,
                    const SkPoint pts[],
                    const SkPaint& paint) override;

  void onDrawImage2(const SkImage* image,
                    SkScalar dx,
                    SkScalar dy,
                    const SkSamplingOptions& sampling,
                    const SkPaint* paint) override;
  void onDrawImageRect2(const SkImage* image,
                        const SkRect& src,
                        const SkRect& dst,
                        const SkSamplingOptions& sampling,
                        const SkPaint* paint,
                        SrcRectConstraint constraint) override;

  void onDrawTextBlob(const SkTextBlob* blob,
                      SkScalar x,
                      SkScalar y,
                      const SkPaint& paint) override;
  void onDrawGlyphRunList(const sktext::GlyphRunList& glyph_run_list,
                          const SkPaint& paint) override;
  void onDrawPicture(const SkPicture* picture,
                     const SkMatrix* matrix,
                     const SkPaint* paint) override;

 private:
  void WritePaint(const SkPaint& paint);
  void WritePathData(const SkPath& path);
  uint64_t EnsureFontSent(SkTypeface* typeface);
  uint64_t EnsureImageSent(const SkImage* image);
  static bool TrySniffCompressedEncoding(const uint8_t* data,
                                         size_t len,
                                         uint8_t* out_enc);

  int width_;
  int height_;
  raw_ref<BvsClient> client_;
  int depth_;
  uint32_t op_count_ = 0;
  ByteWriter ops_{4096};
};

}  // namespace browsish
