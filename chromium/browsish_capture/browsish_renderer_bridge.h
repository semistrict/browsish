#pragma once

#include <cstddef>
#include <cstdint>

namespace content {
class RenderFrame;
}

namespace headless {

// Runs in sandboxed Chromium renderer processes when `--browsish-inproc` is
// present. Binds a per-main-frame Mojo `BrowsishBvsSink` keyed by the frame's
// `cc::LayerTreeHost::GetId()` and forwards BVS v1 envelopes from the
// compositor thread (`cc::LayerTreeHostImpl`) straight to the browser process.
class BrowsishRendererBridge {
 public:
  static void AttachToFrame(content::RenderFrame* render_frame);

 private:
  static void OnBvsEnvelope(int layer_tree_id,
                            const uint8_t* data,
                            size_t len);
};

}  // namespace headless
