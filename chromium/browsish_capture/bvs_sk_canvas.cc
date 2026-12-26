#ifdef __clang__
#pragma clang diagnostic ignored "-Wunsafe-buffer-usage"
#endif

#include "cc/browsish/bvs_sk_canvas.h"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <optional>
#include <utility>
#include <vector>

#include "base/strings/string_number_conversions.h"
#include "cc/browsish/bvs_fonts.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "third_party/skia/include/core/SkColorFilter.h"
#include "third_party/skia/include/core/SkColorSpace.h"
#include "third_party/skia/include/core/SkData.h"
#include "third_party/skia/include/core/SkFont.h"
#include "third_party/skia/include/core/SkImage.h"
#include "third_party/skia/include/core/SkImageFilter.h"
#include "third_party/skia/include/core/SkImageInfo.h"
#include "third_party/skia/include/core/SkMaskFilter.h"
#include "third_party/skia/include/core/SkPaint.h"
#include "third_party/skia/include/core/SkPath.h"
#include "third_party/skia/include/core/SkPathBuilder.h"
#include "third_party/skia/include/core/SkPathEffect.h"
#include "third_party/skia/include/core/SkPicture.h"
#include "third_party/skia/include/core/SkRRect.h"
#include "third_party/skia/include/core/SkSamplingOptions.h"
#include "third_party/skia/include/core/SkShader.h"
#include "third_party/skia/include/core/SkStream.h"
#include "third_party/skia/include/core/SkString.h"
#include "third_party/skia/include/core/SkTypeface.h"
#include "third_party/skia/include/encode/SkWebpEncoder.h"
#include "third_party/skia/src/core/SkMaskFilterBase.h"
#include "third_party/skia/src/core/SkPathEffectBase.h"
#include "third_party/skia/src/shaders/SkColorFilterShader.h"
#include "third_party/skia/src/shaders/SkCoordClampShader.h"
#include "third_party/skia/src/shaders/SkPictureShader.h"
#include "third_party/skia/src/shaders/SkShaderBase.h"
#include "third_party/skia/src/shaders/SkWorkingColorSpaceShader.h"
#include "third_party/skia/src/text/GlyphRun.h"

namespace browsish {

namespace {

struct ImageEncodingOptions {
  int max_dim = 1440;
  float webp_quality = 78.0f;
  size_t reencode_min_bytes = 32768;
};

ImageEncodingOptions ReadImageEncodingOptions() {
  ImageEncodingOptions options;
  int max_dim;
  if (const char* value = std::getenv("BROWSISH_IMAGE_MAX_DIM");
      value && base::StringToInt(value, &max_dim) && max_dim > 0) {
    options.max_dim = max_dim;
  }
  double quality;
  if (const char* value = std::getenv("BROWSISH_WEBP_QUALITY");
      value && base::StringToDouble(value, &quality) && quality >= 0.0 &&
      quality <= 100.0) {
    options.webp_quality = static_cast<float>(quality);
  }
  size_t min_bytes;
  if (const char* value = std::getenv("BROWSISH_IMAGE_REENCODE_MIN_BYTES");
      value && base::StringToSizeT(value, &min_bytes)) {
    options.reencode_min_bytes = min_bytes;
  }
  return options;
}

bool ReadImagePixels(const SkImage& image, int w, int h, SkBitmap* pixels) {
  const bool downscaled = w != image.width() || h != image.height();
  const SkImageInfo info = SkImageInfo::Make(
      w, h, kRGBA_8888_SkColorType,
      downscaled ? kPremul_SkAlphaType : kUnpremul_SkAlphaType,
      image.refColorSpace());
  if (!pixels->tryAllocPixels(info)) {
    return false;
  }
  if (downscaled) {
    return image.scalePixels(
        pixels->pixmap(),
        SkSamplingOptions(SkFilterMode::kLinear, SkMipmapMode::kLinear));
  }
  return image.readPixels(nullptr, pixels->pixmap(), 0, 0);
}

uint64_t ImageId(const uint8_t* data, size_t size, uint32_t w, uint32_t h) {
  // The same raster bytes can represent different logical coordinate spaces.
  const uint64_t dims = (static_cast<uint64_t>(w) << 32) | h;
  return 0xA000000000000000ULL |
         ((HashBytes64(data, size) ^ dims) & 0x0FFFFFFFFFFFFFFFULL);
}

inline Rect ToRect(const SkRect& r) {
  return Rect{r.left(), r.top(), r.right(), r.bottom()};
}

inline uint32_t SkColorToArgb(SkColor c) {
  return static_cast<uint32_t>(c);
}

inline uint8_t MapTileMode(SkTileMode tm) {
  switch (tm) {
    case SkTileMode::kRepeat:
      return 1;
    case SkTileMode::kMirror:
      return 2;
    case SkTileMode::kDecal:
      return 3;
    case SkTileMode::kClamp:
    default:
      return 0;
  }
}

inline void WriteMatrix2d(ByteWriter& out, const SkMatrix& m) {
  out.F32(m.getScaleX());
  out.F32(m.getSkewX());
  out.F32(m.getTranslateX());
  out.F32(m.getSkewY());
  out.F32(m.getScaleY());
  out.F32(m.getTranslateY());
}

// Notes the colour of a fill that covers everything.
class FillProbe final : public SkNoDrawCanvas {
 public:
  FillProbe() : SkNoDrawCanvas(1, 1) {}
  const std::optional<SkColor4f>& color() const { return color_; }

 protected:
  void onDrawPaint(const SkPaint& paint) override {
    const auto blend = paint.asBlendMode();
    if ((blend == SkBlendMode::kSrcOver || blend == SkBlendMode::kSrc) &&
        !paint.getShader() && !paint.getColorFilter() &&
        !paint.getMaskFilter() && !paint.getImageFilter()) {
      color_ = paint.getColor4f();
    }
  }

 private:
  std::optional<SkColor4f> color_;
};

// The one colour `shader` paints everywhere, if it does. A picture that is a single fill counts:
// a rounded box whose background-color animates has a new one each frame, which would cost
// viewers another display list and an offscreen picture each time.
std::optional<SkColor4f> ConstantColor(const SkShaderBase& shader) {
  SkColor4f color;
  if (shader.isConstant(&color)) return color;
  if (shader.type() != SkShaderBase::ShaderType::kPicture) return std::nullopt;
  const auto& picture_shader = static_cast<const SkPictureShader&>(shader);
  const sk_sp<SkPicture> picture = picture_shader.picture();
  if (!picture || picture->approximateOpCount() != 1 ||
      picture_shader.tileModeX() == SkTileMode::kDecal ||
      picture_shader.tileModeY() == SkTileMode::kDecal) {
    return std::nullopt;
  }
  FillProbe probe;
  picture->playback(&probe);
  return probe.color();
}

}  // namespace

BvsSkCanvas::BvsSkCanvas(int width, int height, BvsClient& client, int depth)
    : SkNoDrawCanvas(width, height),
      width_(width),
      height_(height),
      client_(client),
      depth_(depth) {}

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
    case SkBlendMode::kColorDodge:
      return 18;
    case SkBlendMode::kColorBurn:
      return 19;
    case SkBlendMode::kHardLight:
      return 20;
    case SkBlendMode::kSoftLight:
      return 21;
    case SkBlendMode::kDifference:
      return 22;
    case SkBlendMode::kExclusion:
      return 23;
    case SkBlendMode::kHue:
      return 24;
    case SkBlendMode::kSaturation:
      return 25;
    case SkBlendMode::kColor:
      return 26;
    case SkBlendMode::kLuminosity:
      return 27;
    default:
      return 0;  // SrcOver
  }
}

bool BvsSkCanvas::TrySniffCompressedEncoding(const uint8_t* data,
                                             size_t len,
                                             uint8_t* out_enc) {
  if (len >= 8 && data[0] == 0x89 && data[1] == 'P' && data[2] == 'N' &&
      data[3] == 'G') {
    *out_enc = kImgPng;
    return true;
  }
  if (len >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF) {
    *out_enc = kImgJpeg;
    return true;
  }
  if (len >= 12 && data[0] == 'R' && data[1] == 'I' && data[2] == 'F' &&
      data[3] == 'F' && data[8] == 'W' && data[9] == 'E' && data[10] == 'B' &&
      data[11] == 'P') {
    *out_enc = kImgWebp;
    return true;
  }
  if (len >= 12 && data[4] == 'f' && data[5] == 't' && data[6] == 'y' &&
      data[7] == 'p') {
    *out_enc = kImgAvif;
    return true;
  }
  return false;
}

void BvsSkCanvas::WritePaint(const SkPaint& paint) {
  uint8_t flags = 0;
  const bool is_stroke = paint.getStyle() == SkPaint::kStroke_Style;
  if (is_stroke) flags |= kPaintStroke;
  if (paint.isAntiAlias()) flags |= kPaintAntialias;

  SkColor4f base_color = paint.getColor4f();
  if (const SkColorFilter* cf = paint.getColorFilter()) {
    base_color = cf->filterColor4f(base_color, nullptr, nullptr);
  }
  uint32_t color = SkColorToArgb(base_color.toSkColor());

  ByteWriter shader_buf(128);
  bool has_shader = false;

  if (const SkShader* shader = paint.getShader()) {
    // Unwrap LocalMatrix / WorkingColorSpace / ColorFilter / CoordClamp wrappers.
    SkMatrix shader_lm = SkMatrix::I();
    sk_sp<SkShader> owned;
    const SkShaderBase* sb = as_SB(shader);
    float shader_alpha = paint.getAlphaf();
    for (int step = 0; sb && step < 8; ++step) {
      switch (sb->type()) {
        case SkShaderBase::ShaderType::kLocalMatrix: {
          SkMatrix lm;
          owned = sb->makeAsALocalMatrixShader(&lm);
          if (!owned) {
            sb = nullptr;
            break;
          }
          shader_lm.preConcat(lm);
          sb = as_SB(owned.get());
          continue;
        }
        case SkShaderBase::ShaderType::kWorkingColorSpace: {
          owned = static_cast<const SkWorkingColorSpaceShader*>(sb)->shader();
          sb = owned ? as_SB(owned.get()) : nullptr;
          continue;
        }
        case SkShaderBase::ShaderType::kColorFilter: {
          const auto* cfs = static_cast<const SkColorFilterShader*>(sb);
          shader_alpha *= cfs->alpha();
          owned = cfs->shader();
          sb = owned ? as_SB(owned.get()) : nullptr;
          continue;
        }
        case SkShaderBase::ShaderType::kCoordClamp: {
          owned = static_cast<const SkCoordClampShader*>(sb)->shader();
          sb = owned ? as_SB(owned.get()) : nullptr;
          continue;
        }
        default:
          break;
      }
      break;
    }

    std::optional<SkColor4f> constant = sb ? ConstantColor(*sb) : std::nullopt;
    if (constant) {
      constant->fA *= shader_alpha;
      if (const SkColorFilter* cf = paint.getColorFilter()) {
        constant = cf->filterColor4f(*constant, nullptr, nullptr);
      }
      color = SkColorToArgb(constant->toSkColor());
    } else if (sb && sb->type() == SkShaderBase::ShaderType::kPicture &&
               depth_ < 3) {
      const auto* ps = static_cast<const SkPictureShader*>(sb);
      sk_sp<SkPicture> pic = ps->picture();
      if (pic) {
        SkRect tile = ps->tile();
        if (tile.isEmpty()) {
          tile = pic->cullRect();
        }
        int pw = std::max(1, static_cast<int>(std::ceil(std::max(tile.right(), tile.width()))));
        int ph = std::max(1, static_cast<int>(std::ceil(std::max(tile.bottom(), tile.height()))));
        BvsSkCanvas child_canvas(pw, ph, *client_, depth_ + 1);
        pic->playback(&child_canvas);
        if (child_canvas.op_count() > 0) {
          const uint64_t child_dl_id =
              0x5000000000000000ULL | (ProcessNamespace28() << 32) |
              static_cast<uint64_t>(pic->uniqueID());
          client_->SendDefineDisplayList(
              child_dl_id, ToRect(tile), child_canvas.op_count(),
              child_canvas.ops_bytes());
          shader_buf.U8(kShaderPicture);
          shader_buf.U64(child_dl_id);
          shader_buf.WriteRect(ToRect(tile));
          shader_buf.U8(MapTileMode(ps->tileModeX()));
          shader_buf.U8(MapTileMode(ps->tileModeY()));
          WriteMatrix2d(shader_buf, shader_lm);
          has_shader = true;
        }
      }
    } else if (sb) {
      SkMatrix img_lm = SkMatrix::I();
      SkTileMode tile_modes[2] = {SkTileMode::kClamp, SkTileMode::kClamp};
      if (SkImage* img = sb->isAImage(&img_lm, tile_modes)) {
        uint64_t image_id = EnsureImageSent(img);
        if (image_id != 0) {
          SkMatrix combined = shader_lm;
          combined.preConcat(img_lm);
          shader_buf.U8(kShaderImage);
          shader_buf.U64(image_id);
          shader_buf.U8(MapTileMode(tile_modes[0]));
          shader_buf.U8(MapTileMode(tile_modes[1]));
          WriteMatrix2d(shader_buf, combined);
          has_shader = true;
        }
      } else {
        SkShaderBase::GradientInfo info;
        info.fColorCount = 0;
        SkMatrix grad_lm = SkMatrix::I();
        auto gtype = sb->asGradient(&info, &grad_lm);
        if (gtype != SkShaderBase::GradientType::kNone &&
            info.fColorCount >= 2 && info.fColorCount <= 255) {
          std::vector<SkColor4f> raw_colors(
              static_cast<size_t>(info.fColorCount));
          std::vector<SkScalar> raw_offsets(
              static_cast<size_t>(info.fColorCount));
          info.fColors = raw_colors.data();
          info.fColorOffsets = raw_offsets.data();
          grad_lm = SkMatrix::I();
          gtype = sb->asGradient(&info, &grad_lm);

          const int n = std::min<int>(info.fColorCount,
                                      static_cast<int>(raw_colors.size()));
          SkMatrix combined = shader_lm;
          combined.preConcat(grad_lm);

          auto write_stops = [&]() {
            shader_buf.U8(MapTileMode(info.fTileMode));
            WriteMatrix2d(shader_buf, combined);
            shader_buf.U8(static_cast<uint8_t>(n));
            for (int i = 0; i < n; ++i) {
              SkColor4f c = raw_colors[static_cast<size_t>(i)];
              c.fA *= shader_alpha;
              shader_buf.U32(SkColorToArgb(c.toSkColor()));
            }
            for (int i = 0; i < n; ++i) {
              shader_buf.F32(raw_offsets[static_cast<size_t>(i)]);
            }
          };

          if (gtype == SkShaderBase::GradientType::kLinear) {
            shader_buf.U8(kShaderLinear);
            shader_buf.F32(info.fPoint[0].x());
            shader_buf.F32(info.fPoint[0].y());
            shader_buf.F32(info.fPoint[1].x());
            shader_buf.F32(info.fPoint[1].y());
            write_stops();
            has_shader = true;
          } else if (gtype == SkShaderBase::GradientType::kRadial) {
            shader_buf.U8(kShaderRadial);
            shader_buf.F32(info.fPoint[0].x());
            shader_buf.F32(info.fPoint[0].y());
            shader_buf.F32(info.fRadius[0]);
            write_stops();
            has_shader = true;
          } else if (gtype == SkShaderBase::GradientType::kConical) {
            shader_buf.U8(kShaderConical);
            shader_buf.F32(info.fPoint[0].x());
            shader_buf.F32(info.fPoint[0].y());
            shader_buf.F32(info.fRadius[0]);
            shader_buf.F32(info.fPoint[1].x());
            shader_buf.F32(info.fPoint[1].y());
            shader_buf.F32(info.fRadius[1]);
            write_stops();
            has_shader = true;
          } else if (gtype == SkShaderBase::GradientType::kSweep) {
            const float t_scale = info.fPoint[1].x();
            const float t_bias = info.fPoint[1].y();
            const float start_angle = -t_bias * 360.0f;
            const float end_angle =
                (t_scale != 0.0f ? (1.0f / t_scale - t_bias) : 1.0f) * 360.0f;
            shader_buf.U8(kShaderSweep);
            shader_buf.F32(info.fPoint[0].x());
            shader_buf.F32(info.fPoint[0].y());
            shader_buf.F32(start_angle);
            shader_buf.F32(end_angle);
            write_stops();
            has_shader = true;
          }
        }
      }
    }

    if (has_shader) {
      flags |= kPaintShader;
    } else if (!constant) {
      // Unsupported complex shader: avoid painting opaque black fallback.
      color = 0x00000000;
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

  float dash_phase = 0.0f;
  std::vector<float> dash_intervals;
  if (const SkPathEffect* pe = paint.getPathEffect()) {
    if (auto dash = as_PEB(pe)->asADash();
        dash && !dash->fIntervals.empty() && dash->fIntervals.size() <= 255) {
      dash_phase = dash->fPhase;
      dash_intervals.assign(dash->fIntervals.begin(), dash->fIntervals.end());
      flags |= kPaintDash;
    }
  }

  ops_.U8(flags);
  ops_.U32(color);
  if (is_stroke) {
    ops_.F32(paint.getStrokeWidth());
  }
  ops_.U8(MapBlendMode(paint.getBlendMode_or(SkBlendMode::kSrcOver)));

  if (has_shader) {
    ops_.Bytes(shader_buf.data().data(), shader_buf.data().size());
  }
  if (blur_sigma > 0.0f) {
    ops_.F32(blur_sigma);
  }
  if (!dash_intervals.empty()) {
    ops_.F32(dash_phase);
    ops_.U8(static_cast<uint8_t>(dash_intervals.size()));
    for (float v : dash_intervals) {
      ops_.F32(v);
    }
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

uint64_t BvsSkCanvas::EnsureImageSent(const SkImage* image) {
  if (!image) return 0;
  BvsClient& client = *client_;
  const uint32_t sk_uid = image->uniqueID();
  if (uint64_t cached = client.LookupImageAlias(sk_uid)) {
    return cached;
  }

  // Keep the logical size on the wire for source rectangles and image shaders.
  const int declared_w = image->width();
  const int declared_h = image->height();
  if (declared_w <= 0 || declared_h <= 0) {
    return 0;
  }

  uint8_t encoding = kImgRgba8888;
  sk_sp<const SkData> encoded = image->refEncodedData();
  if (encoded &&
      !TrySniffCompressedEncoding(encoded->bytes(), encoded->size(),
                                  &encoding)) {
    encoded.reset();
  }
  uint64_t image_id = 0;
  if (encoded) {
    // Deduplicate by original content before paying for another transcode.
    image_id = ImageId(encoded->bytes(), encoded->size(), declared_w, declared_h);
    if (client.HasImage(image_id)) {
      client.RecordImageAlias(sk_uid, image_id);
      return image_id;
    }
  }

  static const ImageEncodingOptions options = ReadImageEncodingOptions();
  const int long_edge = std::max(declared_w, declared_h);
  const bool oversized = long_edge > options.max_dim;
  const int64_t pixel_count = static_cast<int64_t>(declared_w) * declared_h;
  const bool large = encoded ? encoded->size() > options.reencode_min_bytes
                             : pixel_count >= 64 * 64;
  SkBitmap pixels;
  bool have_full_pixels = false;
  if (options.webp_quality > 0.0f && (oversized || large)) {
    const double scale =
        oversized ? static_cast<double>(options.max_dim) / long_edge : 1.0;
    const int target_w =
        std::max(1, static_cast<int>(std::lround(declared_w * scale)));
    const int target_h =
        std::max(1, static_cast<int>(std::lround(declared_h * scale)));
    if (ReadImagePixels(*image, target_w, target_h, &pixels)) {
      have_full_pixels = !oversized;
      SkWebpEncoder::Options webp_options;
      webp_options.fCompression = SkWebpEncoder::Compression::kLossy;
      webp_options.fQuality = options.webp_quality;
      sk_sp<SkData> webp = SkWebpEncoder::Encode(pixels.pixmap(), webp_options);
      if (oversized && encoded && (!webp || webp->size() >= encoded->size())) {
        SkWebpEncoder::Options lossless_options;
        lossless_options.fCompression = SkWebpEncoder::Compression::kLossless;
        lossless_options.fQuality = 75.0f;
        sk_sp<SkData> lossless =
            SkWebpEncoder::Encode(pixels.pixmap(), lossless_options);
        if (lossless && (!webp || lossless->size() < webp->size())) {
          webp = std::move(lossless);
        }
      }
      const bool should_replace =
          webp &&
          (!encoded || webp->size() < encoded->size() ||
           (oversized && encoded->size() > options.reencode_min_bytes));
      if (should_replace) {
        encoded = std::move(webp);
        encoding = kImgWebp;
      }
    }
  }

  if (!encoded && !have_full_pixels &&
      !ReadImagePixels(*image, declared_w, declared_h, &pixels)) {
    return 0;
  }
  const uint8_t* data =
      encoded ? encoded->bytes() : static_cast<const uint8_t*>(pixels.getPixels());
  const size_t size = encoded ? encoded->size() : pixels.computeByteSize();
  if (!image_id) {
    image_id = ImageId(data, size, declared_w, declared_h);
  }
  client.RecordImageAlias(sk_uid, image_id);
  client.SendDefineImage(image_id, encoding, declared_w, declared_h, data, size);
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
  float blur_sigma = 0.0f;
  if (rec.fPaint) {
    const SkImageFilter* f = rec.fPaint->getImageFilter();
    for (int depth = 0; f && depth < 4; ++depth) {
      const char* name = f->getTypeName();
      if (!name) break;
      std::string_view sv(name);
      if (sv == "SkBlurImageFilter") {
        SkRect fast = f->computeFastBounds(SkRect::MakeEmpty());
        if (fast.right() > 0.0f) {
          blur_sigma = fast.right() / 3.0f;
        }
        break;
      }
      // Only unwrap single-input wrappers (e.g. SkCropImageFilter around a CSS
      // `filter: blur()`). Never descend into multi-input graphs like
      // SkMergeImageFilter / SkBlendImageFilter (CSS `filter: drop-shadow()`,
      // used by Chrome DevTools' element-inspector tooltip), where the blur
      // belongs only to the shadow branch while the foreground must stay sharp.
      if (f->countInputs() == 1 &&
          (sv == "SkCropImageFilter" || sv == "SkLocalMatrixImageFilter" ||
           sv == "SkColorFilterImageFilter")) {
        f = f->getInput(0);
      } else {
        break;
      }
    }
  }
  ops_.U8(alpha);
  ops_.U8(blend);
  ops_.F32(blur_sigma);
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
  const auto ft = path.getFillType();
  const bool even_odd = ft == SkPathFillType::kEvenOdd ||
                        ft == SkPathFillType::kInverseEvenOdd;
  const bool inverse = ft == SkPathFillType::kInverseWinding ||
                       ft == SkPathFillType::kInverseEvenOdd;
  const uint8_t flags = (edge_style == kSoft_ClipEdgeStyle ? 1 : 0) |
                        (op == SkClipOp::kDifference ? 2 : 0) |
                        (even_odd ? 4 : 0) | (inverse ? 8 : 0);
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
  const auto ft = path.getFillType();
  const bool even_odd = ft == SkPathFillType::kEvenOdd ||
                        ft == SkPathFillType::kInverseEvenOdd;
  const bool inverse = ft == SkPathFillType::kInverseWinding ||
                       ft == SkPathFillType::kInverseEvenOdd;
  ops_.U8(kOpDrawPath);
  WritePathData(path);
  ops_.U8((even_odd ? 1 : 0) | (inverse ? 2 : 0));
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

    uint64_t font_id = EnsureFontSent(*client_, run.font().getTypeface());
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
