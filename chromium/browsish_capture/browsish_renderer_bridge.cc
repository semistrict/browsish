#ifdef __clang__
#pragma clang diagnostic ignored "-Wunsafe-buffer-usage"
#endif

#include "headless/lib/renderer/browsish_renderer_bridge.h"

#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <unordered_map>

#include "base/command_line.h"
#include "base/containers/span.h"
#include "base/task/thread_pool.h"
#include "base/unguessable_token.h"
#include "cc/browsish/bvs_writer.h"
#include "cc/trees/layer_tree_host.h"
#include "content/public/renderer/render_frame.h"
#include "content/public/renderer/render_frame_observer.h"
#include "headless/lib/common/browsish_bvs.mojom.h"
#include "mojo/public/cpp/base/big_buffer.h"
#include "mojo/public/cpp/bindings/associated_remote.h"
#include "mojo/public/cpp/bindings/pending_remote.h"
#include "mojo/public/cpp/bindings/receiver_set.h"
#include "mojo/public/cpp/bindings/shared_remote.h"
#include "third_party/blink/public/common/associated_interfaces/associated_interface_provider.h"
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

class MediaControlReceiver final : public mojom::BrowsishMediaControl {
 public:
  static MediaControlReceiver& Get() {
    static auto* inst = new MediaControlReceiver();
    return *inst;
  }

  void BindOnMojoThread(
      mojo::PendingReceiver<mojom::BrowsishMediaControl> receiver) {
    receivers_.Add(this, std::move(receiver));
  }

  void UpdateMediaHints(uint32_t target_kbps,
                        uint8_t supported_codecs,
                        uint64_t request_keyframe_surface_id) override {
    browsish::SetTargetVideoBitrateKbps(target_kbps);
    if (supported_codecs != 0) {
      browsish::SetClientSupportedVideoCodecs(supported_codecs);
    }
    if (request_keyframe_surface_id != 0) {
      browsish::RequestVideoKeyframe(request_keyframe_surface_id);
    }
  }

 private:
  mojo::ReceiverSet<mojom::BrowsishMediaControl> receivers_;
};

class BrowsishFrameLifetimeObserver final : public content::RenderFrameObserver {
 public:
  BrowsishFrameLifetimeObserver(content::RenderFrame* render_frame,
                                const base::UnguessableToken& frame_token,
                                int owned_layer_tree_id)
      : content::RenderFrameObserver(render_frame),
        frame_token_(frame_token),
        owned_layer_tree_id_(owned_layer_tree_id) {}

  void OnDestruct() override {
    if (owned_layer_tree_id_ > 0) {
      {
        std::lock_guard<std::mutex> lock(SinkMapMutex());
        SinkMap().erase(owned_layer_tree_id_);
      }
      browsish::BvsClient::UnregisterTree(owned_layer_tree_id_);
    } else {
      browsish::UnregisterFrameOwner(frame_token_);
    }
    delete this;
  }

 private:
  const base::UnguessableToken frame_token_;
  const int owned_layer_tree_id_;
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
  if (!web_frame) {
    return;
  }

  blink::WebLocalFrame* local_root = web_frame->LocalRoot();
  blink::WebFrameWidget* widget = local_root->FrameWidget();
  if (!widget) return;

  cc::LayerTreeHost* lth = widget->LayerTreeHost();
  if (!lth) return;

  const int layer_tree_id = lth->GetId();
  if (layer_tree_id <= 0) return;

  const bool owns_tree = local_root == web_frame;
  if (owns_tree) {
    mojo::PendingRemote<mojom::BrowsishBvsSink> pending_remote;
    mojo::AssociatedRemote<mojom::BrowsishFrame> frame;
    render_frame->GetRemoteAssociatedInterfaces()->GetInterface(&frame);
    frame->BindBvsSink(pending_remote.InitWithNewPipeAndPassReceiver());

    BvsSinkRemote shared_remote(std::move(pending_remote), MojoTaskRunner());
    mojo::PendingRemote<mojom::BrowsishMediaControl> control_remote;
    auto control_receiver = control_remote.InitWithNewPipeAndPassReceiver();
    MojoTaskRunner()->PostTask(
        FROM_HERE,
        base::BindOnce(&MediaControlReceiver::BindOnMojoThread,
                       base::Unretained(&MediaControlReceiver::Get()),
                       std::move(control_receiver)));
    shared_remote->RegisterMediaControl(std::move(control_remote));
    {
      std::lock_guard<std::mutex> lock(SinkMapMutex());
      SinkMap()[layer_tree_id] = std::move(shared_remote);
    }
    browsish::BvsClient::RegisterTree(layer_tree_id);
  }

  const auto frame_token = web_frame->GetLocalFrameToken().value();
  browsish::RegisterFrameOwner(frame_token, layer_tree_id);
  // Owned by RenderFrameObserver::OnDestruct().
  new BrowsishFrameLifetimeObserver(render_frame, frame_token,
                                    owns_tree ? layer_tree_id : 0);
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
