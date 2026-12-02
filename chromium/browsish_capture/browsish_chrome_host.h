#pragma once

#include <cstdint>
#include <memory>
#include <string>
#include <unordered_map>
#include <vector>

#include "base/memory/raw_ptr.h"
#include "base/memory/scoped_refptr.h"
#include "base/task/single_thread_task_runner.h"
#include "chrome/browser/notifications/notification_display_service.h"
#include "headless/lib/common/browsish_bvs.mojom.h"
#include "headless/lib/common/browsish_ffi.h"
#include "mojo/public/cpp/bindings/pending_receiver.h"
#include "mojo/public/cpp/bindings/receiver_set.h"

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
class WebContents;
}  // namespace content

namespace message_center {
class NotificationDelegate;
}  // namespace message_center

namespace browsish {

// Full-Chrome (`//chrome --headless=new`) browser-process host for Browsish.
//
// Owns:
//  - Real Chrome Profile + headless Browser window + TabStripModel tabs
//  - In-process DevToolsAgentHostClient per tab (no TCP/WS loopback)
//  - Sandbox-safe Mojo `headless.mojom.BrowsishBvsSink` receivers per RFH
//  - PermissionRequestManager observers (interactive permission prompt API)
//  - NotificationDisplayService observer (live Web Notifications API + actions)
//  - HostContentSettingsMap permission policy queries/updates
//  - Chrome Extensions API (list, CRX/unpacked install, enable/disable,
//    uninstall, action trigger + popup URL)
class BrowsishChromeHost final
    : public headless::mojom::BrowsishBvsSink,
      public NotificationDisplayService::Observer {
 public:
  static BrowsishChromeHost& Get();

  // Called early in ChromeMain before ContentMain when Browsish in-process
  // mode is active; stores the original CLI arguments for Rust clap.
  void SetRustArgs(std::vector<std::string> args);
  bool IsEnabled() const { return enabled_; }

  // Called from ChromeBrowserMainExtraPartsBrowsish::PostProfileInit once the
  // initial non-OTR Profile is ready.
  void Initialize(Profile* profile);

  // Called from ChromeBrowserMainExtraPartsBrowsish::PostMainMessageLoopRun.
  void Shutdown();

  // Called from PopulateChromeFrameBinders whenever any sandboxed renderer
  // frame (main frame, OOPIF, or extension popup) binds BrowsishBvsSink.
  void BindBvsSink(
      content::RenderFrameHost* rfh,
      mojo::PendingReceiver<headless::mojom::BrowsishBvsSink> receiver);

  // Thread-safe entrypoints invoked by the embedded Rust server thread.
  void OpenTab(uint64_t tab_id,
               std::string url,
               uint32_t width,
               uint32_t height);
  void CloseTab(uint64_t tab_id);
  void SendCdp(uint64_t tab_id, std::string json);
  void SendHostCmd(std::string json);
  void RequestShutdown();

  // NotificationDisplayService::Observer:
  void OnNotificationDisplayed(
      const message_center::Notification& notification,
      const NotificationCommon::Metadata* const metadata) override;
  void OnNotificationClosed(const std::string& notification_id) override;
  void OnNotificationDisplayServiceDestroyed(
      NotificationDisplayService* service) override;

 private:
  class TabDevToolsClient;
  class TabPermissionObserver;

  struct TabEntry {
    TabEntry();
    ~TabEntry();
    TabEntry(TabEntry&&);
    TabEntry& operator=(TabEntry&&);

    raw_ptr<content::WebContents> web_contents = nullptr;
    scoped_refptr<content::DevToolsAgentHost> agent_host;
    std::unique_ptr<TabDevToolsClient> devtools_client;
    std::unique_ptr<TabPermissionObserver> perm_observer;
    uint8_t last_cursor = 0;
  };

  struct ActiveNotification {
    ActiveNotification();
    ~ActiveNotification();
    ActiveNotification(ActiveNotification&&);
    ActiveNotification& operator=(ActiveNotification&&);

    std::string id;
    std::string origin;
    std::string title;
    std::string body;
    scoped_refptr<message_center::NotificationDelegate> delegate;
  };

  BrowsishChromeHost();
  ~BrowsishChromeHost() override;

  BrowsishHostCallbacks MakeHostCallbacks();
  void EmitHostEvent(const base::DictValue& dict);
  void ReplyHostCmd(const std::string& req_id, base::DictValue dict);
  void ReplyHostError(const std::string& req_id, const std::string& error);

  BrowserWindowInterface* EnsureBrowser(uint32_t width, uint32_t height);

  static void OnCursorChangedStatic(content::WebContents* wc, int cursor_type);
  void OnCursorChanged(content::WebContents* wc, int cursor_type);

  void OpenTabOnUIThread(uint64_t tab_id,
                         std::string url,
                         uint32_t width,
                         uint32_t height);
  void CloseTabOnUIThread(uint64_t tab_id);
  void SendCdpOnUIThread(uint64_t tab_id, std::string json);
  void SendHostCmdOnUIThread(std::string json);
  void ShutdownOnUIThread();

  void OnDevToolsMessage(uint64_t tab_id, const uint8_t* data, size_t len);
  void OnDevToolsClosed(uint64_t tab_id);

  // Prompt / permission / notification / extension command handlers (UI thread).
  void HandleResolvePrompt(const std::string& req_id,
                           const base::DictValue& cmd);
  void HandleNotificationAction(const std::string& req_id,
                                const base::DictValue& cmd);
  void HandleListPermissions(const std::string& req_id,
                             const base::DictValue& cmd);
  void HandleSetPermission(const std::string& req_id,
                           const base::DictValue& cmd);
  void HandleListExtensions(const std::string& req_id,
                            const base::DictValue& cmd);
  void HandleInstallCrx(const std::string& req_id, const base::DictValue& cmd);
  void HandleInstallUnpacked(const std::string& req_id,
                             const base::DictValue& cmd);
  void HandleSetExtensionEnabled(const std::string& req_id,
                                 const base::DictValue& cmd);
  void HandleUninstallExtension(const std::string& req_id,
                                const base::DictValue& cmd);
  void HandleTriggerExtensionAction(const std::string& req_id,
                                    const base::DictValue& cmd);

  // headless::mojom::BrowsishBvsSink:
  void SendEnvelope(mojo_base::BigBuffer envelope) override;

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

  uint64_t next_prompt_seq_ = 1;
  std::unordered_map<uint64_t, TabEntry> tabs_;
  std::unordered_map<content::WebContents*, uint64_t> wc_to_tab_id_;
  std::unordered_map<std::string, uint64_t> prompt_id_to_tab_id_;
  std::unordered_map<std::string, ActiveNotification> active_notifications_;
  mojo::ReceiverSet<headless::mojom::BrowsishBvsSink, uint64_t> bvs_receivers_;
};

}  // namespace browsish
