#include "third_party/blink/renderer/core/editing/browsish_text_caret.h"

#include <optional>
#include <utility>
#include <vector>

#include "base/numerics/safe_conversions.h"
#include "cc/browsish/text_caret.h"
#include "cc/trees/layer_tree_host.h"
#include "third_party/blink/public/common/input/web_input_event.h"
#include "third_party/blink/renderer/core/css/properties/longhands.h"
#include "third_party/blink/renderer/core/dom/document.h"
#include "third_party/blink/renderer/core/dom/dom_node_ids.h"
#include "third_party/blink/renderer/core/editing/frame_selection.h"
#include "third_party/blink/renderer/core/editing/ime/input_method_controller.h"
#include "third_party/blink/renderer/core/editing/local_caret_rect.h"
#include "third_party/blink/renderer/core/editing/position_with_affinity.h"
#include "third_party/blink/renderer/core/editing/selection_template.h"
#include "third_party/blink/renderer/core/frame/local_frame.h"
#include "third_party/blink/renderer/core/html/forms/text_control_element.h"
#include "third_party/blink/renderer/core/html/forms/text_control_inner_elements.h"
#include "third_party/blink/renderer/core/layout/inline/inline_caret_position.h"
#include "third_party/blink/renderer/core/layout/layout_box.h"
#include "third_party/blink/renderer/core/layout/map_coordinates_flags.h"
#include "third_party/blink/renderer/core/style/computed_style.h"
#include "third_party/blink/renderer/platform/fonts/font.h"
#include "third_party/blink/renderer/platform/fonts/simple_font_data.h"
#include "ui/gfx/geometry/transform.h"

namespace blink {

namespace {

constexpr UChar kFirstCharacter = ' ';
constexpr UChar kLastCharacter = '~';

// The field a typed letter would be appended to, or null: the caret must be at the end of the
// text, with nothing selected or being composed.
TextControlElement* FieldAppendedTo(LocalFrame& frame) {
  if (!frame.Selection().SelectionHasFocus() ||
      frame.GetInputMethodController().HasComposition()) {
    return nullptr;
  }
  const SelectionInDomTree& selection =
      frame.Selection().GetSelectionInDomTree();
  if (!selection.IsCaret()) return nullptr;
  TextControlElement* field =
      EnclosingTextControl(selection.Anchor().ComputeContainerNode());
  if (!field || field->IsDisabledOrReadOnly()) return nullptr;

  const unsigned length = field->InnerEditorValue().length();
  if (field->selectionStart() != length || field->selectionEnd() != length) {
    return nullptr;
  }
  return field;
}

// Whether a letter put after the text leaves the rest where it is and looks as it does in the
// font. Text shown as dots does not, and what was typed there must not show either.
bool AppendsPlainly(const ComputedStyle& style) {
  if (!style.IsHorizontalWritingMode() || !style.IsLeftToRightDirection() ||
      style.TextSecurity() != ETextSecurity::kNone ||
      style.TextTransform() != ETextTransform::kNone) {
    return false;
  }
  switch (style.GetTextAlign()) {
    case ETextAlign::kLeft:
    case ETextAlign::kStart:
    case ETextAlign::kWebkitLeft:
    case ETextAlign::kJustify:
      break;
    default:
      return false;
  }
  const FontDescription& description = style.GetFontDescription();
  return description.VariantCaps() == FontDescription::kCapsNormal &&
         !description.FeatureSettings() && description.WordSpacing() == 0;
}

// How far right of `caret` the text before it ends: Blink puts the caret half its width before that
// and on a whole pixel.
LayoutUnit CaretToTextEnd(const PositionWithAffinity& position,
                          const LocalCaretRect& caret) {
  if (!IsA<Text>(position.GetPosition().ComputeContainerNode())) {
    return LayoutUnit();
  }
  const InlineCaretPosition at = ComputeInlineCaretPosition(position);
  if (at.IsNull() ||
      at.position_type != InlineCaretPositionType::kAtTextOffset ||
      at.cursor.Current().IsLineBreak()) {
    return LayoutUnit();
  }
  return at.cursor.Current().OffsetInContainerFragment().left +
         at.cursor.CaretInlinePositionForOffset(*at.text_offset) -
         caret.rect.X();
}

// How far down from `caret` the line of the first letter will be. In an empty `editor` Blink puts
// the caret in the middle of the line (LocalCaretRectForEmptyElement), and text half a pixel above
// that when it does not fit evenly (CalculateLeadingSpace).
LayoutUnit CaretToTextLine(const LayoutBox& editor,
                           const LocalCaretRect& caret) {
  if (caret.layout_object != &editor) return LayoutUnit();
  const LayoutUnit above =
      (editor.Style().ComputedLineHeightAsFixed() - caret.rect.Height()) / 2;
  return LayoutUnit(above.Floor()) - above;
}

SkColor ColorOf(const ComputedStyle& style, const Longhand& property) {
  return style.VisitedDependentColor(property).toSkColor4f().toSkColor();
}

std::vector<browsish::AlphabetGlyphData> AlphabetOf(const SimpleFontData& font,
                                                    float to_css) {
  std::vector<browsish::AlphabetGlyphData> glyphs;
  for (UChar c = kFirstCharacter; c <= kLastCharacter; ++c) {
    if (const Glyph glyph = font.GlyphForCharacter(c)) {
      glyphs.push_back({c, glyph, font.WidthForGlyph(glyph) * to_css});
    }
  }
  return glyphs;
}

std::optional<browsish::TextCaretData> TextCaretOf(
    LocalFrame& frame,
    const cc::LayerTreeHost& host) {
  if (frame.GetDocument()->Lifecycle().GetState() <
          DocumentLifecycle::kPrePaintClean ||
      host.page_scale_factor() != 1.0f || host.device_scale_factor() <= 0.0f) {
    return std::nullopt;
  }
  TextControlElement* field = FieldAppendedTo(frame);
  if (!field || !field->InnerEditorElement()) return std::nullopt;
  const LayoutBox* editor = field->InnerEditorElement()->GetLayoutBox();
  if (!editor || !AppendsPlainly(editor->Style())) return std::nullopt;
  const ComputedStyle& style = editor->Style();

  const SimpleFontData* font = style.GetFont()->PrimaryFont();
  if (!font) return std::nullopt;
  const FontPlatformData& face = font->PlatformData();
  if (!face.Typeface() || face.SyntheticBold() || face.SyntheticItalic()) {
    return std::nullopt;
  }

  const SelectionInDomTree& selection =
      frame.Selection().GetSelectionInDomTree();
  const PositionWithAffinity position(selection.Anchor(), selection.Affinity());
  const LocalCaretRect local = LocalCaretRectOfPosition(position);
  if (!local.layout_object) return std::nullopt;
  constexpr MapCoordinatesFlags kToViewport = {
      MapCoordinatesMode::kTraverseDocumentBoundaries};
  if (!local.layout_object->LocalToAbsoluteTransform(kToViewport)
           .IsIdentityOrTranslation()) {
    return std::nullopt;
  }
  const PhysicalOffset box = local.layout_object->LocalToAbsolutePoint(
      PhysicalOffset(), kToViewport);
  const LayoutUnit text_end =
      box.left + local.rect.X() + CaretToTextEnd(position, local);
  // Lines of text are painted on whole pixels (ComputePhysicalBoxGeometry), and so are carets.
  const LayoutUnit line_top(
      (box.top + local.rect.Y() + CaretToTextLine(*editor, local)).Round());
  PhysicalRect clip = editor->PhysicalContentBoxRect();
  if (!editor->MapToVisualRectInAncestorSpace(nullptr, clip)) {
    return std::nullopt;
  }

  // Blink lays out in device pixels.
  const float to_css = 1.0f / host.device_scale_factor();
  const uint64_t alphabet_id = browsish::EnsureAlphabetSent(
      host.GetId(), face.Typeface(), face.size() * to_css,
      [&] { return AlphabetOf(*font, to_css); });
  if (alphabet_id == 0) return std::nullopt;

  browsish::TextCaretData data;
  data.field_id = static_cast<uint32_t>(DOMNodeIds::IdForNode(field));
  data.length = field->InnerEditorValue().length();
  if (const int max_length = field->maxLength(); max_length >= 0) {
    data.room = base::saturated_cast<uint32_t>(int64_t{max_length} - data.length);
  }
  data.left = box.left.ToFloat() * to_css;
  data.x = text_end.ToFloat() * to_css;
  data.baseline =
      (line_top.ToFloat() + font->GetFontMetrics().Ascent()) * to_css;
  data.top = line_top.ToFloat() * to_css;
  data.bottom = (line_top + local.rect.Height()).ToFloat() * to_css;
  data.clip = {clip.X().ToFloat() * to_css, clip.Y().ToFloat() * to_css,
               clip.Right().ToFloat() * to_css,
               clip.Bottom().ToFloat() * to_css};
  data.color = ColorOf(style, GetCSSPropertyWebkitTextFillColor());
  data.caret_color = ColorOf(style, GetCSSPropertyCaretColor());
  data.letter_spacing = style.GetFontDescription().LetterSpacing() * to_css;
  data.alphabet_id = alphabet_id;
  return data;
}

}  // namespace

bool BrowsishLastPress::WillHandle(const WebInputEvent& event) {
  switch (event.GetType()) {
    case WebInputEvent::Type::kKeyDown:
    case WebInputEvent::Type::kRawKeyDown:
    case WebInputEvent::Type::kMouseDown:
      time_ = base::Time::Now() - (base::TimeTicks::Now() - event.TimeStamp());
      return true;
    default:
      return false;
  }
}

void CommitBrowsishTextCaret(LocalFrame* focused_frame,
                             const BrowsishLastPress& last_press,
                             const cc::LayerTreeHost& host) {
  if (!browsish::IsCaptured(host.GetId())) return;
  const uint64_t pressed_at =
      last_press.time().is_null()
          ? 0
          : static_cast<uint64_t>(
                (last_press.time() - base::Time::UnixEpoch()).InMicroseconds());
  std::optional<browsish::TextCaretData> caret;
  if (focused_frame) caret = TextCaretOf(*focused_frame, host);
  if (caret) caret->last_press = pressed_at;
  browsish::CommitTextCaret(
      host.GetId(), {.source_frame_number = host.SourceFrameNumber(),
                     .last_press = pressed_at,
                     .caret = std::move(caret)});
}

}  // namespace blink
