#pragma once

#include <cstdint>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <unordered_map>
#include <vector>

#include "base/functional/callback_helpers.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/task/single_thread_task_runner.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/browser/browsish/browsish_extensions_host.h"
#include "chrome/browser/notifications/notification_display_service.h"
#include "chrome/browser/notifications/notification_handler.h"
#include "chrome/browser/ui/browser_window/public/browser_collection_observer.h"
#include "chrome/browser/ui/browser_window/public/profile_browser_collection.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "content/public/browser/frame_tree_node_id.h"
#include "content/public/browser/global_routing_id.h"
#include "headless/lib/common/browsish_bvs.mojom.h"
#include "headless/lib/common/browsish_ffi.h"
#include "mojo/public/cpp/bindings/associated_receiver_set.h"
#include "mojo/public/cpp/bindings/pending_associated_receiver.h"
#include "mojo/public/cpp/bindings/pending_receiver.h"
#include "mojo/public/cpp/bindings/pending_remote.h"
#include "mojo/public/cpp/bindings/receiver_set.h"
#include "mojo/public/cpp/bindings/remote_set.h"

class BrowserWindowInterface;
class Profile;
class ScopedKeepAlive;
class ScopedProfileKeepAlive;

namespace base {
class DictValue;
}  // namespace base

namespace content {
class DevToolsAgentHost;
class RenderFrameHost;
class URLLoaderRequestInterceptor;
class WebContents;
}  // namespace content

namespace message_center {
class NotificationDelegate;
}  // namespace message_center

namespace browsish {

class BrowsishSessionSeeder;
class InspectorSession;
struct SeedResult;

// Full-Chrome (`//chrome --headless=new`) browser-process host for Browsish.
//
// Owns:
//  - Real Chrome Profile + headless Browser window + TabStripModel tabs
//  - Browsish targets: tabs Browsish opens, plus Chrome-created surfaces it
//    adopts (tabs opened by pages or extensions, extension popups, side
//    panels, offscreen documents), each with an in-process DevTools client
//    and Mojo `headless.mojom.BrowsishBvsSink` receivers
//  - PermissionRequestManager observers (interactive permission prompt API)
//  - NotificationDisplayService observer (live Web Notifications API + actions)
//  - HostContentSettingsMap permission policy queries/updates
//  - BrowsishExtensionsHost (extension developer tooling)
class BrowsishChromeHost final
    : public headless::mojom::BrowsishFrame,
      public headless::mojom::BrowsishBvsSink,
      public NotificationDisplayService::Observer,
      public TabStripModelObserver,
      public BrowserCollectionObserver,
      public BrowsishExtensionsHost::Delegate {
 public:
  static BrowsishChromeHost& Get();

  // Called early in ChromeMain before ContentMain when Browsish in-process
  // mode is active; stores the original CLI arguments for Rust clap.
  void SetRustArgs(std::vector<std::string> args);
  bool IsEnabled() const { return enabled_; }

  // Called early in ChromeMain, before ContentMain, in Browsish mode. Points
  // Chrome's machine policy directory at the policy the Browsish bundle ships
  // (`<bundle>/policies`, or `$BROWSISH_POLICY_DIR`), so every instance, on
  // any profile, runs with it (e.g. its force-installed extensions) without
  // writing to /etc. Linux only; elsewhere Chrome's own policy sources apply.
  static void UseBundledPolicy();

  // Called from ChromeBrowserMainExtraPartsBrowsish::PostProfileInit once the
  // initial non-OTR Profile is ready.
  void Initialize(Profile* profile);

  // Called from ChromeBrowserMainExtraPartsBrowsish::PostMainMessageLoopRun.
  void Shutdown();

  // Called from ChromeContentBrowserClient whenever a sandboxed renderer
  // creates a local root frame (main frame, OOPIF, or extension view).
  void BindFrame(
      content::RenderFrameHost* rfh,
      mojo::PendingAssociatedReceiver<headless::mojom::BrowsishFrame> receiver);

  // Called from ChromeContentBrowserClient::WillCreateURLLoaderRequestInterceptors
  // to serve a synthetic empty HTML document for in-flight session handoffs.
  std::unique_ptr<content::URLLoaderRequestInterceptor>
  MaybeCreateSeedInterceptor(content::FrameTreeNodeId frame_tree_node_id);

  // Thread-safe entrypoints invoked by the embedded Rust server thread.
  void OpenTab(uint64_t tab_id,
               std::string url,
               uint32_t width,
               uint32_t height);
  void CloseTab(uint64_t tab_id);
  void SendCdp(uint64_t tab_id, std::string json);
  void SendInspector(uint64_t inspector_id, std::string json);
  void SendHostCmd(std::string json);
  void RequestShutdown();

  // NotificationDisplayService::Observer:
  void OnNotificationDisplayed(
      const message_center::Notification& notification,
      const NotificationCommon::Metadata* const metadata) override;
  void OnNotificationClosed(const std::string& notification_id) override;
  void OnNotificationDisplayServiceDestroyed(
      NotificationDisplayService* service) override;

  // TabStripModelObserver:
  void OnTabStripModelChanged(
      TabStripModel* tab_strip_model,
      const TabStripModelChange& change,
      const TabStripSelectionChange& selection) override;

  // BrowserCollectionObserver:
  void OnBrowserCreated(BrowserWindowInterface* browser) override;
  void OnBrowserClosed(BrowserWindowInterface* browser) override;

  // BrowsishExtensionsHost::Delegate:
  void EmitHostEvent(const base::DictValue& dict) override;
  void ReplyHostCmd(const std::string& req_id, base::DictValue dict) override;
  void ReplyHostError(const std::string& req_id,
                      const std::string& error) override;
  void AdoptWebContents(content::WebContents* web_contents,
                        TargetKind kind,
                        const std::string& extension_id,
                        bool activate) override;
  std::optional<uint64_t> TargetIdForWebContents(
      content::WebContents* web_contents) override;
  content::WebContents* WebContentsForTarget(
      std::optional<uint64_t> tab_id) override;
  BrowserWindowInterface* ActivateTab(
      content::WebContents* web_contents) override;

 private:
  // AdoptWebContents, recording the tab a page opened the target from.
  void AdoptTarget(content::WebContents* web_contents,
                   TargetKind kind,
                   const std::string& extension_id,
                   bool activate,
                   std::optional<uint64_t> opener_tab_id);

  class TabDevToolsClient;
  class TabPermissionObserver;
  class TargetContentsObserver;
  class ProfileDownloadObserver;

  struct TabEntry {
    TabEntry();
    ~TabEntry();
    TabEntry(TabEntry&&);
    TabEntry& operator=(TabEntry&&);

    raw_ptr<content::WebContents> web_contents = nullptr;
    TargetKind kind = TargetKind::kTab;
    std::string extension_id;
    // False for adopted targets until Rust has created their session.
    bool attached = false;
    scoped_refptr<content::DevToolsAgentHost> agent_host;
    std::unique_ptr<TabDevToolsClient> devtools_client;
    std::unique_ptr<TabPermissionObserver> perm_observer;
    std::unique_ptr<TargetContentsObserver> contents_observer;
    uint8_t last_cursor = 0;
    // Held while a tab link watches the tab (`keep_tab_visible`).
    base::ScopedClosureRunner visible_hold;
  };

  // A BvsSink bind from a frame whose WebContents is not (yet) an attached
  // target. Mojo queues the frame's envelopes until the receiver is bound.
  struct PendingBvsReceiver {
    PendingBvsReceiver();
    ~PendingBvsReceiver();
    PendingBvsReceiver(PendingBvsReceiver&&);
    PendingBvsReceiver& operator=(PendingBvsReceiver&&);

    base::WeakPtr<content::WebContents> web_contents;
    content::GlobalRenderFrameHostId frame_id;
    mojo::PendingReceiver<headless::mojom::BrowsishBvsSink> receiver;
    base::TimeTicks created;
  };

  struct ActiveNotification {
    ActiveNotification();
    ~ActiveNotification();
    ActiveNotification(const ActiveNotification&);
    ActiveNotification& operator=(const ActiveNotification&);

    std::string id;
    GURL origin;
    NotificationHandler::Type type = NotificationHandler::Type::WEB_PERSISTENT;
  };

  BrowsishChromeHost();
  ~BrowsishChromeHost() override;

  BrowsishHostCallbacks MakeHostCallbacks();

  BrowserWindowInterface* EnsureBrowser(uint32_t width, uint32_t height);
  BrowserWindowInterface* EnsureBrowserForContext(const std::string& context,
                                                  uint32_t width,
                                                  uint32_t height,
                                                  Profile** out_profile);

  static void OnCursorChangedStatic(content::WebContents* wc, int cursor_type);
  void OnCursorChanged(content::WebContents* wc, int cursor_type);

  void OpenTabOnUIThread(uint64_t tab_id,
                         std::string url,
                         uint32_t width,
                         uint32_t height);
  void CloseTabOnUIThread(uint64_t tab_id);
  void SendCdpOnUIThread(uint64_t tab_id, std::string json);
  void SendInspectorOnUIThread(uint64_t inspector_id, std::string json);
  void SendHostCmdOnUIThread(std::string json);
  void ShutdownOnUIThread();

  void OnDevToolsMessage(uint64_t tab_id, const uint8_t* data, size_t len);
  void OnDevToolsClosed(uint64_t tab_id);
  void OnTargetContentsDestroyed(uint64_t tab_id);
  void OnTargetConsoleMessage(content::RenderFrameHost* frame,
                              blink::mojom::ConsoleMessageLevel level,
                              const std::u16string& message,
                              int32_t line,
                              const std::u16string& source);
  void ForgetTarget(uint64_t tab_id);

  // Attaches DevTools, permission prompts and BVS capture to a target.
  void AttachTarget(uint64_t tab_id);
  void BindPendingBvsReceivers(content::WebContents* web_contents,
                               uint64_t tab_id);
  void PrunePendingBvsReceivers();
  void ObserveBrowser(BrowserWindowInterface* browser);

  // Prompt / permission / notification command handlers (UI thread).
  void HandleAttachTarget(const std::string& req_id,
                          const base::DictValue& cmd);
  void HandleOpenInspector(const std::string& req_id,
                           const base::DictValue& cmd);
  void HandleResolvePrompt(const std::string& req_id,
                           const base::DictValue& cmd);
  void HandleNotificationAction(const std::string& req_id,
                                const base::DictValue& cmd);
  void HandleListPermissions(const std::string& req_id,
                             const base::DictValue& cmd);
  void HandleSetPermission(const std::string& req_id,
                           const base::DictValue& cmd);
  void HandleSetTabSiteLock(const std::string& req_id,
                            const base::DictValue& cmd);
  void HandleOwnerNavigate(const std::string& req_id,
                           const base::DictValue& cmd);
  void HandleOwnerNavAction(const std::string& req_id,
                            const base::DictValue& cmd);
  void HandleSeedSession(const std::string& req_id,
                         const base::DictValue& cmd);
  void OnSeedSessionComplete(std::string req_id,
                             uint64_t tab_id,
                             GURL target_url,
                             uint32_t width,
                             uint32_t height,
                             bool replace_entry,
                             SeedResult result);

  // headless::mojom::BrowsishFrame:
  void BindBvsSink(
      mojo::PendingReceiver<headless::mojom::BrowsishBvsSink> receiver) override;

  // headless::mojom::BrowsishBvsSink:
  void SendEnvelope(mojo_base::BigBuffer envelope) override;
  void RegisterMediaControl(
      mojo::PendingRemote<headless::mojom::BrowsishMediaControl> control)
      override;

  void HandleMediaHints(const std::string& req_id, const base::DictValue& cmd);

  bool enabled_ = false;
  bool initialized_ = false;
  std::vector<std::string> rust_args_;
  std::vector<const char*> rust_argv_;

  raw_ptr<Profile> profile_ = nullptr;
  raw_ptr<BrowserWindowInterface> browser_ = nullptr;
  raw_ptr<NotificationDisplayService> notification_service_ = nullptr;
  std::unique_ptr<ScopedKeepAlive> keep_alive_;
  std::unique_ptr<ScopedProfileKeepAlive> profile_keep_alive_;
  scoped_refptr<base::SingleThreadTaskRunner> main_task_runner_;
  BrowsishRustCallbacks rust_callbacks_{};
  std::unique_ptr<BrowsishExtensionsHost> extensions_host_;
  std::unique_ptr<BrowsishSessionSeeder> session_seeder_;
  std::unique_ptr<ProfileDownloadObserver> download_observer_;
  std::unordered_map<std::string, raw_ptr<Profile>> isolated_profiles_;
  std::unordered_map<std::string, raw_ptr<BrowserWindowInterface>>
      isolated_browsers_;

  uint64_t next_prompt_seq_ = 1;
  // Ids for Chrome-created targets; disjoint from the ids Rust allocates.
  uint64_t next_adopted_tab_id_ = uint64_t{1} << 30;
  std::unordered_map<uint64_t, TabEntry> tabs_;
  std::unordered_map<content::WebContents*, uint64_t> wc_to_tab_id_;
  std::unordered_map<uint64_t, std::unique_ptr<InspectorSession>> inspectors_;
  std::unordered_map<std::string, uint64_t> prompt_id_to_tab_id_;
  std::unordered_map<std::string, ActiveNotification> active_notifications_;
  std::vector<PendingBvsReceiver> pending_bvs_receivers_;
  base::RepeatingTimer pending_bvs_prune_timer_;
  std::vector<raw_ptr<BrowserWindowInterface>> observed_browsers_;
  base::ScopedObservation<ProfileBrowserCollection, BrowserCollectionObserver>
      browser_collection_observation_{this};
  mojo::AssociatedReceiverSet<headless::mojom::BrowsishFrame,
                              content::GlobalRenderFrameHostId>
      frame_receivers_;
  mojo::ReceiverSet<headless::mojom::BrowsishBvsSink, uint64_t> bvs_receivers_;
  mojo::RemoteSet<headless::mojom::BrowsishMediaControl> media_controls_;
  uint32_t last_media_target_kbps_ = 0;
  uint8_t last_media_supported_codecs_ = 0x0F;
};

}  // namespace browsish
