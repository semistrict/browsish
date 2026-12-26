#pragma once

#include <cstdint>
#include <memory>
#include <string>
#include <unordered_map>

#include "base/memory/raw_ptr.h"
#include "base/memory/scoped_refptr.h"
#include "base/task/single_thread_task_runner.h"
#include "content/public/browser/global_routing_id.h"
#include "headless/lib/common/browsish_bvs.mojom.h"
#include "headless/lib/common/browsish_ffi.h"
#include "headless/public/headless_export.h"
#include "mojo/public/cpp/bindings/associated_receiver_set.h"
#include "mojo/public/cpp/bindings/pending_associated_receiver.h"
#include "mojo/public/cpp/bindings/pending_receiver.h"
#include "mojo/public/cpp/bindings/pending_remote.h"
#include "mojo/public/cpp/bindings/receiver_set.h"
#include "mojo/public/cpp/bindings/remote_set.h"

namespace content {
class DevToolsAgentHost;
class RenderFrameHost;
class WebContents;
}  // namespace content

namespace headless {

class HeadlessBrowser;
class HeadlessBrowserContext;
class HeadlessWebContents;

// Browser-process coordinator for in-process `browsish`:
//  - Manages multiple HeadlessWebContents tabs inside a single HeadlessBrowser
//  - Attaches in-process DevToolsAgentHostClient per tab (no TCP/WS loopback)
//  - Receives sandbox-safe Mojo BrowsishBvsSink streams per RenderFrameHost
//  - Bridges events & commands across the thin C FFI to the embedded Rust server
class HEADLESS_EXPORT BrowsishBrowserHost final
    : public mojom::BrowsishFrame,
      public mojom::BrowsishBvsSink {
 public:
  static BrowsishBrowserHost& Get();

  void SetRustCallbacks(const BrowsishRustCallbacks& callbacks);
  void Initialize(HeadlessBrowser* browser);
  BrowsishHostCallbacks MakeHostCallbacks();

  // Called from HeadlessContentBrowserClient whenever a sandboxed renderer
  // creates a local root frame.
  void BindFrame(
      content::RenderFrameHost* rfh,
      mojo::PendingAssociatedReceiver<mojom::BrowsishFrame> receiver);

  // Thread-safe entrypoints invoked by the embedded Rust server thread.
  void OpenTab(uint64_t tab_id,
               std::string url,
               uint32_t width,
               uint32_t height);
  void CloseTab(uint64_t tab_id);
  void SendCdp(uint64_t tab_id, std::string json);
  void RequestShutdown();

 private:
  class TabDevToolsClient;
  class TabFaviconFetcher;
  struct TabEntry {
    TabEntry();
    ~TabEntry();
    TabEntry(TabEntry&&);
    TabEntry& operator=(TabEntry&&);

    raw_ptr<HeadlessWebContents> headless_wc = nullptr;
    raw_ptr<content::WebContents> web_contents = nullptr;
    scoped_refptr<content::DevToolsAgentHost> agent_host;
    std::unique_ptr<TabDevToolsClient> devtools_client;
    std::unique_ptr<TabFaviconFetcher> favicon_fetcher;
    uint8_t last_cursor = 0;
  };

  BrowsishBrowserHost();
  ~BrowsishBrowserHost() override;

  static void OnCursorChangedStatic(content::WebContents* wc, int cursor_type);
  void OnCursorChanged(content::WebContents* wc, int cursor_type);

  void OpenTabOnUIThread(uint64_t tab_id,
                         std::string url,
                         uint32_t width,
                         uint32_t height);
  void CloseTabOnUIThread(uint64_t tab_id);
  void SendCdpOnUIThread(uint64_t tab_id, std::string json);
  void ShutdownOnUIThread();
  void OnDevToolsMessage(uint64_t tab_id, const uint8_t* data, size_t len);
  void OnDevToolsClosed(uint64_t tab_id);
  // Relays a tab's favicon (a data: URL, or empty for none) to Rust.
  void EmitFavicon(uint64_t tab_id, const std::string& data_url);

  // mojom::BrowsishFrame:
  void BindBvsSink(
      mojo::PendingReceiver<mojom::BrowsishBvsSink> receiver) override;

  // mojom::BrowsishBvsSink:
  void SendEnvelope(mojo_base::BigBuffer envelope) override;
  void RegisterMediaControl(
      mojo::PendingRemote<mojom::BrowsishMediaControl> control) override;

  raw_ptr<HeadlessBrowser> browser_ = nullptr;
  raw_ptr<HeadlessBrowserContext> browser_context_ = nullptr;
  scoped_refptr<base::SingleThreadTaskRunner> main_task_runner_;
  BrowsishRustCallbacks rust_callbacks_{};

  std::unordered_map<uint64_t, TabEntry> tabs_;
  std::unordered_map<content::WebContents*, uint64_t> wc_to_tab_id_;
  mojo::AssociatedReceiverSet<mojom::BrowsishFrame,
                              content::GlobalRenderFrameHostId>
      frame_receivers_;
  mojo::ReceiverSet<mojom::BrowsishBvsSink, uint64_t> bvs_receivers_;
  mojo::RemoteSet<mojom::BrowsishMediaControl> media_controls_;
};

}  // namespace headless
