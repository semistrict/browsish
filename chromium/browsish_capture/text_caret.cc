#ifdef __clang__
#pragma clang diagnostic ignored "-Wunsafe-buffer-usage"
#endif

#include "cc/browsish/text_caret.h"

#include <memory>
#include <utility>

#include "cc/browsish/bvs_fonts.h"

namespace browsish {

namespace {

std::shared_ptr<BvsClient> EnabledClient(int layer_tree_id) {
  auto client = BvsClient::ForTree(layer_tree_id);
  return client && client->IsEnabled() ? client : nullptr;
}

uint64_t AlphabetId(uint64_t font_id, float size) {
  ByteWriter key(12);
  key.U64(font_id);
  key.F32(size);
  return HashBytes64(key.data().data(), key.data().size());
}

}  // namespace

bool IsCaptured(int layer_tree_id) {
  return EnabledClient(layer_tree_id) != nullptr;
}

uint64_t EnsureAlphabetSent(
    int layer_tree_id,
    SkTypeface* typeface,
    float size,
    base::FunctionRef<std::vector<AlphabetGlyphData>()> glyphs) {
  auto client = EnabledClient(layer_tree_id);
  if (!client) return 0;
  const uint64_t font_id = EnsureFontSent(*client, typeface);
  if (font_id == 0) return 0;
  const uint64_t alphabet_id = AlphabetId(font_id, size);
  if (!client->HasAlphabet(alphabet_id)) {
    client->SendDefineAlphabet(alphabet_id, font_id, size, glyphs());
  }
  return alphabet_id;
}

void CommitTextCaret(int layer_tree_id,
                     int source_frame_number,
                     std::optional<TextCaretData> caret) {
  if (auto client = EnabledClient(layer_tree_id)) {
    client->CommitTextCaret(source_frame_number, std::move(caret));
  }
}

}  // namespace browsish
