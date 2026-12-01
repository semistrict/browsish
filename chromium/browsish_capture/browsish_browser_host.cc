#ifdef __clang__
#pragma clang diagnostic ignored "-Wunsafe-buffer-usage"
#endif

#include "headless/lib/browser/browsish_browser_host.h"

#include <utility>

#include "base/command_line.h"
#include "base/containers/span.h"
#include "base/files/file_path.h"
#include "base/functional/bind.h"
#include "base/logging.h"
#include "content/public/browser/browsish_cursor_hook.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/devtools_agent_host_client.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "headless/lib/browser/headless_web_contents_impl.h"
#include "headless/public/headless_browser.h"
#include "headless/public/headless_browser_context.h"
#include "headless/public/headless_web_contents.h"
#include "ui/base/cursor/mojom/cursor_type.mojom-shared.h"
#include "ui/gfx/geometry/rect.h"
#include "url/gurl.h"

namespace headless {

namespace {

uint8_t MapChromiumCursorToBvs(int raw_type) {
  using ui::mojom::CursorType;
  switch (static_cast<CursorType>(raw_type)) {
    case CursorType::kHand:
      return 1;  // pointer
    case CursorType::kIBeam:
      return 2;  // text
    case CursorType::kGrab:
      return 3;  // grab
    case CursorType::kGrabbing:
      return 4;  // grabbing
    case CursorType::kNotAllowed:
    case CursorType::kNoDrop:
    case CursorType::kDndNone:
      return 5;  // not-allowed
    case CursorType::kEastResize:
    case CursorType::kWestResize:
    case CursorType::kEastWestResize:
    case CursorType::kColumnResize:
    case CursorType::kEastWestNoResize:
      return 6;  // ew-resize
    case CursorType::kNorthResize:
    case CursorType::kSouthResize:
    case CursorType::kNorthSouthResize:
    case CursorType::kRowResize:
    case CursorType::kNorthSouthNoResize:
      return 7;  // ns-resize
    case CursorType::kNorthEastResize:
    case CursorType::kSouthWestResize:
    case CursorType::kNorthEastSouthWestResize:
    case CursorType::kNorthEastSouthWestNoResize:
      return 8;  // nesw-resize
    case CursorType::kNorthWestResize:
    case CursorType::kSouthEastResize:
    case CursorType::kNorthWestSouthEastResize:
    case CursorType::kNorthWestSouthEastNoResize:
      return 9;  // nwse-resize
    case CursorType::kMove:
    case CursorType::kDndMove:
    case CursorType::kMiddlePanning:
    case CursorType::kEastPanning:
    case CursorType::kNorthPanning:
    case CursorType::kNorthEastPanning:
    case CursorType::kNorthWestPanning:
    case CursorType::kSouthPanning:
    case CursorType::kSouthEastPanning:
    case CursorType::kSouthWestPanning:
    case CursorType::kWestPanning:
    case CursorType::kMiddlePanningVertical:
    case CursorType::kMiddlePanningHorizontal:
      return 10;  // move
    case CursorType::kCross:
      return 11;  // crosshair
    case CursorType::kWait:
      return 12;  // wait
    case CursorType::kProgress:
      return 13;  // progress
    case CursorType::kHelp:
      return 14;  // help
    case CursorType::kZoomIn:
      return 15;  // zoom-in
    case CursorType::kZoomOut:
      return 16;  // zoom-out
    case CursorType::kCopy:
    case CursorType::kDndCopy:
      return 17;  // copy
    case CursorType::kAlias:
    case CursorType::kDndLink:
      return 18;  // alias
    case CursorType::kCell:
      return 19;  // cell
    case CursorType::kVerticalText:
      return 20;  // vertical-text
    case CursorType::kContextMenu:
      return 21;  // context-menu
    case CursorType::kNone:
      return 22;  // none
    default:
      return 0;  // default
  }
}

}  // namespace

class BrowsishBrowserHost::TabDevToolsClient final
    : public content::DevToolsAgentHostClient {
 public:
  TabDevToolsClient(BrowsishBrowserHost* host, uint64_t tab_id)
      : host_(host), tab_id_(tab_id) {}

  void DispatchProtocolMessage(content::DevToolsAgentHost* agent_host,
                               base::span<const uint8_t> message) override {
    host_->OnDevToolsMessage(tab_id_, message.data(), message.size());
  }

  void AgentHostClosed(content::DevToolsAgentHost* agent_host) override {
    host_->OnDevToolsClosed(tab_id_);
  }

  bool IsTrusted() override { return true; }
  bool AllowUnsafeOperations() override { return true; }
  bool MayAttachToURL(const GURL& url, bool is_webui) override { return true; }

 private:
  raw_ptr<BrowsishBrowserHost> host_;
  uint64_t tab_id_;
};

BrowsishBrowserHost::TabEntry::TabEntry() = default;
BrowsishBrowserHost::TabEntry::~TabEntry() = default;
BrowsishBrowserHost::TabEntry::TabEntry(TabEntry&&) = default;
BrowsishBrowserHost::TabEntry& BrowsishBrowserHost::TabEntry::operator=(
    TabEntry&&) = default;

BrowsishBrowserHost& BrowsishBrowserHost::Get() {
  static auto* instance = new BrowsishBrowserHost();
  return *instance;
}

BrowsishBrowserHost::BrowsishBrowserHost() = default;
BrowsishBrowserHost::~BrowsishBrowserHost() = default;

void BrowsishBrowserHost::SetRustCallbacks(
    const BrowsishRustCallbacks& callbacks) {
  rust_callbacks_ = callbacks;
}

void BrowsishBrowserHost::Initialize(HeadlessBrowser* browser) {
  browser_ = browser;
  main_task_runner_ = browser_->BrowserMainThread();

  HeadlessBrowserContext::CreateParams ctx_params;
  // Block orphaned popups; Page.windowOpen opens real tabs in TabPool instead.
  ctx_params.block_new_web_contents = true;
  const auto* cmd = base::CommandLine::ForCurrentProcess();
  if (cmd->HasSwitch("user-data-dir")) {
    base::FilePath dir = cmd->GetSwitchValuePath("user-data-dir");
    if (!dir.empty()) {
      ctx_params.user_data_dir = dir;
      ctx_params.incognito_mode = false;
    }
  }
  browser_context_ = browser_->CreateBrowserContext(std::move(ctx_params));
  CHECK(browser_context_);
  browser_->SetDefaultBrowserContext(browser_context_);
  content::SetBrowsishCursorCallback(
      &BrowsishBrowserHost::OnCursorChangedStatic);
}

BrowsishHostCallbacks BrowsishBrowserHost::MakeHostCallbacks() {
  BrowsishHostCallbacks cbs{};
  cbs.open_tab = [](uint64_t tab_id, const char* url, size_t url_len,
                    uint32_t width, uint32_t height) {
    std::string url_str(url ? url : "", url ? url_len : 0);
    BrowsishBrowserHost::Get().OpenTab(tab_id, std::move(url_str), width,
                                       height);
  };
  cbs.close_tab = [](uint64_t tab_id) {
    BrowsishBrowserHost::Get().CloseTab(tab_id);
  };
  cbs.send_cdp = [](uint64_t tab_id, const char* json, size_t json_len) {
    if (!json || json_len == 0) return;
    BrowsishBrowserHost::Get().SendCdp(tab_id, std::string(json, json_len));
  };
  cbs.shutdown_browser = []() {
    BrowsishBrowserHost::Get().RequestShutdown();
  };
  return cbs;
}

void BrowsishBrowserHost::BindBvsSink(
    content::RenderFrameHost* rfh,
    mojo::PendingReceiver<mojom::BrowsishBvsSink> receiver) {
  if (!rfh) return;
  content::WebContents* wc = content::WebContents::FromRenderFrameHost(rfh);
  if (!wc) return;

  auto it = wc_to_tab_id_.find(wc);
  if (it == wc_to_tab_id_.end()) {
    return;
  }
  bvs_receivers_.Add(this, std::move(receiver), it->second);
}

void BrowsishBrowserHost::OpenTab(uint64_t tab_id,
                                  std::string url,
                                  uint32_t width,
                                  uint32_t height) {
  if (!main_task_runner_) return;
  main_task_runner_->PostTask(
      FROM_HERE,
      base::BindOnce(&BrowsishBrowserHost::OpenTabOnUIThread,
                     base::Unretained(this), tab_id, std::move(url), width,
                     height));
}

void BrowsishBrowserHost::CloseTab(uint64_t tab_id) {
  if (!main_task_runner_) return;
  main_task_runner_->PostTask(
      FROM_HERE, base::BindOnce(&BrowsishBrowserHost::CloseTabOnUIThread,
                                base::Unretained(this), tab_id));
}

void BrowsishBrowserHost::SendCdp(uint64_t tab_id, std::string json) {
  if (!main_task_runner_) return;
  main_task_runner_->PostTask(
      FROM_HERE,
      base::BindOnce(&BrowsishBrowserHost::SendCdpOnUIThread,
                     base::Unretained(this), tab_id, std::move(json)));
}

void BrowsishBrowserHost::RequestShutdown() {
  if (!main_task_runner_) return;
  main_task_runner_->PostTask(
      FROM_HERE, base::BindOnce(&BrowsishBrowserHost::ShutdownOnUIThread,
                                base::Unretained(this)));
}

void BrowsishBrowserHost::OpenTabOnUIThread(uint64_t tab_id,
                                            std::string url,
                                            uint32_t width,
                                            uint32_t height) {
  if (!browser_context_) return;

  // Create the WebContents without navigating first so we can register its
  // `wc -> tab_id` mapping and attach our in-process DevTools client BEFORE
  // any renderer binds `BrowsishBvsSink` or navigation events fire.
  HeadlessWebContents::CreateParams params(browser_context_);
  params.initial_url = std::nullopt;
  params.window_bounds = gfx::Rect(0, 0, static_cast<int>(width),
                                   static_cast<int>(height));

  HeadlessWebContents* hwc = browser_context_->CreateWebContents(params);
  if (!hwc) {
    LOG(ERROR) << "browsish: CreateWebContents failed for tab " << tab_id;
    if (rust_callbacks_.on_tab_closed) {
      rust_callbacks_.on_tab_closed(tab_id);
    }
    return;
  }

  HeadlessWebContentsImpl* hwc_impl = HeadlessWebContentsImpl::From(hwc);
  content::WebContents* wc = hwc_impl->web_contents();

  TabEntry entry;
  entry.headless_wc = hwc;
  entry.web_contents = wc;
  entry.devtools_client = std::make_unique<TabDevToolsClient>(this, tab_id);
  entry.agent_host = content::DevToolsAgentHost::GetOrCreateFor(wc);
  entry.agent_host->AttachClient(entry.devtools_client.get());

  wc_to_tab_id_[wc] = tab_id;
  tabs_.emplace(tab_id, std::move(entry));

  GURL gurl(url.empty() ? "about:blank" : url);
  if (!gurl.is_valid()) {
    gurl = GURL("about:blank");
  }
  hwc_impl->OpenURL(gurl);
}

void BrowsishBrowserHost::CloseTabOnUIThread(uint64_t tab_id) {
  auto it = tabs_.find(tab_id);
  if (it == tabs_.end()) return;

  TabEntry entry = std::move(it->second);
  tabs_.erase(it);

  if (entry.web_contents) {
    wc_to_tab_id_.erase(entry.web_contents.get());
    entry.web_contents = nullptr;
  }
  if (entry.agent_host && entry.devtools_client) {
    entry.agent_host->DetachClient(entry.devtools_client.get());
  }
  entry.agent_host.reset();
  entry.devtools_client.reset();
  if (entry.headless_wc) {
    entry.headless_wc.ExtractAsDangling()->Close();
  }
}

void BrowsishBrowserHost::SendCdpOnUIThread(uint64_t tab_id, std::string json) {
  auto it = tabs_.find(tab_id);
  if (it == tabs_.end()) return;
  TabEntry& entry = it->second;
  if (!entry.agent_host || !entry.devtools_client) return;
  entry.agent_host->DispatchProtocolMessage(entry.devtools_client.get(),
                                            base::as_byte_span(json));
}

void BrowsishBrowserHost::ShutdownOnUIThread() {
  std::vector<uint64_t> ids;
  ids.reserve(tabs_.size());
  for (const auto& kv : tabs_) {
    ids.push_back(kv.first);
  }
  for (uint64_t id : ids) {
    CloseTabOnUIThread(id);
  }
  bvs_receivers_.Clear();
  if (browser_context_) {
    browser_context_.ExtractAsDangling()->Close();
  }
  if (browser_) {
    browser_.ExtractAsDangling()->Shutdown();
  }
}

void BrowsishBrowserHost::OnDevToolsMessage(uint64_t tab_id,
                                            const uint8_t* data,
                                            size_t len) {
  if (rust_callbacks_.on_cdp_message && data && len > 0) {
    rust_callbacks_.on_cdp_message(tab_id, reinterpret_cast<const char*>(data),
                                   len);
  }
}

void BrowsishBrowserHost::OnDevToolsClosed(uint64_t tab_id) {
  auto it = tabs_.find(tab_id);
  if (it != tabs_.end()) {
    if (it->second.web_contents) {
      wc_to_tab_id_.erase(it->second.web_contents.get());
      it->second.web_contents = nullptr;
    }
    it->second.headless_wc = nullptr;
    tabs_.erase(it);
  }
  if (rust_callbacks_.on_tab_closed) {
    rust_callbacks_.on_tab_closed(tab_id);
  }
}

void BrowsishBrowserHost::OnCursorChangedStatic(content::WebContents* wc,
                                                int cursor_type) {
  BrowsishBrowserHost::Get().OnCursorChanged(wc, cursor_type);
}

void BrowsishBrowserHost::OnCursorChanged(content::WebContents* wc,
                                          int cursor_type) {
  if (!wc || !rust_callbacks_.on_bvs_envelope) return;
  auto it = wc_to_tab_id_.find(wc);
  if (it == wc_to_tab_id_.end()) return;
  const uint64_t tab_id = it->second;
  const uint8_t bvs_cursor = MapChromiumCursorToBvs(cursor_type);
  auto tab_it = tabs_.find(tab_id);
  if (tab_it != tabs_.end()) {
    if (tab_it->second.last_cursor == bvs_cursor) {
      return;
    }
    tab_it->second.last_cursor = bvs_cursor;
  }
  // Internal 11-byte BVS envelope (msg_type = 0x7E: native cursor update).
  const uint8_t env[11] = {
      0x56, 0x42,        // magic 0x4256 LE
      1,                 // version 1
      0x7E,              // internal native cursor update
      0, 0,              // flags, reserved
      1, 0, 0, 0,        // payload_len = 1 LE
      bvs_cursor,        // CursorKind u8
  };
  rust_callbacks_.on_bvs_envelope(tab_id, env, sizeof(env));
}

void BrowsishBrowserHost::SendEnvelope(mojo_base::BigBuffer envelope) {
  if (!rust_callbacks_.on_bvs_envelope || envelope.size() == 0) {
    return;
  }
  const uint64_t tab_id = bvs_receivers_.current_context();
  rust_callbacks_.on_bvs_envelope(tab_id, envelope.data(), envelope.size());
}

}  // namespace headless
