#ifdef __clang__
#pragma clang diagnostic ignored "-Wunsafe-buffer-usage"
#endif

#include "cc/browsish/bvs_sk_canvas.h"

#include <algorithm>
#include <cmath>
#include <vector>

#include "third_party/skia/include/core/SkData.h"
#include "third_party/skia/include/core/SkFont.h"
#include "third_party/skia/include/core/SkFontArguments.h"
#include "third_party/skia/include/core/SkImage.h"
#include "third_party/skia/include/core/SkMaskFilter.h"
#include "third_party/skia/include/core/SkPaint.h"
#include "third_party/skia/include/core/SkPath.h"
#include "third_party/skia/include/core/SkPathBuilder.h"
#include "third_party/skia/include/core/SkPicture.h"
#include "third_party/skia/include/core/SkRRect.h"
#include "third_party/skia/include/core/SkShader.h"
#include "third_party/skia/include/core/SkStream.h"
#include "third_party/skia/include/core/SkString.h"
#include "third_party/skia/include/core/SkTypeface.h"
#include "third_party/skia/src/core/SkMaskFilterBase.h"
#include "third_party/skia/src/shaders/SkShaderBase.h"
#include "third_party/skia/src/text/GlyphRun.h"

namespace browsish {

namespace {

inline Rect ToRect(const SkRect& r) {
  return Rect{r.left(), r.top(), r.right(), r.bottom()};
}

inline uint32_t SkColorToArgb(SkColor c) {
  return static_cast<uint32_t>(c);
}

}  // namespace

BvsSkCanvas::BvsSkCanvas(int width, int height)
    : SkNoDrawCanvas(width, height), width_(width), height_(height) {}

BvsSkCanvas::~BvsSkCanvas() = default;

uint8_t BvsSkCanvas::MapBlendMode(SkBlendMode mode) {
  switch (mode) {
    case SkBlendMode::kMultiply:
      return 1;
    case SkBlendMode::kScreen:
      return 2;
    case SkBlendMode::kOverlay:
      return 3;
    case SkBlendMode::kSrc:
      return 4;
    case SkBlendMode::kClear:
      return 5;
    case SkBlendMode::kDst:
      return 6;
    case SkBlendMode::kSrcIn:
      return 7;
    case SkBlendMode::kDstIn:
      return 8;
    case SkBlendMode::kSrcOut:
      return 9;
    case SkBlendMode::kDstOut:
      return 10;
    case SkBlendMode::kSrcATop:
      return 11;
    case SkBlendMode::kDstATop:
      return 12;
    case SkBlendMode::kXor:
      return 13;
    case SkBlendMode::kPlus:
      return 14;
    case SkBlendMode::kModulate:
      return 15;
    case SkBlendMode::kDarken:
      return 16;
    case SkBlendMode::kLighten:
      return 17;
    default:
      return 0;  // SrcOver
  }
}

uint8_t BvsSkCanvas::SniffImageEncoding(const uint8_t* data, size_t len) {
  if (len >= 8 && data[0] == 0x89 && data[1] == 'P' && data[2] == 'N' &&
      data[3] == 'G') {
    return kImgPng;
  }
  if (len >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF) {
    return kImgJpeg;
  }
  if (len >= 12 && data[0] == 'R' && data[1] == 'I' && data[2] == 'F' &&
      data[3] == 'F' && data[8] == 'W' && data[9] == 'E' && data[10] == 'B' &&
      data[11] == 'P') {
    return kImgWebp;
  }
  if (len >= 12 && data[4] == 'f' && data[5] == 't' && data[6] == 'y' &&
      data[7] == 'p') {
    return kImgAvif;
  }
  return kImgPng;
}

void BvsSkCanvas::WritePaint(const SkPaint& paint) {
  uint8_t flags = 0;
  const bool is_stroke = paint.getStyle() == SkPaint::kStroke_Style;
  if (is_stroke) flags |= kPaintStroke;
  if (paint.isAntiAlias()) flags |= kPaintAntialias;

  uint32_t color = SkColorToArgb(paint.getColor());
  bool has_linear = false;
  bool has_radial = false;
  float gx0 = 0, gy0 = 0, gx1 = 0, gy1 = 0, gradius = 0;
  std::vector<uint32_t> gcolors;
  std::vector<float> gpositions;

  if (const SkShader* shader = paint.getShader()) {
    const SkShaderBase* sb = as_SB(shader);
    SkColor4f const_color;
    if (sb->isConstant(&const_color)) {
      color = SkColorToArgb(const_color.toSkColor());
    } else {
      SkShaderBase::GradientInfo info;
      info.fColorCount = 0;
      SkMatrix local_matrix = SkMatrix::I();
      auto gtype = sb->asGradient(&info, &local_matrix);
      if ((gtype == SkShaderBase::GradientType::kLinear ||
           gtype == SkShaderBase::GradientType::kRadial) &&
          info.fColorCount >= 2 && info.fColorCount <= 255) {
        std::vector<SkColor4f> raw_colors(static_cast<size_t>(info.fColorCount));
        std::vector<SkScalar> raw_offsets(static_cast<size_t>(info.fColorCount));
        info.fColors = raw_colors.data();
        info.fColorOffsets = raw_offsets.data();
        local_matrix = SkMatrix::I();
        gtype = sb->asGradient(&info, &local_matrix);

        const float paint_alpha = paint.getAlphaf();
        const int n =
            std::min<int>(info.fColorCount, static_cast<int>(raw_colors.size()));
        gcolors.reserve(static_cast<size_t>(n));
        gpositions.reserve(static_cast<size_t>(n));
        for (int i = 0; i < n; ++i) {
          SkColor4f c = raw_colors[static_cast<size_t>(i)];
          c.fA *= paint_alpha;
          gcolors.push_back(SkColorToArgb(c.toSkColor()));
          gpositions.push_back(raw_offsets[static_cast<size_t>(i)]);
        }

        if (gtype == SkShaderBase::GradientType::kLinear) {
          SkPoint p0 = local_matrix.mapPoint(info.fPoint[0]);
          SkPoint p1 = local_matrix.mapPoint(info.fPoint[1]);
          gx0 = p0.x();
          gy0 = p0.y();
          gx1 = p1.x();
          gy1 = p1.y();
          has_linear = true;
          flags |= kPaintLinearGradient;
        } else {
          SkPoint center = local_matrix.mapPoint(info.fPoint[0]);
          gx0 = center.x();
          gy0 = center.y();
          gradius = local_matrix.mapRadius(info.fRadius[0]);
          has_radial = true;
          flags |= kPaintRadialGradient;
        }
      } else {
        // Unsupported complex shader (e.g. pattern/mask): don't paint opaque black.
        color = 0x00000000;
      }
    }
  }

  float blur_sigma = 0.0f;
  if (const SkMaskFilter* mf = paint.getMaskFilter()) {
    SkMaskFilterBase::BlurRec rec;
    if (as_MFB(mf)->asABlur(&rec) && rec.fSigma > 0.0f) {
      blur_sigma = rec.fSigma;
      flags |= kPaintBlur;
    }
  }

  ops_.U8(flags);
  ops_.U32(color);
  if (is_stroke) {
    ops_.F32(paint.getStrokeWidth());
  }
  ops_.U8(MapBlendMode(paint.getBlendMode_or(SkBlendMode::kSrcOver)));

  if (has_linear) {
    ops_.F32(gx0);
    ops_.F32(gy0);
    ops_.F32(gx1);
    ops_.F32(gy1);
    ops_.U8(static_cast<uint8_t>(gcolors.size()));
    for (uint32_t c : gcolors) ops_.U32(c);
    for (float pos : gpositions) ops_.F32(pos);
  }
  if (blur_sigma > 0.0f) {
    ops_.F32(blur_sigma);
  }
  if (has_radial) {
    ops_.F32(gx0);
    ops_.F32(gy0);
    ops_.F32(gradius);
    ops_.U8(static_cast<uint8_t>(gcolors.size()));
    for (uint32_t c : gcolors) ops_.U32(c);
    for (float pos : gpositions) ops_.F32(pos);
  }
}

void BvsSkCanvas::WritePathData(const SkPath& path) {
  std::vector<uint8_t> verbs;
  std::vector<float> pts;

  SkPath::Iter iter(path, false);
  SkPoint p[4];
  SkPath::Verb verb;
  while ((verb = iter.next(p)) != SkPath::kDone_Verb) {
    switch (verb) {
      case SkPath::kMove_Verb:
        verbs.push_back(0);
        pts.push_back(p[0].x());
        pts.push_back(p[0].y());
        break;
      case SkPath::kLine_Verb:
        verbs.push_back(1);
        pts.push_back(p[1].x());
        pts.push_back(p[1].y());
        break;
      case SkPath::kQuad_Verb:
        verbs.push_back(2);
        pts.push_back(p[1].x());
        pts.push_back(p[1].y());
        pts.push_back(p[2].x());
        pts.push_back(p[2].y());
        break;
      case SkPath::kConic_Verb: {
        // Approximate conic with 2 quadratic curves
        SkPoint quads[5];
        int n = SkPath::ConvertConicToQuads(p[0], p[1], p[2],
                                            iter.conicWeight(), quads, 1);
        for (int i = 0; i < n; ++i) {
          verbs.push_back(2);
          pts.push_back(quads[i * 2 + 1].x());
          pts.push_back(quads[i * 2 + 1].y());
          pts.push_back(quads[i * 2 + 2].x());
          pts.push_back(quads[i * 2 + 2].y());
        }
        break;
      }
      case SkPath::kCubic_Verb:
        verbs.push_back(3);
        pts.push_back(p[1].x());
        pts.push_back(p[1].y());
        pts.push_back(p[2].x());
        pts.push_back(p[2].y());
        pts.push_back(p[3].x());
        pts.push_back(p[3].y());
        break;
      case SkPath::kClose_Verb:
        verbs.push_back(4);
        break;
      case SkPath::kDone_Verb:
        break;
    }
  }

  ops_.U32(static_cast<uint32_t>(verbs.size()));
  ops_.Bytes(verbs.data(), verbs.size());
  ops_.U32(static_cast<uint32_t>(pts.size()));
  for (float v : pts) {
    ops_.F32(v);
  }
}

uint64_t BvsSkCanvas::EnsureFontSent(SkTypeface* typeface) {
  if (!typeface) return 0;
  uint64_t font_id =
      0xF000000000000000ULL | static_cast<uint64_t>(typeface->uniqueID());
  if (BvsClient::Get().HasFont(font_id)) {
    return font_id;
  }

  int ttc_index = 0;
  std::unique_ptr<SkStreamAsset> stream = typeface->openStream(&ttc_index);
  if (!stream || !stream->hasLength() || stream->getLength() == 0) {
    return 0;
  }

  std::vector<uint8_t> data(stream->getLength());
  size_t got = stream->read(data.data(), data.size());
  data.resize(got);
  if (data.empty()) return 0;

  SkString family;
  typeface->getFamilyName(&family);

  std::vector<FontAxisData> axes;
  int axis_count = typeface->getVariationDesignPosition({});
  if (axis_count > 0) {
    std::vector<SkFontArguments::VariationPosition::Coordinate> coords(
        static_cast<size_t>(axis_count));
    int actual = typeface->getVariationDesignPosition(coords);
    for (int i = 0; i < actual; ++i) {
      axes.push_back(FontAxisData{coords[static_cast<size_t>(i)].axis,
                                  coords[static_cast<size_t>(i)].value});
    }
  }

  BvsClient::Get().SendDefineFont(
      font_id, static_cast<uint32_t>(ttc_index),
      std::string_view(family.c_str(), family.size()), axes, data.data(),
      data.size());
  return font_id;
}

uint64_t BvsSkCanvas::EnsureImageSent(const SkImage* image) {
  if (!image) return 0;
  uint64_t image_id =
      0xA000000000000000ULL | static_cast<uint64_t>(image->uniqueID());
  if (BvsClient::Get().HasImage(image_id)) {
    return image_id;
  }

  // Prefer original compressed bytes before decode whenever available.
  if (sk_sp<const SkData> encoded = image->refEncodedData()) {
    const uint8_t* ptr = static_cast<const uint8_t*>(encoded->data());
    uint8_t enc = SniffImageEncoding(ptr, encoded->size());
    BvsClient::Get().SendDefineImage(
        image_id, enc, static_cast<uint32_t>(image->width()),
        static_cast<uint32_t>(image->height()), ptr, encoded->size());
    return image_id;
  }

  // Fallback for decoded/procedural/canvas images: read RGBA8888 (zstd-compressed by server).
  const int w = image->width();
  const int h = image->height();
  if (w <= 0 || h <= 0) return 0;
  SkImageInfo info = SkImageInfo::Make(w, h, kRGBA_8888_SkColorType,
                                       kUnpremul_SkAlphaType);
  std::vector<uint8_t> pixels(static_cast<size_t>(w) * static_cast<size_t>(h) *
                              4);
  if (!image->readPixels(nullptr, info, pixels.data(),
                         static_cast<size_t>(w) * 4, 0, 0)) {
    return 0;
  }
  BvsClient::Get().SendDefineImage(image_id, kImgRgba8888,
                                   static_cast<uint32_t>(w),
                                   static_cast<uint32_t>(h), pixels.data(),
                                   pixels.size());
  return image_id;
}

void BvsSkCanvas::willSave() {
  ops_.U8(kOpSave);
  ++op_count_;
  SkNoDrawCanvas::willSave();
}

SkCanvas::SaveLayerStrategy BvsSkCanvas::getSaveLayerStrategy(
    const SaveLayerRec& rec) {
  ops_.U8(kOpSaveLayer);
  if (rec.fBounds) {
    ops_.WriteOptRect(true, ToRect(*rec.fBounds));
  } else {
    ops_.WriteOptRect(false, Rect{});
  }
  uint8_t alpha = rec.fPaint ? rec.fPaint->getAlpha() : 255;
  uint8_t blend =
      rec.fPaint
          ? MapBlendMode(rec.fPaint->getBlendMode_or(SkBlendMode::kSrcOver))
          : 0;
  ops_.U8(alpha);
  ops_.U8(blend);
  ops_.F32(0.0f);  // blur_sigma
  ++op_count_;
  return SkNoDrawCanvas::getSaveLayerStrategy(rec);
}

void BvsSkCanvas::willRestore() {
  ops_.U8(kOpRestore);
  ++op_count_;
  SkNoDrawCanvas::willRestore();
}

void BvsSkCanvas::didTranslate(SkScalar dx, SkScalar dy) {
  ops_.U8(kOpTranslate);
  ops_.F32(dx);
  ops_.F32(dy);
  ++op_count_;
  SkNoDrawCanvas::didTranslate(dx, dy);
}

void BvsSkCanvas::didScale(SkScalar sx, SkScalar sy) {
  ops_.U8(kOpScale);
  ops_.F32(sx);
  ops_.F32(sy);
  ++op_count_;
  SkNoDrawCanvas::didScale(sx, sy);
}

void BvsSkCanvas::didConcat44(const SkM44& m) {
  ops_.U8(kOpConcatMatrix);
  // BVS 2D affine: [scaleX, skewX, transX, skewY, scaleY, transY]
  ops_.F32(m.rc(0, 0));
  ops_.F32(m.rc(0, 1));
  ops_.F32(m.rc(0, 3));
  ops_.F32(m.rc(1, 0));
  ops_.F32(m.rc(1, 1));
  ops_.F32(m.rc(1, 3));
  ++op_count_;
  SkNoDrawCanvas::didConcat44(m);
}

void BvsSkCanvas::didSetM44(const SkM44& m) {
  SkNoDrawCanvas::didSetM44(m);
}

void BvsSkCanvas::onClipRect(const SkRect& rect,
                             SkClipOp op,
                             ClipEdgeStyle edge_style) {
  const uint8_t flags = (edge_style == kSoft_ClipEdgeStyle ? 1 : 0) |
                        (op == SkClipOp::kDifference ? 2 : 0);
  ops_.U8(kOpClipRect);
  ops_.WriteRect(ToRect(rect));
  ops_.U8(flags);
  ++op_count_;
  SkNoDrawCanvas::onClipRect(rect, op, edge_style);
}

void BvsSkCanvas::onClipRRect(const SkRRect& rrect,
                              SkClipOp op,
                              ClipEdgeStyle edge_style) {
  const uint8_t flags = (edge_style == kSoft_ClipEdgeStyle ? 1 : 0) |
                        (op == SkClipOp::kDifference ? 2 : 0);
  if (rrect.isSimple() || rrect.isRect()) {
    SkVector rad = rrect.getSimpleRadii();
    ops_.U8(kOpClipRRect);
    ops_.WriteRect(ToRect(rrect.rect()));
    ops_.F32(rad.x());
    ops_.F32(rad.y());
    ops_.U8(flags);
    ++op_count_;
  } else {
    SkPath path = SkPathBuilder().addRRect(rrect).detach();
    ops_.U8(kOpClipPath);
    WritePathData(path);
    ops_.U8(flags);
    ++op_count_;
  }
  SkNoDrawCanvas::onClipRRect(rrect, op, edge_style);
}

void BvsSkCanvas::onClipPath(const SkPath& path,
                             SkClipOp op,
                             ClipEdgeStyle edge_style) {
  const uint8_t flags = (edge_style == kSoft_ClipEdgeStyle ? 1 : 0) |
                        (op == SkClipOp::kDifference ? 2 : 0);
  ops_.U8(kOpClipPath);
  WritePathData(path);
  ops_.U8(flags);
  ++op_count_;
  SkNoDrawCanvas::onClipPath(path, op, edge_style);
}

void BvsSkCanvas::onDrawPaint(const SkPaint& paint) {
  ops_.U8(kOpDrawRect);
  ops_.WriteRect(
      Rect{0.0f, 0.0f, static_cast<float>(width_), static_cast<float>(height_)});
  WritePaint(paint);
  ++op_count_;
}

void BvsSkCanvas::onDrawRect(const SkRect& rect, const SkPaint& paint) {
  if (const SkShader* shader = paint.getShader()) {
    SkMatrix img_matrix = SkMatrix::I();
    SkTileMode tile_modes[2] = {SkTileMode::kClamp, SkTileMode::kClamp};
    if (SkImage* img = shader->isAImage(&img_matrix, tile_modes)) {
      uint64_t image_id = EnsureImageSent(img);
      if (image_id != 0) {
        ops_.U8(kOpSave);
        ++op_count_;
        ops_.U8(kOpClipRect);
        ops_.WriteRect(ToRect(rect));
        ops_.U8(paint.isAntiAlias() ? 1 : 0);
        ++op_count_;
        ops_.U8(kOpConcatMatrix);
        ops_.F32(img_matrix.getScaleX());
        ops_.F32(img_matrix.getSkewX());
        ops_.F32(img_matrix.getTranslateX());
        ops_.F32(img_matrix.getSkewY());
        ops_.F32(img_matrix.getScaleY());
        ops_.F32(img_matrix.getTranslateY());
        ++op_count_;
        Rect img_rect{0.0f, 0.0f, static_cast<float>(img->width()),
                      static_cast<float>(img->height())};
        ops_.U8(kOpDrawImageRect);
        ops_.U64(image_id);
        ops_.WriteRect(img_rect);
        ops_.WriteRect(img_rect);
        ops_.U8(1);
        ops_.U8(paint.getAlpha());
        ++op_count_;
        ops_.U8(kOpRestore);
        ++op_count_;
        return;
      }
    }
  }
  ops_.U8(kOpDrawRect);
  ops_.WriteRect(ToRect(rect));
  WritePaint(paint);
  ++op_count_;
}

void BvsSkCanvas::onDrawRRect(const SkRRect& rrect, const SkPaint& paint) {
  if (rrect.isRect()) {
    onDrawRect(rrect.rect(), paint);
    return;
  }
  if (rrect.isSimple()) {
    SkVector rad = rrect.getSimpleRadii();
    ops_.U8(kOpDrawRRect);
    ops_.WriteRect(ToRect(rrect.rect()));
    ops_.F32(rad.x());
    ops_.F32(rad.y());
    WritePaint(paint);
    ++op_count_;
    return;
  }
  onDrawPath(SkPathBuilder().addRRect(rrect).detach(), paint);
}

void BvsSkCanvas::onDrawDRRect(const SkRRect& outer,
                               const SkRRect& inner,
                               const SkPaint& paint) {
  if ((outer.isSimple() || outer.isRect()) &&
      (inner.isSimple() || inner.isRect())) {
    SkVector orad = outer.getSimpleRadii();
    SkVector irad = inner.getSimpleRadii();
    ops_.U8(kOpDrawDRRect);
    ops_.WriteRect(ToRect(outer.rect()));
    ops_.F32(orad.x());
    ops_.F32(orad.y());
    ops_.WriteRect(ToRect(inner.rect()));
    ops_.F32(irad.x());
    ops_.F32(irad.y());
    WritePaint(paint);
    ++op_count_;
    return;
  }
  SkPathBuilder pb;
  pb.addRRect(outer);
  pb.addRRect(inner, SkPathDirection::kCCW);
  onDrawPath(pb.detach(), paint);
}

void BvsSkCanvas::onDrawOval(const SkRect& oval, const SkPaint& paint) {
  ops_.U8(kOpDrawOval);
  ops_.WriteRect(ToRect(oval));
  WritePaint(paint);
  ++op_count_;
}

void BvsSkCanvas::onDrawArc(const SkRect& oval,
                            SkScalar start_angle,
                            SkScalar sweep_angle,
                            bool use_center,
                            const SkPaint& paint) {
  SkPathBuilder pb;
  if (use_center) {
    pb.moveTo(oval.centerX(), oval.centerY());
    pb.arcTo(oval, start_angle, sweep_angle, false);
    pb.close();
  } else {
    pb.addArc(oval, start_angle, sweep_angle);
  }
  onDrawPath(pb.detach(), paint);
}

void BvsSkCanvas::onDrawPath(const SkPath& path, const SkPaint& paint) {
  ops_.U8(kOpDrawPath);
  WritePathData(path);
  WritePaint(paint);
  ++op_count_;
}

void BvsSkCanvas::onDrawPoints(PointMode mode,
                               size_t count,
                               const SkPoint pts[],
                               const SkPaint& paint) {
  if (mode == kLines_PointMode) {
    for (size_t i = 0; i + 1 < count; i += 2) {
      ops_.U8(kOpDrawLine);
      ops_.F32(pts[i].x());
      ops_.F32(pts[i].y());
      ops_.F32(pts[i + 1].x());
      ops_.F32(pts[i + 1].y());
      WritePaint(paint);
      ++op_count_;
    }
  } else if (mode == kPolygon_PointMode && count >= 2) {
    for (size_t i = 0; i + 1 < count; ++i) {
      ops_.U8(kOpDrawLine);
      ops_.F32(pts[i].x());
      ops_.F32(pts[i].y());
      ops_.F32(pts[i + 1].x());
      ops_.F32(pts[i + 1].y());
      WritePaint(paint);
      ++op_count_;
    }
  }
}

void BvsSkCanvas::onDrawImage2(const SkImage* image,
                               SkScalar dx,
                               SkScalar dy,
                               const SkSamplingOptions& sampling,
                               const SkPaint* paint) {
  if (!image) return;
  SkRect src = SkRect::MakeIWH(image->width(), image->height());
  SkRect dst = SkRect::MakeXYWH(dx, dy, static_cast<SkScalar>(image->width()),
                                static_cast<SkScalar>(image->height()));
  onDrawImageRect2(image, src, dst, sampling, paint,
                   kFast_SrcRectConstraint);
}

void BvsSkCanvas::onDrawImageRect2(const SkImage* image,
                                   const SkRect& src,
                                   const SkRect& dst,
                                   const SkSamplingOptions& /*sampling*/,
                                   const SkPaint* paint,
                                   SrcRectConstraint /*constraint*/) {
  uint64_t image_id = EnsureImageSent(image);
  if (image_id == 0) return;

  ops_.U8(kOpDrawImageRect);
  ops_.U64(image_id);
  ops_.WriteRect(ToRect(src));
  ops_.WriteRect(ToRect(dst));
  ops_.U8(1);  // linear sampling
  ops_.U8(paint ? paint->getAlpha() : 255);
  ++op_count_;
}

void BvsSkCanvas::onDrawTextBlob(const SkTextBlob* blob,
                                 SkScalar x,
                                 SkScalar y,
                                 const SkPaint& paint) {
  // Delegate to SkCanvas so Skia's GlyphRunBuilder normalizes all text-blob
  // positioning modes into exact (glyphId, x, y) runs in onDrawGlyphRunList.
  SkCanvas::onDrawTextBlob(blob, x, y, paint);
}

void BvsSkCanvas::onDrawPicture(const SkPicture* picture,
                                const SkMatrix* matrix,
                                const SkPaint* paint) {
  // Replay nested SkPictures (e.g. inline SVG icons / CSS mask-image) into our
  // virtual draw callbacks rather than swallowing them in SkNoDrawCanvas.
  SkCanvas::onDrawPicture(picture, matrix, paint);
}

void BvsSkCanvas::onDrawGlyphRunList(const sktext::GlyphRunList& glyph_run_list,
                                     const SkPaint& paint) {
  const SkPoint origin = glyph_run_list.origin();
  for (const sktext::GlyphRun& run : glyph_run_list) {
    const auto glyphs = run.glyphsIDs();
    const auto positions = run.positions();
    if (glyphs.empty() || glyphs.size() != positions.size()) continue;

    uint64_t font_id = EnsureFontSent(run.font().getTypeface());
    const float font_size = run.font().getSize();
    const size_t total = glyphs.size();

    // Chunk runs > 65535 glyphs (BVS u16 count)
    for (size_t offset = 0; offset < total; offset += 65000) {
      const size_t chunk = std::min<size_t>(65000, total - offset);
      ops_.U8(kOpDrawGlyphs);
      ops_.U64(font_id);
      ops_.F32(font_size);
      ops_.F32(origin.x());
      ops_.F32(origin.y());
      WritePaint(paint);
      ops_.U16(static_cast<uint16_t>(chunk));
      for (size_t i = 0; i < chunk; ++i) {
        ops_.U16(glyphs[offset + i]);
      }
      for (size_t i = 0; i < chunk; ++i) {
        ops_.F32(positions[offset + i].x());
        ops_.F32(positions[offset + i].y());
      }
      ++op_count_;
    }
  }
}

}  // namespace browsish
