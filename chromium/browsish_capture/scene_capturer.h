#pragma once

namespace cc {
class LayerTreeImpl;
}

namespace browsish {

// Captures the active cc::LayerTreeImpl into BVS v1 frames over either the
// registered Mojo EnvelopeCallback (in-process sandboxed mode) or BROWSISH_SOCKET.
// Fast no-op when neither is configured.
void CaptureActiveTree(const cc::LayerTreeImpl& tree, int layer_tree_id = 0);

// The same for a frame that changes nothing on screen, and is not drawn: only if the page has
// handled a key press or a click since the last scene, for the viewer to learn that it did nothing.
void CaptureUndamagedTree(const cc::LayerTreeImpl& tree, int layer_tree_id);

}  // namespace browsish
