#pragma once

namespace cc {
class LayerTreeImpl;
}

namespace browsish {

// Captures the active cc::LayerTreeImpl into BVS v1 frames over BROWSISH_SOCKET.
// Fast no-op when BROWSISH_SOCKET is not set.
void CaptureActiveTree(const cc::LayerTreeImpl& tree);

}  // namespace browsish
