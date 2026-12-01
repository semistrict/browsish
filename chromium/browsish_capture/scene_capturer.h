#pragma once

namespace cc {
class LayerTreeImpl;
}

namespace browsish {

// Captures the active cc::LayerTreeImpl into BVS v1 frames over either the
// registered Mojo EnvelopeCallback (in-process sandboxed mode) or BROWSISH_SOCKET.
// Fast no-op when neither is configured.
void CaptureActiveTree(const cc::LayerTreeImpl& tree, int layer_tree_id = 0);

}  // namespace browsish
