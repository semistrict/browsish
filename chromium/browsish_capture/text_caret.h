#pragma once

#include <cstdint>
#include <optional>
#include <vector>

#include "base/functional/function_ref.h"
#include "cc/browsish/bvs_writer.h"
#include "cc/cc_export.h"

class SkTypeface;

// What Blink says of the text field that has the focus, so that a viewer can draw the next
// letters before the page does (docs/PROTOCOL.md, "Typing ahead").

namespace browsish {

// Whether anyone is sent what the page of this layer tree shows.
CC_EXPORT bool IsCaptured(int layer_tree_id);

// Sends the glyphs of the characters a viewer may draw, in `typeface` at `size` CSS px, unless
// they were sent before: only then is `glyphs` called to list them. Returns the ID they go by,
// 0 if the typeface cannot be sent.
CC_EXPORT uint64_t EnsureAlphabetSent(
    int layer_tree_id,
    SkTypeface* typeface,
    float size,
    base::FunctionRef<std::vector<AlphabetGlyphData>()> glyphs);

// Says where the caret is in the frame that the main thread is committing, which the scene of
// that frame will carry. To be called for every frame, with nullopt when there is no caret that
// a viewer could type ahead of.
CC_EXPORT void CommitTextCaret(int layer_tree_id,
                               int source_frame_number,
                               std::optional<TextCaretData> caret);

}  // namespace browsish
