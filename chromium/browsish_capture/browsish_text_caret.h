#ifndef THIRD_PARTY_BLINK_RENDERER_CORE_EDITING_BROWSISH_TEXT_CARET_H_
#define THIRD_PARTY_BLINK_RENDERER_CORE_EDITING_BROWSISH_TEXT_CARET_H_

#include "base/time/time.h"

namespace cc {
class LayerTreeHost;
}

namespace blink {

class LocalFrame;
class WebInputEvent;

// When the last key press or click that a widget has handled was made. It is by this that the
// server knows which of a viewer's a frame shows.
class BrowsishLastPress {
 public:
  // Whether `event`, which is about to be handled, is one. A frame must then be committed even if
  // it changes nothing: it is by the next scene that the viewer learns what the press did.
  bool WillHandle(const WebInputEvent& event);
  base::Time time() const { return time_; }

 private:
  base::Time time_;
};

// Says where the caret is in the frame that `host` is committing, for a viewer to draw the next
// letters before the page does. To be called for every frame of a main frame's widget, once its
// lifecycle is up to date. `focused_frame` is the widget's frame that has the focus, if any.
void CommitBrowsishTextCaret(LocalFrame* focused_frame,
                             const BrowsishLastPress& last_press,
                             const cc::LayerTreeHost& host);

}  // namespace blink

#endif  // THIRD_PARTY_BLINK_RENDERER_CORE_EDITING_BROWSISH_TEXT_CARET_H_
