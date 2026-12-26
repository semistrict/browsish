#ifdef __clang__
#pragma clang diagnostic ignored "-Wunsafe-buffer-usage"
#endif

#include "chrome/browser/browsish/browsish_chrome_host.h"
#include "chrome/browser/browsish/browsish_inspector_session.h"
#include "chrome/browser/browsish/browsish_session_seeder.h"
#include "chrome/browser/browsish/browsish_site_lock.h"
#include "chrome/browser/browsish/browsish_vault_extensions.h"

#include <algorithm>
#include <cstdlib>
#include <optional>
#include <set>
#include <utility>
#include <variant>

#include "base/command_line.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/base64.h"
#include "base/base_paths.h"
#include "base/files/file_path.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/logging.h"
#include "base/path_service.h"
#include "base/scoped_observation.h"
#include "base/strings/stringprintf.h"
#include "base/strings/utf_string_conversions.h"
#include "base/values.h"
#include "build/build_config.h"
#include "chrome/browser/content_settings/host_content_settings_map_factory.h"
#include "chrome/browser/lifetime/application_lifetime.h"
#include "chrome/browser/notifications/notification_common.h"
#include "chrome/browser/notifications/notification_display_service_factory.h"
#include "chrome/browser/notifications/notification_display_service_impl.h"
#include "chrome/browser/profiles/keep_alive/profile_keep_alive_types.h"
#include "chrome/browser/profiles/keep_alive/scoped_profile_keep_alive.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/create_browser_window.h"
#include "chrome/browser/ui/browser_window/public/profile_browser_collection.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/initial_webui/window_creation.h"
#include "chrome/common/chrome_paths.h"
#include "chrome/common/notifications/notification_operation.h"
#include "chrome/common/pref_names.h"
#include "components/content_settings/core/browser/host_content_settings_map.h"
#include "components/content_settings/core/common/content_settings.h"
#include "components/content_settings/core/common/content_settings_types.h"
#include "components/download/public/common/download_item.h"
#include "components/favicon/content/content_favicon_driver.h"
#include "components/favicon/core/favicon_driver_observer.h"
#include "components/keep_alive_registry/keep_alive_types.h"
#include "components/keep_alive_registry/scoped_keep_alive.h"
#include "components/permissions/permission_prompt.h"
#include "components/permissions/permission_request.h"
#include "components/permissions/permission_request_manager.h"
#include "components/permissions/permission_util.h"
#include "components/permissions/request_type.h"
#include "components/permissions/resolvers/permission_prompt_options.h"
#include "components/prefs/pref_service.h"
#include "components/tabs/public/tab_interface.h"
#include "ui/gfx/geometry/size.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/browsish_cursor_hook.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/devtools_agent_host_client.h"
#include "content/public/browser/download_manager.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/reload_type.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "extensions/browser/extension_host.h"
#include "extensions/browser/extension_host_registry.h"
#include "net/base/filename_util.h"
#include "ui/base/base_window.h"
#include "ui/base/cursor/mojom/cursor_type.mojom-shared.h"
#include "ui/base/page_transition_types.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/image/image.h"
#include "ui/message_center/public/cpp/notification.h"
#include "ui/message_center/public/cpp/notifier_id.h"
#include "url/gurl.h"

namespace browsish {

namespace {

uint8_t MapChromiumCursorToBvs(int raw_type) {
  using ui::mojom::CursorType;
  switch (static_cast<CursorType>(raw_type)) {
    case CursorType::kHand:
      return 1;
    case CursorType::kIBeam:
      return 2;
    case CursorType::kGrab:
      return 3;
    case CursorType::kGrabbing:
      return 4;
    case CursorType::kNotAllowed:
    case CursorType::kNoDrop:
    case CursorType::kDndNone:
      return 5;
    case CursorType::kEastResize:
    case CursorType::kWestResize:
    case CursorType::kEastWestResize:
    case CursorType::kColumnResize:
    case CursorType::kEastWestNoResize:
      return 6;
    case CursorType::kNorthResize:
    case CursorType::kSouthResize:
    case CursorType::kNorthSouthResize:
    case CursorType::kRowResize:
    case CursorType::kNorthSouthNoResize:
      return 7;
    case CursorType::kNorthEastResize:
    case CursorType::kSouthWestResize:
    case CursorType::kNorthEastSouthWestResize:
    case CursorType::kNorthEastSouthWestNoResize:
      return 8;
    case CursorType::kNorthWestResize:
    case CursorType::kSouthEastResize:
    case CursorType::kNorthWestSouthEastResize:
    case CursorType::kNorthWestSouthEastNoResize:
      return 9;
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
      return 10;
    case CursorType::kCross:
      return 11;
    case CursorType::kWait:
      return 12;
    case CursorType::kProgress:
      return 13;
    case CursorType::kHelp:
      return 14;
    case CursorType::kZoomIn:
      return 15;
    case CursorType::kZoomOut:
      return 16;
    case CursorType::kCopy:
    case CursorType::kDndCopy:
      return 17;
    case CursorType::kAlias:
    case CursorType::kDndLink:
      return 18;
    case CursorType::kCell:
      return 19;
    case CursorType::kVerticalText:
      return 20;
    case CursorType::kContextMenu:
      return 21;
    case CursorType::kNone:
      return 22;
    default:
      return 0;
  }
}

std::optional<ContentSettingsType> ParsePermissionName(
    const std::string& name) {
  if (name == "notifications") return ContentSettingsType::NOTIFICATIONS;
  if (name == "geolocation") return ContentSettingsType::GEOLOCATION;
  if (name == "microphone" || name == "mic")
    return ContentSettingsType::MEDIASTREAM_MIC;
  if (name == "camera") return ContentSettingsType::MEDIASTREAM_CAMERA;
  if (name == "clipboard" || name == "clipboard-read" ||
      name == "clipboard_read_write") {
    return ContentSettingsType::CLIPBOARD_READ_WRITE;
  }
  if (name == "popups") return ContentSettingsType::POPUPS;
  if (name == "sound") return ContentSettingsType::SOUND;
  if (name == "midi") return ContentSettingsType::MIDI_SYSEX;
  if (name == "sensors") return ContentSettingsType::SENSORS;
  if (name == "automatic-downloads")
    return ContentSettingsType::AUTOMATIC_DOWNLOADS;
  return std::nullopt;
}

const char* PermissionActionToState(permissions::PermissionAction action) {
  switch (action) {
    case permissions::PermissionAction::GRANTED:
    case permissions::PermissionAction::GRANTED_ONCE:
      return "accepted";
    case permissions::PermissionAction::DENIED:
      return "denied";
    case permissions::PermissionAction::DISMISSED:
    case permissions::PermissionAction::IGNORED:
    default:
      return "dismissed";
  }
}

const char* ContentSettingToString(ContentSetting setting) {
  switch (setting) {
    case CONTENT_SETTING_ALLOW:
      return "allow";
    case CONTENT_SETTING_BLOCK:
      return "block";
    case CONTENT_SETTING_ASK:
      return "ask";
    case CONTENT_SETTING_SESSION_ONLY:
      return "session_only";
    default:
      return "default";
  }
}

// Lightweight headless PermissionPrompt view so PermissionRequestManager
// succeeds cleanly in --headless=new without anchoring a native Views bubble,
// while TabPermissionObserver forwards the live prompt to Browsish UI / API.
class BrowsishPermissionPrompt final : public permissions::PermissionPrompt {
 public:
  bool UpdateAnchor() override { return true; }
  TabSwitchingBehavior GetTabSwitchingBehavior() override {
    return TabSwitchingBehavior::kKeepPromptAlive;
  }
  permissions::PermissionPromptDisposition GetPromptDisposition()
      const override {
    return permissions::PermissionPromptDisposition::ANCHORED_BUBBLE;
  }
  bool IsAskPrompt() const override { return true; }
  std::optional<gfx::Rect> GetViewBoundsInScreen() const override {
    return std::nullopt;
  }
  std::vector<permissions::ElementAnchoredBubbleVariant> GetPromptVariants()
      const override {
    return {};
  }
  std::optional<permissions::feature_params::PermissionElementPromptPosition>
  GetPromptPosition() const override {
    return std::nullopt;
  }
};

}  // namespace

class BrowsishChromeHost::TabDevToolsClient final
    : public content::DevToolsAgentHostClient {
 public:
  TabDevToolsClient(BrowsishChromeHost* host, uint64_t tab_id)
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
  // The user sees and types into their password manager through this session, so it
  // is not held to `IsVaultURL`. Agents and DevTools get an InspectorSession instead.
  bool MayAttachToURL(const GURL& url, bool is_webui) override { return true; }

 private:
  raw_ptr<BrowsishChromeHost> host_;
  uint64_t tab_id_;
};

class BrowsishChromeHost::TabPermissionObserver final
    : public permissions::PermissionRequestManager::Observer {
 public:
  TabPermissionObserver(BrowsishChromeHost* host,
                        uint64_t tab_id,
                        permissions::PermissionRequestManager* manager)
      : host_(host), tab_id_(tab_id), manager_(manager) {
    if (manager_) {
      manager_->AddObserver(this);
    }
  }

  ~TabPermissionObserver() override { Detach(); }

  void Detach() {
    if (manager_) {
      manager_->RemoveObserver(this);
      manager_ = nullptr;
    }
  }

  const std::string& current_prompt_id() const { return current_prompt_id_; }

  void OnPromptAdded() override {
    if (!manager_ || !manager_->IsRequestInProgress()) return;
    current_prompt_id_ =
        base::StringPrintf("perm-%llu",
                           static_cast<unsigned long long>(
                               host_->next_prompt_seq_++));
    host_->prompt_id_to_tab_id_[current_prompt_id_] = tab_id_;

    base::ListValue perms;
    base::ListValue messages;
    std::string origin = manager_->GetRequestingOrigin().spec();
    for (const auto& req : manager_->Requests()) {
      if (!req) continue;
      if (const char* key =
              permissions::PermissionKeyForRequestType(req->request_type())) {
        perms.Append(key);
      } else {
        perms.Append("unknown");
      }
      messages.Append(base::UTF16ToUTF8(req->GetMessageTextFragment()));
      if (origin.empty()) {
        origin = req->requesting_origin().spec();
      }
    }

    base::DictValue ev;
    ev.Set("event", "prompt.opened");
    ev.Set("prompt_id", current_prompt_id_);
    ev.Set("tab_id", static_cast<int>(tab_id_));
    ev.Set("kind", "permission");
    ev.Set("origin", origin);
    ev.Set("permissions", std::move(perms));
    ev.Set("messages", std::move(messages));
    host_->EmitHostEvent(ev);
  }

  void OnRequestDecided(permissions::PermissionAction action) override {
    if (current_prompt_id_.empty()) return;
    std::string pid = std::move(current_prompt_id_);
    current_prompt_id_.clear();
    host_->prompt_id_to_tab_id_.erase(pid);

    base::DictValue ev;
    ev.Set("event", "prompt.resolved");
    ev.Set("prompt_id", pid);
    ev.Set("tab_id", static_cast<int>(tab_id_));
    ev.Set("kind", "permission");
    ev.Set("state", PermissionActionToState(action));
    host_->EmitHostEvent(ev);
  }

  void OnRequestsFinalized() override {
    if (current_prompt_id_.empty()) return;
    std::string pid = std::move(current_prompt_id_);
    current_prompt_id_.clear();
    host_->prompt_id_to_tab_id_.erase(pid);

    base::DictValue ev;
    ev.Set("event", "prompt.resolved");
    ev.Set("prompt_id", pid);
    ev.Set("tab_id", static_cast<int>(tab_id_));
    ev.Set("kind", "permission");
    ev.Set("state", "dismissed");
    host_->EmitHostEvent(ev);
  }

  void OnPermissionRequestManagerDestructed() override {
    Detach();
  }

 private:
  raw_ptr<BrowsishChromeHost> host_;
  uint64_t tab_id_;
  raw_ptr<permissions::PermissionRequestManager> manager_;
  std::string current_prompt_id_;
};

// Forwards a target's destruction (e.g. a popup closing before Rust attached
// it), its console messages (extension page logs) and its favicon to the host.
//
// The favicon is the one Chrome's own FaviconDriver downloaded for the tab
// strip, so Browsish shows tab icons without ever requesting them itself.
class BrowsishChromeHost::TargetContentsObserver final
    : public content::WebContentsObserver,
      public favicon::FaviconDriverObserver {
 public:
  TargetContentsObserver(BrowsishChromeHost* host,
                         uint64_t tab_id,
                         content::WebContents* web_contents)
      : content::WebContentsObserver(web_contents),
        host_(host),
        tab_id_(tab_id) {
    if (auto* driver =
            favicon::ContentFaviconDriver::FromWebContents(web_contents)) {
      favicon_observation_.Observe(driver);
    }
  }

  void WebContentsDestroyed() override {
    favicon_observation_.Reset();
    host_->OnTargetContentsDestroyed(tab_id_);
  }

  // A new page has no icon until its own arrives.
  void PrimaryPageChanged(content::Page& page) override {
    if (favicon_observation_.IsObserving()) {
      EmitFavicon(std::string());
    }
  }

  void OnFaviconUpdated(favicon::FaviconDriver* favicon_driver,
                        NotificationIconType notification_icon_type,
                        const GURL& icon_url,
                        bool icon_url_changed,
                        const gfx::Image& image) override {
    if (notification_icon_type != NON_TOUCH_16_DIP || image.IsEmpty()) {
      return;
    }
    scoped_refptr<base::RefCountedMemory> png = image.As1xPNGBytes();
    if (!png || png->size() == 0) {
      return;
    }
    EmitFavicon("data:image/png;base64," + base::Base64Encode(*png));
  }

  void OnDidAddMessageToConsole(
      content::RenderFrameHost* source_frame,
      blink::mojom::ConsoleMessageLevel log_level,
      const std::u16string& message,
      int32_t line_no,
      const std::u16string& source_id,
      const std::optional<std::u16string>& untrusted_stack_trace) override {
    host_->OnTargetConsoleMessage(source_frame, log_level, message, line_no,
                                  source_id);
  }

 private:
  void EmitFavicon(const std::string& data_url) {
    base::DictValue ev;
    ev.Set("event", "tab.favicon");
    ev.Set("tab_id", static_cast<int>(tab_id_));
    ev.Set("data_url", data_url);
    host_->EmitHostEvent(ev);
  }

  raw_ptr<BrowsishChromeHost> host_;
  uint64_t tab_id_;
  base::ScopedObservation<favicon::FaviconDriver,
                          favicon::FaviconDriverObserver>
      favicon_observation_{this};
};

BrowsishChromeHost::TabEntry::TabEntry() = default;
BrowsishChromeHost::TabEntry::~TabEntry() = default;
BrowsishChromeHost::TabEntry::TabEntry(TabEntry&&) = default;
BrowsishChromeHost::TabEntry& BrowsishChromeHost::TabEntry::operator=(
    TabEntry&&) = default;

BrowsishChromeHost::PendingBvsReceiver::PendingBvsReceiver() = default;
BrowsishChromeHost::PendingBvsReceiver::~PendingBvsReceiver() = default;
BrowsishChromeHost::PendingBvsReceiver::PendingBvsReceiver(
    PendingBvsReceiver&&) = default;
BrowsishChromeHost::PendingBvsReceiver&
BrowsishChromeHost::PendingBvsReceiver::operator=(PendingBvsReceiver&&) =
    default;

BrowsishChromeHost::ActiveNotification::ActiveNotification() = default;
BrowsishChromeHost::ActiveNotification::~ActiveNotification() = default;
BrowsishChromeHost::ActiveNotification::ActiveNotification(
    const ActiveNotification&) = default;
BrowsishChromeHost::ActiveNotification&
BrowsishChromeHost::ActiveNotification::operator=(const ActiveNotification&) =
    default;

// Observes every download across the Chrome profile (including target=_blank,
// window.open(), background tabs, PDF viewer, extensions, and context menus)
// so Browsish forwards every completed file to the user's real browser.
class BrowsishChromeHost::ProfileDownloadObserver final
    : public content::DownloadManager::Observer,
      public download::DownloadItem::Observer {
 public:
  ProfileDownloadObserver(BrowsishChromeHost* host,
                          content::DownloadManager* manager)
      : host_(host), manager_(manager) {
    if (manager_) {
      manager_->AddObserver(this);
    }
  }

  ~ProfileDownloadObserver() override { DetachAll(); }

  void OnDownloadCreated(content::DownloadManager* manager,
                         download::DownloadItem* item) override {
    if (!item || item->IsTransient()) {
      return;
    }
    // Skip persisted downloads replayed from the History database on startup.
    if (item->GetState() != download::DownloadItem::IN_PROGRESS) {
      return;
    }
    if (observed_items_.insert(item).second) {
      item->AddObserver(this);
    }
  }

  void ManagerGoingDown(content::DownloadManager* manager) override {
    if (manager == manager_) {
      DetachAll();
    }
  }

  void OnDownloadUpdated(download::DownloadItem* item) override {
    if (!item) {
      return;
    }
    const auto state = item->GetState();
    if (state == download::DownloadItem::IN_PROGRESS) {
      return;
    }
    if (observed_items_.erase(item) > 0) {
      item->RemoveObserver(this);
    }
    if (state != download::DownloadItem::COMPLETE) {
      return;
    }
    const base::FilePath target_path = item->GetTargetFilePath();
    if (target_path.empty()) {
      return;
    }
    std::string filename = base::UTF16ToUTF8(net::GetSuggestedFilename(
        item->GetURL(), item->GetContentDisposition(), std::string(),
        item->GetSuggestedFilename(), item->GetMimeType(), "download"));
    if (filename.empty()) {
      const base::FilePath reported = item->GetFileNameToReportUser();
      if (!reported.empty()) {
        filename = reported.AsUTF8Unsafe();
      }
    }
    if (filename.empty()) {
      filename = "download.bin";
    }
    base::DictValue ev;
    ev.Set("event", "download.completed");
    ev.Set("guid", item->GetGuid());
    ev.Set("path", target_path.AsUTF8Unsafe());
    ev.Set("filename", filename);
    ev.Set("size_bytes", static_cast<double>(item->GetReceivedBytes()));
    host_->EmitHostEvent(ev);
  }

  void OnDownloadDestroyed(download::DownloadItem* item) override {
    observed_items_.erase(item);
  }

 private:
  void DetachAll() {
    for (download::DownloadItem* item : observed_items_) {
      item->RemoveObserver(this);
    }
    observed_items_.clear();
    if (manager_) {
      manager_->RemoveObserver(this);
      manager_ = nullptr;
    }
  }

  raw_ptr<BrowsishChromeHost> host_;
  raw_ptr<content::DownloadManager> manager_;
  std::set<raw_ptr<download::DownloadItem>> observed_items_;
};

BrowsishChromeHost& BrowsishChromeHost::Get() {
  static auto* instance = new BrowsishChromeHost();
  return *instance;
}

BrowsishChromeHost::BrowsishChromeHost() = default;
BrowsishChromeHost::~BrowsishChromeHost() = default;

void BrowsishChromeHost::SetRustArgs(std::vector<std::string> args) {
  enabled_ = true;
  rust_args_ = std::move(args);
  rust_argv_.clear();
  rust_argv_.reserve(rust_args_.size() + 1);
  for (const auto& s : rust_args_) {
    rust_argv_.push_back(s.c_str());
  }
  rust_argv_.push_back(nullptr);
}

// static
void BrowsishChromeHost::UseBundledPolicy() {
#if BUILDFLAG(IS_LINUX)
  // Chrome reads `<dir>/managed/*.json` and `<dir>/recommended/*.json` from
  // this directory (by default /etc/chromium/policies, which needs root).
  base::FilePath dir;
  const char* env = std::getenv("BROWSISH_POLICY_DIR");
  const bool explicit_dir = env && *env;
  if (explicit_dir) {
    dir = base::FilePath(env);
  } else if (base::PathService::Get(base::DIR_EXE, &dir)) {
    dir = dir.Append(FILE_PATH_LITERAL("policies"));
  }
  // Without creating it (PathService::Override would), so the override fails
  // for a directory that does not exist and a bundle without one keeps
  // Chrome's default.
  if (!dir.empty() &&
      !base::PathService::OverrideAndCreateIfNeeded(
          chrome::DIR_POLICY_FILES, dir, /*is_absolute=*/false,
          /*create=*/false) &&
      explicit_dir) {
    LOG(WARNING) << "BROWSISH_POLICY_DIR " << dir << " does not exist";
  }
#endif
}

void BrowsishChromeHost::Initialize(Profile* profile) {
  if (!enabled_ || initialized_ || !profile) {
    return;
  }
  initialized_ = true;
  profile_ = profile;
  // Re-mark --browsish-port on the process CommandLine (chrome_main strips
  // --browsish-* flags before passing argv to Chrome) so headless permission
  // prompts route through TabPermissionObserver instead of auto-denying.
  base::CommandLine::ForCurrentProcess()->AppendSwitch("browsish-port");
  if (PrefService* prefs = profile_->GetPrefs()) {
    prefs->SetBoolean(prefs::kExtensionsUIDeveloperMode, true);
    prefs->SetBoolean(prefs::kPromptForDownload, false);
    base::FilePath tmp_dir;
    if (base::PathService::Get(base::DIR_TEMP, &tmp_dir) && !tmp_dir.empty()) {
      prefs->SetFilePath(prefs::kDownloadDefaultDirectory,
                         tmp_dir.AppendASCII("browsish-downloads"));
    }
#if BUILDFLAG(IS_LINUX)
    prefs->SetBoolean(prefs::kAllowSystemNotifications, false);
#endif
  }
  main_task_runner_ = content::GetUIThreadTaskRunner({});

  keep_alive_ = std::make_unique<ScopedKeepAlive>(
      KeepAliveOrigin::HEADLESS_COMMAND, KeepAliveRestartOption::DISABLED);
  profile_keep_alive_ = std::make_unique<ScopedProfileKeepAlive>(
      profile_, ProfileKeepAliveOrigin::kHeadlessCommand);

  if (auto* nds = NotificationDisplayServiceFactory::GetForProfile(profile_)) {
    notification_service_ = nds;
    notification_service_->AddObserver(this);
  }
  if (content::DownloadManager* dm = profile_->GetDownloadManager()) {
    download_observer_ = std::make_unique<ProfileDownloadObserver>(this, dm);
  }

  content::SetBrowsishCursorCallback(
      &BrowsishChromeHost::OnCursorChangedStatic);

  if (auto* collection = ProfileBrowserCollection::GetForProfile(profile_)) {
    browser_collection_observation_.Observe(collection);
    collection->ForEach([this](BrowserWindowInterface* browser) {
      ObserveBrowser(browser);
      return true;
    });
  }
  extensions_host_ = std::make_unique<BrowsishExtensionsHost>(profile_, this);
  session_seeder_ = std::make_unique<BrowsishSessionSeeder>();

  rust_callbacks_.on_bvs_envelope = &browsish_inproc_on_bvs_envelope;
  rust_callbacks_.on_cdp_message = &browsish_inproc_on_cdp_message;
  rust_callbacks_.on_tab_closed = &browsish_inproc_on_tab_closed;
  rust_callbacks_.on_host_event = &browsish_inproc_on_host_event;
  rust_callbacks_.on_inspector_message = &browsish_inproc_on_inspector_message;

  BrowsishHostCallbacks host_cbs = MakeHostCallbacks();
  int argc = static_cast<int>(rust_args_.size());
  int rc = browsish_inproc_start(argc, rust_argv_.data(), &host_cbs);
  if (rc != 0) {
    LOG(ERROR) << "browsish: browsish_inproc_start failed with rc=" << rc;
    RequestShutdown();
  }
}

void BrowsishChromeHost::Shutdown() {
  content::SetBrowsishCursorCallback(nullptr);
  if (session_seeder_) {
    session_seeder_->CancelAll();
    session_seeder_.reset();
  }
  isolated_browsers_.clear();
  isolated_profiles_.clear();
  extensions_host_.reset();
  download_observer_.reset();
  if (notification_service_) {
    notification_service_->RemoveObserver(this);
    notification_service_ = nullptr;
  }
  browser_collection_observation_.Reset();
  for (BrowserWindowInterface* browser : observed_browsers_) {
    if (TabStripModel* model = browser->GetTabStripModel()) {
      model->RemoveObserver(this);
    }
  }
  observed_browsers_.clear();
  pending_bvs_prune_timer_.Stop();
  pending_bvs_receivers_.clear();
  active_notifications_.clear();
  frame_receivers_.Clear();
  bvs_receivers_.Clear();
  media_controls_.Clear();
  inspectors_.clear();
  for (auto& [id, entry] : tabs_) {
    if (entry.perm_observer) {
      entry.perm_observer->Detach();
    }
    if (entry.agent_host && entry.devtools_client) {
      entry.agent_host->DetachClient(entry.devtools_client.get());
    }
    entry.contents_observer.reset();
    entry.agent_host.reset();
    entry.devtools_client.reset();
    entry.web_contents = nullptr;
  }
  tabs_.clear();
  wc_to_tab_id_.clear();
  prompt_id_to_tab_id_.clear();
  browser_ = nullptr;
  profile_keep_alive_.reset();
  keep_alive_.reset();
  profile_ = nullptr;
}

BrowsishHostCallbacks BrowsishChromeHost::MakeHostCallbacks() {
  BrowsishHostCallbacks cbs{};
  cbs.open_tab = [](uint64_t tab_id, const char* url, size_t url_len,
                    uint32_t width, uint32_t height) {
    std::string url_str(url ? url : "", url ? url_len : 0);
    BrowsishChromeHost::Get().OpenTab(tab_id, std::move(url_str), width,
                                      height);
  };
  cbs.close_tab = [](uint64_t tab_id) {
    BrowsishChromeHost::Get().CloseTab(tab_id);
  };
  cbs.send_cdp = [](uint64_t tab_id, const char* json, size_t json_len) {
    if (!json || json_len == 0) return;
    BrowsishChromeHost::Get().SendCdp(tab_id, std::string(json, json_len));
  };
  cbs.shutdown_browser = []() {
    BrowsishChromeHost::Get().RequestShutdown();
  };
  cbs.send_host_cmd = [](const char* json, size_t json_len) {
    if (!json || json_len == 0) return;
    BrowsishChromeHost::Get().SendHostCmd(std::string(json, json_len));
  };
  cbs.is_vault_url = [](const char* url, size_t url_len) {
    return url && IsVaultURL(GURL(std::string_view(url, url_len)));
  };
  cbs.send_inspector = [](uint64_t inspector_id, const char* json,
                          size_t json_len) {
    if (!json || json_len == 0) return;
    BrowsishChromeHost::Get().SendInspector(inspector_id,
                                            std::string(json, json_len));
  };
  return cbs;
}

void BrowsishChromeHost::EmitHostEvent(const base::DictValue& dict) {
  if (!rust_callbacks_.on_host_event) return;
  std::string json;
  if (base::JSONWriter::Write(dict, &json)) {
    rust_callbacks_.on_host_event(json.data(), json.size());
  }
}

void BrowsishChromeHost::ReplyHostCmd(const std::string& req_id,
                                      base::DictValue dict) {
  if (!req_id.empty()) {
    dict.Set("req_id", req_id);
  }
  EmitHostEvent(dict);
}

void BrowsishChromeHost::ReplyHostError(const std::string& req_id,
                                        const std::string& error) {
  base::DictValue dict;
  dict.Set("ok", false);
  dict.Set("error", error);
  ReplyHostCmd(req_id, std::move(dict));
}

BrowserWindowInterface* BrowsishChromeHost::EnsureBrowser(uint32_t width,
                                                          uint32_t height) {
  if (browser_) {
    return browser_;
  }
  if (!profile_) return nullptr;
  BrowserWindowCreateParams params(profile_, /*from_user_gesture=*/true);
  params.initial_bounds =
      gfx::Rect(0, 0, static_cast<int>(width), static_cast<int>(height));
  browser_ = initial_webui::CreateBrowserWindowAndRecordCreationSource(
      std::move(params), initial_webui::NewWindowCreationSource::kNewEmptyWindow);
  if (browser_ && browser_->GetWindow()) {
    browser_->GetWindow()->Show();
  }
  if (browser_) {
    ObserveBrowser(browser_);
  }
  return browser_;
}

BrowserWindowInterface* BrowsishChromeHost::EnsureBrowserForContext(
    const std::string& context,
    uint32_t width,
    uint32_t height,
    Profile** out_profile) {
  if (context.empty() || context == "default") {
    *out_profile = profile_;
    return EnsureBrowser(width, height);
  }
  if (!profile_) {
    *out_profile = nullptr;
    return nullptr;
  }
  Profile* target_profile = nullptr;
  auto pit = isolated_profiles_.find(context);
  if (pit != isolated_profiles_.end() && pit->second) {
    target_profile = pit->second.get();
  } else {
    target_profile = profile_->GetOffTheRecordProfile(
        Profile::OTRProfileID::CreateUniqueForDevTools(),
        /*create_if_needed=*/true);
    isolated_profiles_[context] = target_profile;
  }
  *out_profile = target_profile;
  if (!target_profile) {
    return nullptr;
  }
  auto bit = isolated_browsers_.find(context);
  if (bit != isolated_browsers_.end() && bit->second) {
    return bit->second.get();
  }
  BrowserWindowCreateParams params(target_profile, /*from_user_gesture=*/true);
  params.initial_bounds =
      gfx::Rect(0, 0, static_cast<int>(width), static_cast<int>(height));
  BrowserWindowInterface* browser =
      initial_webui::CreateBrowserWindowAndRecordCreationSource(
          std::move(params),
          initial_webui::NewWindowCreationSource::kNewEmptyWindow);
  if (browser && browser->GetWindow()) {
    browser->GetWindow()->Show();
  }
  if (browser) {
    ObserveBrowser(browser);
    isolated_browsers_[context] = browser;
  }
  return browser;
}

std::unique_ptr<content::URLLoaderRequestInterceptor>
BrowsishChromeHost::MaybeCreateSeedInterceptor(
    content::FrameTreeNodeId frame_tree_node_id) {
  if (!session_seeder_) {
    return nullptr;
  }
  return session_seeder_->MaybeCreateSeedInterceptor(frame_tree_node_id);
}

void BrowsishChromeHost::ObserveBrowser(BrowserWindowInterface* browser) {
  if (!browser || std::ranges::find(observed_browsers_, browser) !=
                      observed_browsers_.end()) {
    return;
  }
  TabStripModel* model = browser->GetTabStripModel();
  if (!model) {
    return;
  }
  observed_browsers_.push_back(browser);
  model->AddObserver(this);
}

void BrowsishChromeHost::OnBrowserCreated(BrowserWindowInterface* browser) {
  ObserveBrowser(browser);
}

void BrowsishChromeHost::OnBrowserClosed(BrowserWindowInterface* browser) {
  if (std::erase(observed_browsers_, browser) > 0) {
    if (TabStripModel* model = browser->GetTabStripModel()) {
      model->RemoveObserver(this);
    }
  }
  if (browser_ == browser) {
    browser_ = nullptr;
  }
  for (auto it = isolated_browsers_.begin(); it != isolated_browsers_.end();) {
    if (it->second == browser) {
      it = isolated_browsers_.erase(it);
    } else {
      ++it;
    }
  }
}

void BrowsishChromeHost::OnTabStripModelChanged(
    TabStripModel* tab_strip_model,
    const TabStripModelChange& change,
    const TabStripSelectionChange& selection) {
  if (change.type() != TabStripModelChange::kInserted) {
    return;
  }
  // Tabs Chrome creates on its own (window.open, target=_blank, modifier
  // clicks, chrome.tabs.create, options pages, identity auth flows) become
  // Browsish targets so they are visible and automatable.
  for (const auto& inserted : change.GetInsert()->contents) {
    content::WebContents* wc = inserted.contents;
    if (!wc || wc_to_tab_id_.contains(wc)) {
      continue;
    }
    const bool activate = tab_strip_model->GetActiveWebContents() == wc;
    // The tab it was opened from, so Browsish can keep a tab a tab link shares
    // from pulling the browser's own viewers onto the tabs it opens, inherit
    // its site lock synchronously, and add the new tab to the shared group.
    tabs::TabInterface* opener =
        tab_strip_model->GetOpenerOfTabAt(inserted.index);
    content::WebContents* opener_wc =
        opener ? opener->GetContents() : BrowsishSiteLock::CurrentOpenURLSource();
    std::optional<uint64_t> opener_tab_id;
    if (opener_wc) {
      opener_tab_id = TargetIdForWebContents(opener_wc);
    }
    AdoptTarget(wc, TargetKind::kTab, std::string(), activate, opener_tab_id);
  }
}

void BrowsishChromeHost::AdoptWebContents(content::WebContents* wc,
                                          TargetKind kind,
                                          const std::string& extension_id,
                                          bool activate) {
  AdoptTarget(wc, kind, extension_id, activate, std::nullopt);
}

void BrowsishChromeHost::AdoptTarget(content::WebContents* wc,
                                     TargetKind kind,
                                     const std::string& extension_id,
                                     bool activate,
                                     std::optional<uint64_t> opener_tab_id) {
  if (!wc || wc_to_tab_id_.contains(wc) || !rust_callbacks_.on_host_event) {
    return;
  }
  const uint64_t tab_id = next_adopted_tab_id_++;
  TabEntry entry;
  entry.web_contents = wc;
  entry.kind = kind;
  entry.extension_id = extension_id;
  entry.attached = false;
  entry.contents_observer =
      std::make_unique<TargetContentsObserver>(this, tab_id, wc);
  wc_to_tab_id_[wc] = tab_id;
  tabs_.emplace(tab_id, std::move(entry));

  // Synchronously inherit any active site lock from the opener tab so the new
  // tab is protected before its initial request or redirect can commit.
  if (kind == TargetKind::kTab && opener_tab_id) {
    auto opener_it = tabs_.find(*opener_tab_id);
    if (opener_it != tabs_.end() && opener_it->second.web_contents) {
      BrowsishSiteLock::InheritFrom(opener_it->second.web_contents.get(), wc);
    }
  }
  if (BrowsishSiteLock* lock = BrowsishSiteLock::FromWebContents(wc);
      lock && lock->IsLocked()) {
    lock->SetBlockedCallback(base::BindRepeating(
        [](uint64_t blocked_tab_id, const GURL& blocked_url,
           const std::vector<std::string>& locked_sites) {
          base::DictValue ev;
          ev.Set("event", "tab.navigation_blocked");
          ev.Set("tab_id", static_cast<int>(blocked_tab_id));
          ev.Set("url", blocked_url.spec());
          base::ListValue site_list;
          for (const std::string& s : locked_sites) {
            site_list.Append(s);
          }
          ev.Set("sites", std::move(site_list));
          BrowsishChromeHost::Get().EmitHostEvent(ev);
        },
        tab_id));
  }

  base::DictValue ev;
  ev.Set("event", "target.created");
  ev.Set("tab_id", static_cast<int>(tab_id));
  ev.Set("kind", TargetKindName(kind));
  ev.Set("url", wc->GetVisibleURL().spec());
  ev.Set("activate", activate);
  if (opener_tab_id) {
    ev.Set("opener_tab_id", static_cast<int>(*opener_tab_id));
  }
  if (!extension_id.empty()) {
    ev.Set("extension_id", extension_id);
  }
  if (auto* view = wc->GetRenderWidgetHostView()) {
    const gfx::Size size = view->GetViewBounds().size();
    ev.Set("width", size.width());
    ev.Set("height", size.height());
  }
  EmitHostEvent(ev);
}

std::optional<uint64_t> BrowsishChromeHost::TargetIdForWebContents(
    content::WebContents* wc) {
  auto it = wc_to_tab_id_.find(wc);
  if (it == wc_to_tab_id_.end()) {
    return std::nullopt;
  }
  return it->second;
}

content::WebContents* BrowsishChromeHost::WebContentsForTarget(
    std::optional<uint64_t> tab_id) {
  if (tab_id) {
    auto it = tabs_.find(*tab_id);
    return it == tabs_.end() ? nullptr : it->second.web_contents.get();
  }
  if (browser_ && browser_->GetTabStripModel()) {
    return browser_->GetTabStripModel()->GetActiveWebContents();
  }
  return nullptr;
}

BrowserWindowInterface* BrowsishChromeHost::ActivateTab(
    content::WebContents* wc) {
  tabs::TabInterface* tab =
      wc ? tabs::TabInterface::MaybeGetFromContents(wc) : nullptr;
  BrowserWindowInterface* browser =
      tab ? tab->GetBrowserWindowInterface() : nullptr;
  if (!browser || !browser->GetTabStripModel()) {
    return nullptr;
  }
  TabStripModel* model = browser->GetTabStripModel();
  const int index = model->GetIndexOfWebContents(wc);
  if (index != TabStripModel::kNoTab && model->active_index() != index) {
    model->ActivateTabAt(index);
  }
  wc->WasShown();
  return browser;
}

void BrowsishChromeHost::AttachTarget(uint64_t tab_id) {
  auto it = tabs_.find(tab_id);
  if (it == tabs_.end() || it->second.attached || !it->second.web_contents) {
    return;
  }
  TabEntry& entry = it->second;
  content::WebContents* wc = entry.web_contents.get();
  entry.attached = true;
  if (!entry.contents_observer) {
    entry.contents_observer =
        std::make_unique<TargetContentsObserver>(this, tab_id, wc);
  }
  entry.devtools_client = std::make_unique<TabDevToolsClient>(this, tab_id);
  entry.agent_host = content::DevToolsAgentHost::GetOrCreateFor(wc);
  entry.agent_host->AttachClient(entry.devtools_client.get());
  if (auto* prm = permissions::PermissionRequestManager::FromWebContents(wc)) {
    prm->set_view_factory_for_testing(base::BindRepeating(
        [](content::WebContents*, permissions::PermissionPrompt::Delegate*)
            -> std::unique_ptr<permissions::PermissionPrompt> {
          return std::make_unique<BrowsishPermissionPrompt>();
        }));
    entry.perm_observer =
        std::make_unique<TabPermissionObserver>(this, tab_id, prm);
  }
  BindPendingBvsReceivers(wc, tab_id);

  // The DevTools target id lets CDP clients (e.g. Playwright over
  // --remote-debugging-port) map their pages to Browsish targets.
  base::DictValue ev;
  ev.Set("event", "target.attached");
  ev.Set("tab_id", static_cast<int>(tab_id));
  ev.Set("devtools_id", entry.agent_host->GetId());
  EmitHostEvent(ev);
}

void BrowsishChromeHost::BindFrame(
    content::RenderFrameHost* rfh,
    mojo::PendingAssociatedReceiver<headless::mojom::BrowsishFrame> receiver) {
  if (!rfh) return;
  frame_receivers_.Add(this, std::move(receiver), rfh->GetGlobalId());
}

void BrowsishChromeHost::BindBvsSink(
    mojo::PendingReceiver<headless::mojom::BrowsishBvsSink> receiver) {
  content::RenderFrameHost* rfh =
      content::RenderFrameHost::FromID(frame_receivers_.current_context());
  if (!rfh) return;
  content::WebContents* wc = content::WebContents::FromRenderFrameHost(rfh);
  if (!wc) return;

  auto it = wc_to_tab_id_.find(wc);
  if (it != wc_to_tab_id_.end()) {
    auto tab_it = tabs_.find(it->second);
    if (tab_it != tabs_.end() && tab_it->second.attached) {
      bvs_receivers_.Add(this, std::move(receiver), it->second);
      return;
    }
  }
  // Not a target yet (e.g. a popup or new tab Chrome is still creating):
  // hold the receiver so the frame's envelopes queue until adoption.
  PendingBvsReceiver pending;
  pending.web_contents = wc->GetWeakPtr();
  pending.frame_id = rfh->GetGlobalId();
  pending.receiver = std::move(receiver);
  pending.created = base::TimeTicks::Now();
  pending_bvs_receivers_.push_back(std::move(pending));
  if (!pending_bvs_prune_timer_.IsRunning()) {
    pending_bvs_prune_timer_.Start(
        FROM_HERE, base::Seconds(5), this,
        &BrowsishChromeHost::PrunePendingBvsReceivers);
  }
}

void BrowsishChromeHost::BindPendingBvsReceivers(content::WebContents* wc,
                                                 uint64_t tab_id) {
  for (auto it = pending_bvs_receivers_.begin();
       it != pending_bvs_receivers_.end();) {
    if (it->web_contents.get() == wc &&
        content::RenderFrameHost::FromID(it->frame_id)) {
      bvs_receivers_.Add(this, std::move(it->receiver), tab_id);
      it = pending_bvs_receivers_.erase(it);
    } else {
      ++it;
    }
  }
}

void BrowsishChromeHost::PrunePendingBvsReceivers() {
  // WebContents that never became targets within a short window (prerenders,
  // internal UI) drop their receivers so their frames stop queueing.
  const base::TimeTicks cutoff = base::TimeTicks::Now() - base::Seconds(15);
  std::erase_if(pending_bvs_receivers_, [&](const PendingBvsReceiver& p) {
    if (!p.web_contents || !content::RenderFrameHost::FromID(p.frame_id)) {
      return true;
    }
    return p.created < cutoff &&
           !wc_to_tab_id_.contains(p.web_contents.get());
  });
  if (pending_bvs_receivers_.empty()) {
    pending_bvs_prune_timer_.Stop();
  }
}

void BrowsishChromeHost::OpenTab(uint64_t tab_id,
                                 std::string url,
                                 uint32_t width,
                                 uint32_t height) {
  if (!main_task_runner_) return;
  main_task_runner_->PostTask(
      FROM_HERE,
      base::BindOnce(&BrowsishChromeHost::OpenTabOnUIThread,
                     base::Unretained(this), tab_id, std::move(url), width,
                     height));
}

void BrowsishChromeHost::CloseTab(uint64_t tab_id) {
  if (!main_task_runner_) return;
  main_task_runner_->PostTask(
      FROM_HERE, base::BindOnce(&BrowsishChromeHost::CloseTabOnUIThread,
                                base::Unretained(this), tab_id));
}

void BrowsishChromeHost::SendCdp(uint64_t tab_id, std::string json) {
  if (!main_task_runner_) return;
  main_task_runner_->PostTask(
      FROM_HERE,
      base::BindOnce(&BrowsishChromeHost::SendCdpOnUIThread,
                     base::Unretained(this), tab_id, std::move(json)));
}

void BrowsishChromeHost::SendInspector(uint64_t inspector_id,
                                       std::string json) {
  if (!main_task_runner_) return;
  main_task_runner_->PostTask(
      FROM_HERE,
      base::BindOnce(&BrowsishChromeHost::SendInspectorOnUIThread,
                     base::Unretained(this), inspector_id, std::move(json)));
}

void BrowsishChromeHost::SendHostCmd(std::string json) {
  if (!main_task_runner_) return;
  main_task_runner_->PostTask(
      FROM_HERE,
      base::BindOnce(&BrowsishChromeHost::SendHostCmdOnUIThread,
                     base::Unretained(this), std::move(json)));
}

void BrowsishChromeHost::RequestShutdown() {
  if (!main_task_runner_) return;
  main_task_runner_->PostTask(
      FROM_HERE, base::BindOnce(&BrowsishChromeHost::ShutdownOnUIThread,
                                base::Unretained(this)));
}

void BrowsishChromeHost::OpenTabOnUIThread(uint64_t tab_id,
                                           std::string url,
                                           uint32_t width,
                                           uint32_t height) {
  BrowserWindowInterface* browser = EnsureBrowser(width, height);
  if (!browser || !profile_) {
    if (rust_callbacks_.on_tab_closed) {
      rust_callbacks_.on_tab_closed(tab_id);
    }
    return;
  }

  content::WebContents::CreateParams create_params(profile_);
  std::unique_ptr<content::WebContents> wc_owned =
      content::WebContents::Create(create_params);
  content::WebContents* wc = wc_owned.get();

  // Register before inserting/navigating so the very first Mojo BvsSink bind
  // and DevTools events map cleanly to `tab_id`.
  TabEntry entry;
  entry.web_contents = wc;
  entry.kind = TargetKind::kTab;
  wc_to_tab_id_[wc] = tab_id;
  tabs_.emplace(tab_id, std::move(entry));

  browser->GetTabStripModel()->AppendWebContents(std::move(wc_owned),
                                                 /*foreground=*/true);
  AttachTarget(tab_id);

  if (auto* view = wc->GetRenderWidgetHostView()) {
    view->SetSize(gfx::Size(static_cast<int>(width), static_cast<int>(height)));
  }

  GURL gurl(url.empty() ? "about:blank" : url);
  if (!gurl.is_valid()) {
    gurl = GURL("about:blank");
  }
  content::NavigationController::LoadURLParams load_params(gurl);
  load_params.transition_type = ui::PAGE_TRANSITION_TYPED;
  wc->GetController().LoadURLWithParams(load_params);
}

void BrowsishChromeHost::CloseTabOnUIThread(uint64_t tab_id) {
  auto it = tabs_.find(tab_id);
  if (it == tabs_.end()) return;
  content::WebContents* wc = it->second.web_contents.get();
  const TargetKind kind = it->second.kind;
  ForgetTarget(tab_id);
  if (!wc) {
    return;
  }

  if (kind != TargetKind::kTab) {
    // Popups, side panels and offscreen documents close through their
    // ExtensionHost, as when Chrome dismisses them.
    if (auto* host = extensions::ExtensionHostRegistry::Get(profile_)
                         ->GetExtensionHostForPrimaryMainFrame(
                             wc->GetPrimaryMainFrame())) {
      host->Close();
    }
    return;
  }
  tabs::TabInterface* tab = tabs::TabInterface::MaybeGetFromContents(wc);
  BrowserWindowInterface* browser =
      tab ? tab->GetBrowserWindowInterface() : nullptr;
  if (browser && browser->GetTabStripModel()) {
    TabStripModel* model = browser->GetTabStripModel();
    int idx = model->GetIndexOfWebContents(wc);
    if (idx != TabStripModel::kNoTab) {
      model->CloseWebContentsAt(idx, TabCloseTypes::CLOSE_NONE);
    }
  }
}

void BrowsishChromeHost::ForgetTarget(uint64_t tab_id) {
  auto it = tabs_.find(tab_id);
  if (it == tabs_.end()) return;
  TabEntry entry = std::move(it->second);
  tabs_.erase(it);

  if (entry.perm_observer) {
    if (!entry.perm_observer->current_prompt_id().empty()) {
      prompt_id_to_tab_id_.erase(entry.perm_observer->current_prompt_id());
    }
    entry.perm_observer->Detach();
  }
  if (entry.web_contents) {
    wc_to_tab_id_.erase(entry.web_contents.get());
    entry.web_contents = nullptr;
  }
  entry.contents_observer.reset();
  if (entry.agent_host && entry.devtools_client) {
    entry.agent_host->DetachClient(entry.devtools_client.get());
  }
  entry.agent_host.reset();
  entry.devtools_client.reset();
}

void BrowsishChromeHost::SendCdpOnUIThread(uint64_t tab_id, std::string json) {
  auto it = tabs_.find(tab_id);
  if (it == tabs_.end()) return;
  TabEntry& entry = it->second;
  if (!entry.agent_host || !entry.devtools_client) return;
  entry.agent_host->DispatchProtocolMessage(entry.devtools_client.get(),
                                            base::as_byte_span(json));
}

void BrowsishChromeHost::SendInspectorOnUIThread(uint64_t inspector_id,
                                                 std::string json) {
  auto it = inspectors_.find(inspector_id);
  if (it != inspectors_.end()) {
    it->second->Send(json);
  }
}

void BrowsishChromeHost::ShutdownOnUIThread() {
  Shutdown();
  chrome::AttemptExit();
}

void BrowsishChromeHost::OnDevToolsMessage(uint64_t tab_id,
                                           const uint8_t* data,
                                           size_t len) {
  if (!rust_callbacks_.on_cdp_message || !data || len == 0) return;
  rust_callbacks_.on_cdp_message(
      tab_id, reinterpret_cast<const char*>(data), len);
}

void BrowsishChromeHost::OnDevToolsClosed(uint64_t tab_id) {
  auto it = tabs_.find(tab_id);
  if (it != tabs_.end()) {
    // The agent host already dropped this client; don't detach it again.
    it->second.agent_host.reset();
  }
  OnTargetContentsDestroyed(tab_id);
}

void BrowsishChromeHost::OnTargetContentsDestroyed(uint64_t tab_id) {
  if (!tabs_.contains(tab_id)) {
    return;
  }
  ForgetTarget(tab_id);
  if (rust_callbacks_.on_tab_closed) {
    rust_callbacks_.on_tab_closed(tab_id);
  }
}

void BrowsishChromeHost::OnTargetConsoleMessage(
    content::RenderFrameHost* frame,
    blink::mojom::ConsoleMessageLevel level,
    const std::u16string& message,
    int32_t line,
    const std::u16string& source) {
  if (extensions_host_ && frame) {
    extensions_host_->OnExtensionPageConsoleMessage(
        frame->GetLastCommittedOrigin(), level, message, line, source);
  }
}

void BrowsishChromeHost::SendEnvelope(mojo_base::BigBuffer envelope) {
  if (!rust_callbacks_.on_bvs_envelope || envelope.size() == 0) return;
  const uint64_t tab_id = bvs_receivers_.current_context();
  const uint64_t conn_id =
      static_cast<uint64_t>(bvs_receivers_.current_receiver()) + 1;
  rust_callbacks_.on_bvs_envelope(tab_id, conn_id, envelope.data(),
                                  envelope.size());
}

void BrowsishChromeHost::RegisterMediaControl(
    mojo::PendingRemote<headless::mojom::BrowsishMediaControl> control) {
  mojo::RemoteSetElementId id = media_controls_.Add(std::move(control));
  if (auto* remote = media_controls_.Get(id)) {
    remote->UpdateMediaHints(last_media_target_kbps_,
                             last_media_supported_codecs_, 0);
  }
}

void BrowsishChromeHost::HandleMediaHints(const std::string& req_id,
                                          const base::DictValue& cmd) {
  const uint32_t target_kbps =
      static_cast<uint32_t>(std::max(0, cmd.FindInt("target_kbps").value_or(0)));
  const uint8_t supported_codecs = static_cast<uint8_t>(
      cmd.FindInt("supported_codecs").value_or(last_media_supported_codecs_) &
      0xFF);
  const uint64_t kf_surface = static_cast<uint64_t>(
      std::max(0.0, cmd.FindDouble("request_keyframe_surface_id").value_or(0.0)));
  last_media_target_kbps_ = target_kbps;
  if (supported_codecs != 0) {
    last_media_supported_codecs_ = supported_codecs;
  }
  for (const auto& remote : media_controls_) {
    remote->UpdateMediaHints(last_media_target_kbps_,
                             last_media_supported_codecs_, kf_surface);
  }
  if (!req_id.empty()) {
    base::DictValue ok;
    ok.Set("ok", true);
    ReplyHostCmd(req_id, std::move(ok));
  }
}

void BrowsishChromeHost::OnCursorChangedStatic(content::WebContents* wc,
                                               int cursor_type) {
  BrowsishChromeHost::Get().OnCursorChanged(wc, cursor_type);
}

void BrowsishChromeHost::OnCursorChanged(content::WebContents* wc,
                                         int cursor_type) {
  if (!wc || !rust_callbacks_.on_bvs_envelope) return;
  auto it = wc_to_tab_id_.find(wc);
  if (it == wc_to_tab_id_.end()) return;
  uint64_t tab_id = it->second;
  auto tab_it = tabs_.find(tab_id);
  if (tab_it == tabs_.end() || !tab_it->second.attached) return;

  const uint8_t bvs_cursor = MapChromiumCursorToBvs(cursor_type);
  if (tab_it->second.last_cursor == bvs_cursor) {
    return;
  }
  tab_it->second.last_cursor = bvs_cursor;

  uint8_t env[11];
  env[0] = 0x56;
  env[1] = 0x42;
  env[2] = 1;
  env[3] = 0x7E;  // MSG_INTERNAL_NATIVE_CURSOR (internal browser->Rust frame)
  env[4] = 0;
  env[5] = 0;
  env[6] = 1;
  env[7] = 0;
  env[8] = 0;
  env[9] = 0;
  env[10] = bvs_cursor;
  rust_callbacks_.on_bvs_envelope(tab_id, 0, env, sizeof(env));
}

void BrowsishChromeHost::OnNotificationDisplayed(
    const message_center::Notification& notification,
    const NotificationCommon::Metadata* const metadata) {
  ActiveNotification rec;
  rec.id = notification.id();
  rec.origin = notification.origin_url();
  // Extension notifications (chrome.notifications) are owned by the
  // extension handler; web notifications by the (non-)persistent handlers.
  if (notification.notifier_id().type ==
      message_center::NotifierType::APPLICATION) {
    rec.type = NotificationHandler::Type::EXTENSION;
  } else if (PersistentNotificationMetadata::From(metadata)) {
    rec.type = NotificationHandler::Type::WEB_PERSISTENT;
  } else {
    rec.type = NotificationHandler::Type::WEB_NON_PERSISTENT;
  }

  base::ListValue buttons;
  for (const auto& btn : notification.buttons()) {
    buttons.Append(base::UTF16ToUTF8(btn.title));
  }

  base::DictValue ev;
  ev.Set("event", "notification.shown");
  ev.Set("id", rec.id);
  ev.Set("origin", rec.origin.spec());
  ev.Set("title", base::UTF16ToUTF8(notification.title()));
  ev.Set("body", base::UTF16ToUTF8(notification.message()));
  ev.Set("display_source", base::UTF16ToUTF8(notification.display_source()));
  ev.Set("buttons", std::move(buttons));
  if (rec.type == NotificationHandler::Type::EXTENSION) {
    ev.Set("extension_id", notification.notifier_id().id);
  }

  active_notifications_[rec.id] = std::move(rec);
  EmitHostEvent(ev);
}

void BrowsishChromeHost::OnNotificationClosed(
    const std::string& notification_id) {
  active_notifications_.erase(notification_id);
  base::DictValue ev;
  ev.Set("event", "notification.closed");
  ev.Set("id", notification_id);
  EmitHostEvent(ev);
}

void BrowsishChromeHost::OnNotificationDisplayServiceDestroyed(
    NotificationDisplayService* service) {
  if (notification_service_ == service) {
    notification_service_->RemoveObserver(this);
    notification_service_ = nullptr;
  }
}

void BrowsishChromeHost::SendHostCmdOnUIThread(std::string json) {
  auto parsed = base::JSONReader::ReadDict(json, base::JSON_PARSE_RFC);
  if (!parsed) {
    ReplyHostError("", "invalid JSON command");
    return;
  }
  const std::string req_id =
      parsed->FindString("req_id") ? *parsed->FindString("req_id") : "";
  const std::string* cmd = parsed->FindString("cmd");
  if (!cmd) {
    ReplyHostError(req_id, "missing cmd");
    return;
  }
  if (!profile_) {
    ReplyHostError(req_id, "no profile");
    return;
  }

  if (*cmd == "attach_target") {
    HandleAttachTarget(req_id, *parsed);
  } else if (*cmd == "open_inspector") {
    HandleOpenInspector(req_id, *parsed);
  } else if (*cmd == "close_inspector") {
    if (std::optional<double> id = parsed->FindDouble("inspector_id")) {
      inspectors_.erase(static_cast<uint64_t>(*id));
    }
  } else if (*cmd == "resolve_prompt") {
    HandleResolvePrompt(req_id, *parsed);
  } else if (*cmd == "notification_action") {
    HandleNotificationAction(req_id, *parsed);
  } else if (*cmd == "list_permissions") {
    HandleListPermissions(req_id, *parsed);
  } else if (*cmd == "set_permission") {
    HandleSetPermission(req_id, *parsed);
  } else if (*cmd == "activate_tab") {
    std::optional<double> tid = parsed->FindDouble("tab_id");
    if (tid && *tid > 0) {
      auto it = tabs_.find(static_cast<uint64_t>(*tid));
      if (it != tabs_.end() && it->second.web_contents &&
          it->second.kind == TargetKind::kTab) {
        ActivateTab(it->second.web_contents.get());
      }
    }
    if (!req_id.empty()) {
      base::DictValue ok;
      ok.Set("ok", true);
      ReplyHostCmd(req_id, std::move(ok));
    }
  } else if (*cmd == "keep_tab_visible") {
    // A tab link's viewer watches a tab the browser may not show: count it as
    // captured, so it keeps rendering in the background.
    std::optional<double> tid = parsed->FindDouble("tab_id");
    const bool keep = parsed->FindBool("keep").value_or(false);
    if (tid && *tid > 0) {
      auto it = tabs_.find(static_cast<uint64_t>(*tid));
      if (it != tabs_.end() && it->second.web_contents) {
        if (!keep) {
          it->second.visible_hold.RunAndReset();
        } else if (!it->second.visible_hold) {
          it->second.visible_hold =
              it->second.web_contents->IncrementCapturerCount(
                  gfx::Size(), /*stay_hidden=*/false, /*stay_awake=*/true,
                  /*is_activity=*/false);
        }
      }
    }
    if (!req_id.empty()) {
      base::DictValue ok;
      ok.Set("ok", true);
      ReplyHostCmd(req_id, std::move(ok));
    }
  } else if (*cmd == "set_tab_site_lock") {
    HandleSetTabSiteLock(req_id, *parsed);
  } else if (*cmd == "owner_navigate") {
    HandleOwnerNavigate(req_id, *parsed);
  } else if (*cmd == "owner_nav_action") {
    HandleOwnerNavAction(req_id, *parsed);
  } else if (*cmd == "media_hints") {
    HandleMediaHints(req_id, *parsed);
  } else if (*cmd == "seed_session") {
    HandleSeedSession(req_id, *parsed);
  } else if (!extensions_host_ ||
             !extensions_host_->HandleCommand(*cmd, req_id, *parsed)) {
    ReplyHostError(req_id, "unknown cmd: " + *cmd);
  }
}

void BrowsishChromeHost::HandleAttachTarget(const std::string& req_id,
                                            const base::DictValue& cmd) {
  std::optional<double> tid = cmd.FindDouble("tab_id");
  auto it = tid ? tabs_.find(static_cast<uint64_t>(*tid)) : tabs_.end();
  if (it == tabs_.end() || !it->second.web_contents) {
    ReplyHostError(req_id, "target is gone");
    return;
  }
  AttachTarget(it->first);
  base::DictValue res;
  res.Set("ok", true);
  ReplyHostCmd(req_id, std::move(res));
}

// Opens an InspectorSession on `tab_id`. The reply's `attached` is false when
// the tab may not be inspected.
void BrowsishChromeHost::HandleOpenInspector(const std::string& req_id,
                                             const base::DictValue& cmd) {
  std::optional<double> inspector = cmd.FindDouble("inspector_id");
  std::optional<double> tab = cmd.FindDouble("tab_id");
  auto it = tab ? tabs_.find(static_cast<uint64_t>(*tab)) : tabs_.end();
  if (!inspector || it == tabs_.end() || !it->second.agent_host) {
    ReplyHostError(req_id, "target is gone");
    return;
  }
  const uint64_t inspector_id = static_cast<uint64_t>(*inspector);
  // `inspectors_` owns the session, so `this` outlives its callbacks.
  std::unique_ptr<InspectorSession> session = InspectorSession::Attach(
      it->second.agent_host,
      base::BindRepeating(
          [](BrowsishChromeHost* host, uint64_t id, std::string_view json) {
            host->rust_callbacks_.on_inspector_message(id, json.data(),
                                                       json.size());
          },
          base::Unretained(this), inspector_id),
      base::BindOnce(
          [](BrowsishChromeHost* host, uint64_t id) {
            host->rust_callbacks_.on_inspector_message(id, nullptr, 0);
            host->inspectors_.erase(id);
          },
          base::Unretained(this), inspector_id));
  base::DictValue res;
  res.Set("ok", true);
  res.Set("attached", session != nullptr);
  if (session) {
    inspectors_[inspector_id] = std::move(session);
  }
  ReplyHostCmd(req_id, std::move(res));
}

void BrowsishChromeHost::HandleResolvePrompt(const std::string& req_id,
                                             const base::DictValue& cmd) {
  const std::string* prompt_id = cmd.FindString("prompt_id");
  const std::string* action = cmd.FindString("action");
  if (!prompt_id || !action) {
    ReplyHostError(req_id, "missing prompt_id or action");
    return;
  }
  if (extensions_host_ &&
      extensions_host_->ResolvePrompt(req_id, *prompt_id, *action)) {
    return;
  }
  auto pit = prompt_id_to_tab_id_.find(*prompt_id);
  if (pit == prompt_id_to_tab_id_.end()) {
    ReplyHostError(req_id, "prompt not found or already resolved");
    return;
  }
  auto tit = tabs_.find(pit->second);
  if (tit == tabs_.end() || !tit->second.web_contents) {
    ReplyHostError(req_id, "tab closed");
    return;
  }
  auto* prm = permissions::PermissionRequestManager::FromWebContents(
      tit->second.web_contents.get());
  if (!prm || !prm->IsRequestInProgress()) {
    ReplyHostError(req_id, "no active permission request");
    return;
  }

  const PromptOptions opts{std::monostate{}};
  if (*action == "allow" || *action == "accept") {
    prm->Accept(opts);
  } else if (*action == "allow_once" || *action == "accept_once") {
    prm->AcceptThisTime(opts);
  } else if (*action == "deny" || *action == "block") {
    prm->Deny(opts);
  } else {
    prm->Dismiss(opts);
  }

  base::DictValue res;
  res.Set("ok", true);
  res.Set("prompt_id", *prompt_id);
  res.Set("action", *action);
  ReplyHostCmd(req_id, std::move(res));
}

void BrowsishChromeHost::HandleNotificationAction(const std::string& req_id,
                                                  const base::DictValue& cmd) {
  const std::string* id = cmd.FindString("id");
  const std::string* action = cmd.FindString("action");
  if (!id || !action) {
    ReplyHostError(req_id, "missing id or action");
    return;
  }
  auto it = active_notifications_.find(*id);
  if (it == active_notifications_.end()) {
    ReplyHostError(req_id, "notification not active");
    return;
  }
  const ActiveNotification rec = it->second;
  NotificationDisplayServiceImpl* service =
      NotificationDisplayServiceImpl::GetForProfile(profile_);
  if (!service) {
    ReplyHostError(req_id, "notification service unavailable");
    return;
  }
  // The same dispatch the platform notification bridge uses for user
  // clicks/dismissals, so chrome.notifications.onClicked / onButtonClicked /
  // onClosed and ServiceWorker notificationclick fire as for a real user.
  if (*action == "click") {
    std::optional<int> btn_idx = cmd.FindInt("button_index");
    service->ProcessNotificationOperation(
        NotificationOperation::kClick, rec.type, rec.origin, rec.id, btn_idx,
        std::nullopt, std::nullopt, std::nullopt, base::DoNothing());
  } else {
    service->ProcessNotificationOperation(
        NotificationOperation::kClose, rec.type, rec.origin, rec.id,
        std::nullopt, std::nullopt, /*by_user=*/true, std::nullopt,
        base::DoNothing());
    service->Close(rec.type, rec.id);
    active_notifications_.erase(rec.id);
  }
  base::DictValue res;
  res.Set("ok", true);
  res.Set("id", *id);
  ReplyHostCmd(req_id, std::move(res));
}

void BrowsishChromeHost::HandleListPermissions(const std::string& req_id,
                                               const base::DictValue& cmd) {
  if (!profile_) {
    ReplyHostError(req_id, "no profile");
    return;
  }
  auto* map = HostContentSettingsMapFactory::GetForProfile(profile_);
  if (!map) {
    ReplyHostError(req_id, "no HostContentSettingsMap");
    return;
  }

  static const std::pair<const char*, ContentSettingsType> kTypes[] = {
      {"notifications", ContentSettingsType::NOTIFICATIONS},
      {"geolocation", ContentSettingsType::GEOLOCATION},
      {"microphone", ContentSettingsType::MEDIASTREAM_MIC},
      {"camera", ContentSettingsType::MEDIASTREAM_CAMERA},
      {"clipboard", ContentSettingsType::CLIPBOARD_READ_WRITE},
      {"popups", ContentSettingsType::POPUPS},
      {"sound", ContentSettingsType::SOUND},
  };

  base::ListValue entries;
  for (const auto& [name, type] : kTypes) {
    ContentSettingsForOneType rules = map->GetSettingsForOneType(type);
    for (const auto& rule : rules) {
      if (rule.primary_pattern == ContentSettingsPattern::Wildcard()) {
        continue;
      }
      base::DictValue row;
      row.Set("permission", name);
      row.Set("origin", rule.primary_pattern.ToString());
      row.Set("setting", ContentSettingToString(rule.GetContentSetting()));
      entries.Append(std::move(row));
    }
  }

  base::DictValue res;
  res.Set("ok", true);
  res.Set("permissions", std::move(entries));
  ReplyHostCmd(req_id, std::move(res));
}

void BrowsishChromeHost::HandleSetPermission(const std::string& req_id,
                                             const base::DictValue& cmd) {
  if (!profile_) {
    ReplyHostError(req_id, "no profile");
    return;
  }
  const std::string* origin_str = cmd.FindString("origin");
  const std::string* perm_str = cmd.FindString("permission");
  const std::string* setting_str = cmd.FindString("setting");
  if (!origin_str || !perm_str || !setting_str) {
    ReplyHostError(req_id, "missing origin, permission, or setting");
    return;
  }
  auto type = ParsePermissionName(*perm_str);
  if (!type) {
    ReplyHostError(req_id, "unknown permission: " + *perm_str);
    return;
  }
  GURL origin(*origin_str);
  if (!origin.is_valid()) {
    ReplyHostError(req_id, "invalid origin URL");
    return;
  }
  ContentSetting cs = CONTENT_SETTING_DEFAULT;
  if (*setting_str == "allow" || *setting_str == "granted") {
    cs = CONTENT_SETTING_ALLOW;
  } else if (*setting_str == "block" || *setting_str == "denied") {
    cs = CONTENT_SETTING_BLOCK;
  } else if (*setting_str == "ask" || *setting_str == "prompt") {
    cs = CONTENT_SETTING_ASK;
  }

  auto* map = HostContentSettingsMapFactory::GetForProfile(profile_);
  if (!map) {
    ReplyHostError(req_id, "no HostContentSettingsMap");
    return;
  }
  map->SetContentSettingDefaultScope(origin, origin, *type, cs);

  base::DictValue res;
  res.Set("ok", true);
  res.Set("origin", origin.spec());
  res.Set("permission", *perm_str);
  res.Set("setting", ContentSettingToString(cs));
  ReplyHostCmd(req_id, std::move(res));
}

void BrowsishChromeHost::HandleSeedSession(const std::string& req_id,
                                           const base::DictValue& cmd) {
  if (!profile_ || !session_seeder_) {
    ReplyHostError(req_id, "session seeder unavailable");
    return;
  }
  std::optional<double> tid = cmd.FindDouble("tab_id");
  if (!tid || *tid <= 0) {
    ReplyHostError(req_id, "missing tab_id");
    return;
  }
  const uint64_t tab_id = static_cast<uint64_t>(*tid);
  const uint32_t width =
      static_cast<uint32_t>(std::max(200, cmd.FindInt("width").value_or(1280)));
  const uint32_t height =
      static_cast<uint32_t>(std::max(120, cmd.FindInt("height").value_or(800)));
  const std::string context =
      cmd.FindString("context") ? *cmd.FindString("context") : "default";
  const base::DictValue* payload = cmd.FindDict("payload");
  if (!payload) {
    ReplyHostError(req_id, "missing payload");
    return;
  }
  const std::string* url_str = payload->FindString("url");
  if (!url_str || url_str->empty()) {
    ReplyHostError(req_id, "missing payload.url");
    return;
  }
  GURL target_url(*url_str);
  if (!target_url.is_valid() || !target_url.SchemeIsHTTPOrHTTPS()) {
    ReplyHostError(req_id, "invalid payload.url");
    return;
  }

  Profile* target_profile = nullptr;
  BrowserWindowInterface* target_browser =
      EnsureBrowserForContext(context, width, height, &target_profile);
  if (!target_browser || !target_profile) {
    ReplyHostError(req_id, "failed to create browser window for context");
    return;
  }

  content::WebContents::CreateParams create_params(target_profile);
  std::unique_ptr<content::WebContents> wc_owned =
      content::WebContents::Create(create_params);
  content::WebContents* wc = wc_owned.get();

  // Register before inserting into TabStripModel so OnTabStripModelChanged
  // does not double-adopt this tab. Leave attached = false until seeding
  // completes so the seeder's temporary DevTools client runs cleanly first.
  TabEntry entry;
  entry.web_contents = wc;
  entry.kind = TargetKind::kTab;
  entry.attached = false;
  wc_to_tab_id_[wc] = tab_id;
  tabs_.emplace(tab_id, std::move(entry));

  target_browser->GetTabStripModel()->AppendWebContents(std::move(wc_owned),
                                                        /*foreground=*/true);
  if (auto* view = wc->GetRenderWidgetHostView()) {
    view->SetSize(gfx::Size(static_cast<int>(width), static_cast<int>(height)));
  }

  auto has_list = [&](const char* key) {
    const base::ListValue* list = payload->FindList(key);
    return list && !list->empty();
  };
  const bool replace_entry = has_list("localStorage") ||
                             has_list("sessionStorage") ||
                             has_list("indexedDb");

  session_seeder_->StartSeed(
      tab_id, wc, payload->Clone(),
      base::BindOnce(&BrowsishChromeHost::OnSeedSessionComplete,
                     base::Unretained(this), req_id, tab_id,
                     std::move(target_url), width, height, replace_entry));
}

void BrowsishChromeHost::OnSeedSessionComplete(std::string req_id,
                                               uint64_t tab_id,
                                               GURL target_url,
                                               uint32_t width,
                                               uint32_t height,
                                               bool replace_entry,
                                               SeedResult result) {
  auto it = tabs_.find(tab_id);
  if (!result.ok || it == tabs_.end() || !it->second.web_contents) {
    if (it != tabs_.end()) {
      CloseTabOnUIThread(tab_id);
    }
    ReplyHostError(req_id,
                   result.error.empty() ? "session seeding failed"
                                        : result.error);
    return;
  }

  content::WebContents* wc = it->second.web_contents.get();
  AttachTarget(tab_id);
  if (auto* view = wc->GetRenderWidgetHostView()) {
    view->SetSize(gfx::Size(static_cast<int>(width), static_cast<int>(height)));
  }

  content::NavigationController::LoadURLParams load_params(target_url);
  load_params.transition_type = ui::PAGE_TRANSITION_TYPED;
  load_params.should_replace_current_entry = replace_entry;
  wc->GetController().LoadURLWithParams(load_params);

  base::DictValue seeded;
  seeded.Set("cookies", static_cast<int>(result.cookies));
  seeded.Set("localStorage", static_cast<int>(result.local_storage));
  seeded.Set("sessionStorage", static_cast<int>(result.session_storage));
  seeded.Set("indexedDbDatabases",
             static_cast<int>(result.indexed_db_databases));

  base::DictValue res;
  res.Set("ok", true);
  res.Set("tab_id", static_cast<int>(tab_id));
  res.Set("seeded", std::move(seeded));
  ReplyHostCmd(req_id, std::move(res));
}

void BrowsishChromeHost::HandleSetTabSiteLock(const std::string& req_id,
                                              const base::DictValue& cmd) {
  std::optional<double> tid = cmd.FindDouble("tab_id");
  if (!tid || *tid <= 0) {
    if (!req_id.empty()) {
      ReplyHostError(req_id, "missing tab_id");
    }
    return;
  }
  const uint64_t tab_id = static_cast<uint64_t>(*tid);
  auto it = tabs_.find(tab_id);
  if (it == tabs_.end() || !it->second.web_contents) {
    if (!req_id.empty()) {
      ReplyHostError(req_id, "unknown tab_id");
    }
    return;
  }
  std::vector<std::string> sites;
  if (const base::ListValue* list = cmd.FindList("sites")) {
    sites.reserve(list->size());
    for (const base::Value& item : *list) {
      if (const std::string* s = item.GetIfString(); s && !s->empty()) {
        sites.push_back(*s);
      }
    }
  }
  std::optional<double> gen_val = cmd.FindDouble("gen");
  const uint64_t gen =
      (gen_val && *gen_val > 0) ? static_cast<uint64_t>(*gen_val) : 0;
  BrowsishSiteLock* lock =
      BrowsishSiteLock::GetOrCreateForWebContents(it->second.web_contents.get());
  if (lock->SetLockedSites(std::move(sites), gen)) {
    if (lock->IsLocked()) {
      lock->SetBlockedCallback(base::BindRepeating(
          [](uint64_t blocked_tab_id, const GURL& blocked_url,
             const std::vector<std::string>& locked_sites) {
            base::DictValue ev;
            ev.Set("event", "tab.navigation_blocked");
            ev.Set("tab_id", static_cast<int>(blocked_tab_id));
            ev.Set("url", blocked_url.spec());
            base::ListValue site_list;
            for (const std::string& s : locked_sites) {
              site_list.Append(s);
            }
            ev.Set("sites", std::move(site_list));
            BrowsishChromeHost::Get().EmitHostEvent(ev);
          },
          tab_id));
    } else {
      lock->SetBlockedCallback(BrowsishSiteLock::BlockedCallback());
    }
  }
  if (!req_id.empty()) {
    base::DictValue ok;
    ok.Set("ok", true);
    ReplyHostCmd(req_id, std::move(ok));
  }
}

void BrowsishChromeHost::HandleOwnerNavigate(const std::string& req_id,
                                             const base::DictValue& cmd) {
  std::optional<double> tid = cmd.FindDouble("tab_id");
  const std::string* url_str = cmd.FindString("url");
  if (!tid || *tid <= 0 || !url_str || url_str->empty()) {
    if (!req_id.empty()) {
      ReplyHostError(req_id, "missing tab_id or url");
    }
    return;
  }
  auto it = tabs_.find(static_cast<uint64_t>(*tid));
  if (it != tabs_.end() && it->second.web_contents) {
    GURL gurl(*url_str);
    if (gurl.is_valid()) {
      content::WebContents* wc = it->second.web_contents.get();
      BrowsishSiteLock* lock = BrowsishSiteLock::FromWebContents(wc);
      std::optional<BrowsishSiteLock::ScopedOwnerNavigation> bypass;
      if (lock) {
        bypass.emplace(lock->EnterOwnerNavigation());
      }
      content::NavigationController::LoadURLParams load_params(gurl);
      load_params.transition_type = ui::PAGE_TRANSITION_TYPED;
      base::WeakPtr<content::NavigationHandle> nav =
          wc->GetController().LoadURLWithParams(load_params);
      if (lock && nav) {
        lock->AllowOwnerNavigationId(nav->GetNavigationId());
      }
    }
  }
  if (!req_id.empty()) {
    base::DictValue ok;
    ok.Set("ok", true);
    ReplyHostCmd(req_id, std::move(ok));
  }
}

void BrowsishChromeHost::HandleOwnerNavAction(const std::string& req_id,
                                              const base::DictValue& cmd) {
  std::optional<double> tid = cmd.FindDouble("tab_id");
  const std::string* action = cmd.FindString("action");
  if (!tid || *tid <= 0 || !action) {
    if (!req_id.empty()) {
      ReplyHostError(req_id, "missing tab_id or action");
    }
    return;
  }
  auto it = tabs_.find(static_cast<uint64_t>(*tid));
  if (it != tabs_.end() && it->second.web_contents) {
    content::WebContents* wc = it->second.web_contents.get();
    BrowsishSiteLock* lock = BrowsishSiteLock::FromWebContents(wc);
    std::optional<BrowsishSiteLock::ScopedOwnerNavigation> bypass;
    if (lock) {
      bypass.emplace(lock->EnterOwnerNavigation());
    }
    content::NavigationController::WeakNavigationHandleVector handles;
    if (*action == "back" && wc->GetController().CanGoBack()) {
      handles = wc->GetController().GoBack();
    } else if (*action == "forward" && wc->GetController().CanGoForward()) {
      handles = wc->GetController().GoForward();
    } else if (*action == "reload") {
      wc->GetController().Reload(content::ReloadType::NORMAL, true);
    }
    if (lock) {
      for (const base::WeakPtr<content::NavigationHandle>& nav : handles) {
        if (nav) {
          lock->AllowOwnerNavigationId(nav->GetNavigationId());
        }
      }
    }
  }
  if (!req_id.empty()) {
    base::DictValue ok;
    ok.Set("ok", true);
    ReplyHostCmd(req_id, std::move(ok));
  }
}

}  // namespace browsish
