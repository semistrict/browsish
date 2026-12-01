#ifdef __clang__
#pragma clang diagnostic ignored "-Wunsafe-buffer-usage"
#endif

#include "headless/lib/renderer/browsish_renderer_bridge.h"

#include <cstdint>
#include <mutex>
#include <unordered_map>

#include "base/command_line.h"
#include "base/containers/span.h"
#include "base/task/thread_pool.h"
#include "cc/browsish/bvs_writer.h"
#include "cc/trees/layer_tree_host.h"
#include "content/public/renderer/render_frame.h"
#include "content/public/renderer/render_frame_observer.h"
#include "headless/lib/common/browsish_bvs.mojom.h"
#include "mojo/public/cpp/base/big_buffer.h"
#include "mojo/public/cpp/bindings/pending_remote.h"
#include "mojo/public/cpp/bindings/shared_remote.h"
#include "third_party/blink/public/platform/browser_interface_broker_proxy.h"
#include "third_party/blink/public/web/web_frame_widget.h"
#include "third_party/blink/public/web/web_local_frame.h"

namespace headless {

namespace {

using BvsSinkRemote = mojo::SharedRemote<mojom::BrowsishBvsSink>;

std::mutex& SinkMapMutex() {
  static auto* mu = new std::mutex();
  return *mu;
}

std::unordered_map<int, BvsSinkRemote>& SinkMap() {
  static auto* map = new std::unordered_map<int, BvsSinkRemote>();
  return *map;
}

scoped_refptr<base::SequencedTaskRunner>& MojoTaskRunner() {
  static auto* runner = new scoped_refptr<base::SequencedTaskRunner>(
      base::ThreadPool::CreateSequencedTaskRunner(
          {base::TaskPriority::USER_BLOCKING}));
  return *runner;
}

class BrowsishFrameLifetimeObserver final : public content::RenderFrameObserver {
 public:
  BrowsishFrameLifetimeObserver(content::RenderFrame* render_frame,
                                int layer_tree_id)
      : content::RenderFrameObserver(render_frame),
        layer_tree_id_(layer_tree_id) {}

  void OnDestruct() override {
    {
      std::lock_guard<std::mutex> lock(SinkMapMutex());
      SinkMap().erase(layer_tree_id_);
    }
    browsish::ResetTreeState(layer_tree_id_);
    delete this;
  }

 private:
  int layer_tree_id_;
};

}  // namespace

void BrowsishRendererBridge::AttachToFrame(content::RenderFrame* render_frame) {
  if (!base::CommandLine::ForCurrentProcess()->HasSwitch("browsish-inproc")) {
    return;
  }

  static std::once_flag init_flag;
  std::call_once(init_flag, []() {
    browsish::SetEnvelopeCallback(&BrowsishRendererBridge::OnBvsEnvelope);
  });

  if (!render_frame) {
    return;
  }

  blink::WebLocalFrame* web_frame = render_frame->GetWebFrame();
  if (!web_frame || web_frame->LocalRoot() != web_frame) {
    return;
  }

  blink::WebFrameWidget* widget = web_frame->FrameWidget();
  if (!widget) return;

  cc::LayerTreeHost* lth = widget->LayerTreeHost();
  if (!lth) return;

  const int layer_tree_id = lth->GetId();
  if (layer_tree_id <= 0) return;

  mojo::PendingRemote<mojom::BrowsishBvsSink> pending_remote;
  render_frame->GetBrowserInterfaceBroker().GetInterface(
      pending_remote.InitWithNewPipeAndPassReceiver());

  BvsSinkRemote shared_remote(std::move(pending_remote), MojoTaskRunner());
  {
    std::lock_guard<std::mutex> lock(SinkMapMutex());
    SinkMap()[layer_tree_id] = std::move(shared_remote);
  }
  browsish::ResetTreeState(layer_tree_id);

  // Owned by RenderFrameObserver::OnDestruct().
  new BrowsishFrameLifetimeObserver(render_frame, layer_tree_id);
}

void BrowsishRendererBridge::OnBvsEnvelope(int layer_tree_id,
                                           const uint8_t* data,
                                           size_t len) {
  if (!data || len == 0) return;

  BvsSinkRemote remote;
  {
    std::lock_guard<std::mutex> lock(SinkMapMutex());
    auto& map = SinkMap();
    auto it = map.find(layer_tree_id);
    if (it == map.end() && layer_tree_id == 0 && !map.empty()) {
      // Fallback for layer-tree-agnostic producers (e.g. VideoFrameSubmitter).
      it = map.begin();
    }
    if (it == map.end()) {
      return;
    }
    remote = it->second;
  }

  if (remote.is_bound()) {
    mojo_base::BigBuffer buf(base::span<const uint8_t>(data, len));
    remote->SendEnvelope(std::move(buf));
  }
}

}  // namespace headless
