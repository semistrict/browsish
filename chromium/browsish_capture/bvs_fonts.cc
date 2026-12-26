#ifdef __clang__
#pragma clang diagnostic ignored "-Wunsafe-buffer-usage"
#endif

#include "cc/browsish/bvs_fonts.h"

#include <memory>
#include <string_view>
#include <vector>

#include "third_party/skia/include/core/SkFontArguments.h"
#include "third_party/skia/include/core/SkStream.h"
#include "third_party/skia/include/core/SkString.h"
#include "third_party/skia/include/core/SkTypeface.h"

namespace browsish {

uint64_t EnsureFontSent(BvsClient& client, SkTypeface* typeface) {
  if (!typeface) return 0;
  uint64_t font_id =
      0xF000000000000000ULL | (ProcessNamespace28() << 32) |
      static_cast<uint64_t>(typeface->uniqueID());
  if (client.HasFont(font_id)) {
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

  client.SendDefineFont(
      font_id, static_cast<uint32_t>(ttc_index),
      std::string_view(family.c_str(), family.size()), axes, data.data(),
      data.size());
  return font_id;
}

}  // namespace browsish
