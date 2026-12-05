#pragma once

#include <cstdint>
#include <map>
#include <memory>
#include <optional>
#include <string>

#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/timer/timer.h"
#include "chrome/browser/extensions/error_console/error_console.h"
#include "chrome/browser/extensions/extension_action_dispatcher.h"
#include "chrome/browser/extensions/extension_install_prompt.h"
#include "content/public/browser/context_menu_params.h"
#include "content/public/browser/service_worker_context_observer.h"
#include "extensions/browser/extension_host_registry.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/browser/extension_registry_observer.h"
#include "extensions/browser/load_error_reporter.h"
#include "third_party/blink/public/mojom/devtools/console_message.mojom-shared.h"
#include "url/origin.h"

class BrowserWindowInterface;
class Profile;
class RenderViewContextMenu;

namespace base {
class DictValue;
}  // namespace base

namespace content {
class ServiceWorkerContext;
class WebContents;
}  // namespace content

namespace browsish {

// What kind of Chrome surface a Browsish target (tab id) represents.
enum class TargetKind {
  kTab,
  kExtensionPopup,
  kExtensionSidePanel,
  kOffscreenDocument,
};

const char* TargetKindName(TargetKind kind);

// Extension developer tooling for Browsish: load/reload unpacked extensions,
// real toolbar action invocation, pinning, keyboard commands, context menu
// items, site access, side panels, install/permission prompts, service worker
// lifecycle, and console/error streaming.
//
// Every browser-level interaction goes through the same Chrome code path a
// real user gesture takes (ExtensionsContainer, ToolbarActionsModel,
// ContextMenuMatcher, FocusManager accelerators, SitePermissionsHelper,
// ExtensionInstallPrompt), so permissions such as activeTab are granted
// exactly as for a real user.
class BrowsishExtensionsHost final
    : public extensions::ExtensionHostRegistry::Observer,
      public extensions::ExtensionActionDispatcher::Observer,
      public extensions::ErrorConsole::Observer,
      public extensions::LoadErrorReporter::Observer,
      public extensions::ExtensionRegistryObserver,
      public content::ServiceWorkerContextObserver {
 public:
  // Implemented by BrowsishChromeHost.
  class Delegate {
   public:
    virtual ~Delegate() = default;
    virtual void EmitHostEvent(const base::DictValue& event) = 0;
    virtual void ReplyHostCmd(const std::string& req_id,
                              base::DictValue reply) = 0;
    virtual void ReplyHostError(const std::string& req_id,
                                const std::string& error) = 0;
    // Adopts a Chrome-created WebContents as a Browsish target (idempotent).
    virtual void AdoptWebContents(content::WebContents* web_contents,
                                  TargetKind kind,
                                  const std::string& extension_id,
                                  bool activate) = 0;
    // Returns the Browsish target id of `web_contents`, if it is a target.
    virtual std::optional<uint64_t> TargetIdForWebContents(
        content::WebContents* web_contents) = 0;
    // Returns the WebContents for Browsish target `tab_id`, or the browser's
    // active tab when `tab_id` is absent.
    virtual content::WebContents* WebContentsForTarget(
        std::optional<uint64_t> tab_id) = 0;
    // Makes `web_contents` the active tab of its browser window and returns
    // that window (nullptr when `web_contents` is not a tab).
    virtual BrowserWindowInterface* ActivateTab(
        content::WebContents* web_contents) = 0;
  };

  BrowsishExtensionsHost(Profile* profile, Delegate* delegate);
  BrowsishExtensionsHost(const BrowsishExtensionsHost&) = delete;
  BrowsishExtensionsHost& operator=(const BrowsishExtensionsHost&) = delete;
  ~BrowsishExtensionsHost() override;

  // Dispatches an extension host command. Returns false if `cmd` is not an
  // extension command.
  bool HandleCommand(const std::string& cmd,
                     const std::string& req_id,
                     const base::DictValue& args);

  // Resolves a pending extension install/permission prompt. Returns false if
  // `prompt_id` is not an extension prompt.
  bool ResolvePrompt(const std::string& req_id,
                     const std::string& prompt_id,
                     const std::string& action);

  // Records a console message from an extension page (popup, side panel,
  // options or other extension tab, offscreen document) in a Browsish target.
  void OnExtensionPageConsoleMessage(const url::Origin& origin,
                                     blink::mojom::ConsoleMessageLevel level,
                                     const std::u16string& message,
                                     int32_t line,
                                     const std::u16string& source);

  // Serializes one extension (state as seen from `web_contents`'s tab).
  base::DictValue SerializeExtension(const extensions::Extension& extension,
                                     bool enabled,
                                     content::WebContents* web_contents);

  // extensions::ExtensionHostRegistry::Observer:
  void OnExtensionHostRenderProcessReady(
      content::BrowserContext* browser_context,
      extensions::ExtensionHost* host) override;
  void OnExtensionHostDocumentElementAvailable(
      content::BrowserContext* browser_context,
      extensions::ExtensionHost* host) override;
  void OnExtensionHostRegistryShutdown(
      extensions::ExtensionHostRegistry* registry) override;

  // extensions::ExtensionActionDispatcher::Observer:
  void OnExtensionActionUpdated(
      extensions::ExtensionAction* extension_action,
      content::WebContents* web_contents,
      content::BrowserContext* browser_context) override;
  void OnShuttingDown() override;

  // extensions::ErrorConsole::Observer:
  void OnErrorAdded(const extensions::ExtensionError* error) override;
  void OnErrorConsoleDestroyed() override;

  // extensions::LoadErrorReporter::Observer:
  void OnLoadFailure(content::BrowserContext* browser_context,
                     const base::FilePath& extension_path,
                     const std::u16string& error) override;

  // extensions::ExtensionRegistryObserver:
  void OnExtensionLoaded(content::BrowserContext* browser_context,
                         const extensions::Extension* extension) override;
  void OnExtensionUnloaded(content::BrowserContext* browser_context,
                           const extensions::Extension* extension,
                           extensions::UnloadedExtensionReason reason) override;

  // content::ServiceWorkerContextObserver:
  void OnVersionStartedRunning(
      int64_t version_id,
      const content::ServiceWorkerRunningInfo& running_info) override;
  void OnVersionStoppedRunning(int64_t version_id) override;
  void OnErrorReported(int64_t version_id,
                       const GURL& scope,
                       const ErrorInfo& info) override;
  void OnReportConsoleMessage(int64_t version_id,
                              const GURL& scope,
                              const content::ConsoleMessage& message) override;
  void OnDestruct(content::ServiceWorkerContext* context) override;

 private:
  // A load/reload waiting for the extension to (re)load or fail.
  struct PendingLoad {
    std::string req_id;
    base::FilePath path;
    std::string extension_id;  // Known for reloads.
  };

  // An extension install/permission dialog awaiting a Browsish decision.
  struct PendingPrompt {
    PendingPrompt();
    ~PendingPrompt();
    PendingPrompt(PendingPrompt&&);
    PendingPrompt& operator=(PendingPrompt&&);

    ExtensionInstallPrompt::DoneCallback done;
    std::unique_ptr<extensions::InstallPromptData> data;
  };

  // A context-menu request waiting for the real renderer context menu.
  struct PendingContextMenu {
    std::string req_id;
    uint64_t tab_id = 0;
    std::string extension_id;  // Optional filter.
    std::string execute_item_id;  // Optional item to click.
  };

  void HandleListExtensions(const std::string& req_id,
                            const base::DictValue& args);
  void HandleInstallCrx(const std::string& req_id,
                        const base::DictValue& args);
  void HandleSetEnabled(const std::string& req_id,
                        const base::DictValue& args);
  void HandleUninstall(const std::string& req_id, const base::DictValue& args);
  void HandleLoadUnpacked(const std::string& req_id,
                          const base::DictValue& args);
  void HandleReload(const std::string& req_id, const base::DictValue& args);
  void HandleGetExtension(const std::string& req_id,
                          const base::DictValue& args);
  void HandleClickAction(const std::string& req_id,
                         const base::DictValue& args);
  void HandleClosePopup(const std::string& req_id,
                        const base::DictValue& args);
  void HandleSetPinned(const std::string& req_id, const base::DictValue& args);
  void HandleRunCommand(const std::string& req_id,
                        const base::DictValue& args);
  void HandleContextMenu(const std::string& req_id,
                         const base::DictValue& args);
  void HandleSetSiteAccess(const std::string& req_id,
                           const base::DictValue& args);
  void HandleToggleSidePanel(const std::string& req_id,
                             const base::DictValue& args);
  void HandleOpenOptions(const std::string& req_id,
                         const base::DictValue& args);
  void HandleServiceWorker(const std::string& req_id,
                           const base::DictValue& args);
  void HandleListSurfaces(const std::string& req_id,
                          const base::DictValue& args);

  const extensions::Extension* FindEnabled(const std::string& id) const;
  const extensions::Extension* FindAny(const std::string& id) const;
  content::ServiceWorkerContext* service_worker_context() const;
  bool IsServiceWorkerRunning(const extensions::Extension& extension) const;
  void MaybeAdoptHost(extensions::ExtensionHost* host);
  void ExpirePendingLoad(const std::string& req_id);
  void FinishPendingLoad(const base::FilePath& path,
                         const extensions::Extension* extension,
                         const std::string& error);
  void EmitLog(const std::string& extension_id,
               const std::string& source,
               const std::string& level,
               const std::string& message,
               const std::string& url,
               int line,
               int column);
  void EmitServiceWorkerState(const std::string& extension_id,
                              const std::string& state,
                              int64_t version_id);

  // Install prompt override (see ExtensionInstallPrompt patch).
  void ShowInstallPrompt(
      std::unique_ptr<ExtensionInstallPromptShowParams> show_params,
      ExtensionInstallPrompt::DoneCallback done_callback,
      std::unique_ptr<extensions::InstallPromptData> prompt);

  // Context menu capture (RenderViewContextMenu shown hook).
  void OnContextMenuShown(RenderViewContextMenu* menu);
  void OnContextMenuTimeout();
  void ReplyContextMenu(const PendingContextMenu& pending,
                        content::WebContents* web_contents,
                        content::RenderFrameHost* frame,
                        const content::ContextMenuParams& params,
                        bool is_action_menu);

  raw_ptr<Profile> profile_;
  raw_ptr<Delegate> delegate_;

  std::vector<PendingLoad> pending_loads_;
  std::map<std::string, PendingPrompt> pending_prompts_;
  uint64_t next_prompt_seq_ = 1;
  std::optional<PendingContextMenu> pending_context_menu_;
  base::OneShotTimer context_menu_timer_;

  // Running extension service workers: version id -> extension id.
  std::map<int64_t, std::string> running_workers_;

  base::ScopedObservation<extensions::ExtensionHostRegistry,
                          extensions::ExtensionHostRegistry::Observer>
      host_registry_observation_{this};
  base::ScopedObservation<extensions::ExtensionRegistry,
                          extensions::ExtensionRegistryObserver>
      registry_observation_{this};
  base::ScopedObservation<extensions::ErrorConsole,
                          extensions::ErrorConsole::Observer>
      error_console_observation_{this};
  base::ScopedObservation<extensions::LoadErrorReporter,
                          extensions::LoadErrorReporter::Observer>
      load_error_observation_{this};
  base::ScopedObservation<content::ServiceWorkerContext,
                          content::ServiceWorkerContextObserver>
      service_worker_observation_{this};
  bool observing_action_dispatcher_ = false;

  base::WeakPtrFactory<BrowsishExtensionsHost> weak_factory_{this};
};

}  // namespace browsish
