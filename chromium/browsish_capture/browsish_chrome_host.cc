#ifdef __clang__
#pragma clang diagnostic ignored "-Wunsafe-buffer-usage"
#endif

#include "chrome/browser/browsish/browsish_chrome_host.h"

#include <optional>
#include <utility>
#include <variant>

#include "base/base64.h"
#include "base/command_line.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/logging.h"
#include "base/strings/stringprintf.h"
#include "base/strings/utf_string_conversions.h"
#include "base/values.h"
#include "chrome/browser/content_settings/host_content_settings_map_factory.h"
#include "chrome/browser/extensions/extension_action_runner.h"
#include "chrome/browser/lifetime/application_lifetime.h"
#include "chrome/browser/notifications/notification_display_service_factory.h"
#include "chrome/browser/profiles/keep_alive/profile_keep_alive_types.h"
#include "chrome/browser/profiles/keep_alive/scoped_profile_keep_alive.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser.h"
#include "chrome/browser/ui/browser_window.h"
#include "chrome/browser/ui/browser_window/public/create_browser_window.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/common/pref_names.h"
#include "components/content_settings/core/browser/host_content_settings_map.h"
#include "components/content_settings/core/common/content_settings.h"
#include "components/content_settings/core/common/content_settings_types.h"
#include "components/keep_alive_registry/keep_alive_types.h"
#include "components/keep_alive_registry/scoped_keep_alive.h"
#include "components/permissions/permission_prompt.h"
#include "components/permissions/permission_request.h"
#include "components/permissions/permission_request_manager.h"
#include "components/permissions/permission_util.h"
#include "components/permissions/request_type.h"
#include "components/permissions/resolvers/permission_prompt_options.h"
#include "components/prefs/pref_service.h"
#include "components/sessions/content/session_tab_helper.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/browsish_cursor_hook.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/devtools_agent_host_client.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/web_contents.h"
#include "extensions/browser/crx_installer.h"
#include "extensions/browser/disable_reason.h"
#include "extensions/browser/extension_action.h"
#include "extensions/browser/extension_action_manager.h"
#include "extensions/browser/extension_registrar.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/browser/install/crx_install_error.h"
#include "extensions/browser/unpacked_installer.h"
#include "extensions/browser/uninstall_reason.h"
#include "extensions/common/constants.h"
#include "extensions/common/extension.h"
#include "extensions/common/extension_set.h"
#include "extensions/common/manifest_handlers/icons_handler.h"
#include "extensions/common/manifest_handlers/options_page_info.h"
#include "ui/base/cursor/mojom/cursor_type.mojom-shared.h"
#include "ui/base/page_transition_types.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/message_center/public/cpp/notification.h"
#include "ui/message_center/public/cpp/notification_delegate.h"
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

std::string ReadExtensionIconDataUrl(const extensions::Extension& ext) {
  const auto& icons = extensions::IconsInfo::GetIcons(&ext);
  std::string rel_path =
      icons.Get(48, ExtensionIconSet::Match::kBigger);
  if (rel_path.empty()) {
    rel_path = icons.Get(32, ExtensionIconSet::Match::kSmaller);
  }
  if (rel_path.empty()) {
    return "";
  }
  base::FilePath icon_path = ext.path().AppendASCII(rel_path);
  std::string bytes;
  if (!base::ReadFileToStringWithMaxSize(icon_path, &bytes, 256 * 1024)) {
    return "";
  }
  std::string mime = "image/png";
  if (icon_path.MatchesExtension(FILE_PATH_LITERAL(".svg"))) {
    mime = "image/svg+xml";
  } else if (icon_path.MatchesExtension(FILE_PATH_LITERAL(".jpg")) ||
             icon_path.MatchesExtension(FILE_PATH_LITERAL(".jpeg"))) {
    mime = "image/jpeg";
  } else if (icon_path.MatchesExtension(FILE_PATH_LITERAL(".webp"))) {
    mime = "image/webp";
  }
  return "data:" + mime + ";base64," + base::Base64Encode(bytes);
}

base::DictValue SerializeExtension(Profile* profile,
                                   const extensions::Extension& ext,
                                   bool enabled,
                                   int active_session_tab_id) {
  base::DictValue item;
  item.Set("id", ext.id());
  item.Set("name", ext.name());
  item.Set("version", ext.VersionString());
  const std::string* desc = ext.manifest()->FindStringPath("description");
  item.Set("description", desc ? *desc : std::string());
  item.Set("enabled", enabled);
  item.Set("is_component",
           extensions::Manifest::IsComponentLocation(ext.location()));

  const GURL& options_url = extensions::OptionsPageInfo::GetOptionsPage(&ext);
  if (options_url.is_valid()) {
    item.Set("options_url", options_url.spec());
  }

  std::string icon = ReadExtensionIconDataUrl(ext);
  if (!icon.empty()) {
    item.Set("icon_data_url", std::move(icon));
  }

  if (auto* mgr = extensions::ExtensionActionManager::Get(profile)) {
    if (auto* action = mgr->GetExtensionAction(ext)) {
      item.Set("has_action", true);
      const int tab_id = active_session_tab_id > 0
                             ? active_session_tab_id
                             : extensions::ExtensionAction::kDefaultTabId;
      GURL popup = action->GetPopupUrl(tab_id);
      if (popup.is_valid()) {
        item.Set("popup_url", popup.spec());
      }
      std::string title = action->GetTitle(tab_id);
      if (!title.empty()) {
        item.Set("action_title", title);
      }
      std::string badge = action->GetDisplayBadgeText(tab_id);
      if (!badge.empty()) {
        item.Set("badge_text", badge);
      }
    }
  }
  return item;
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

BrowsishChromeHost::TabEntry::TabEntry() = default;
BrowsishChromeHost::TabEntry::~TabEntry() = default;
BrowsishChromeHost::TabEntry::TabEntry(TabEntry&&) = default;
BrowsishChromeHost::TabEntry& BrowsishChromeHost::TabEntry::operator=(
    TabEntry&&) = default;

BrowsishChromeHost::ActiveNotification::ActiveNotification() = default;
BrowsishChromeHost::ActiveNotification::~ActiveNotification() = default;
BrowsishChromeHost::ActiveNotification::ActiveNotification(
    ActiveNotification&&) = default;
BrowsishChromeHost::ActiveNotification&
BrowsishChromeHost::ActiveNotification::operator=(ActiveNotification&&) =
    default;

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

  content::SetBrowsishCursorCallback(
      &BrowsishChromeHost::OnCursorChangedStatic);

  rust_callbacks_.on_bvs_envelope = &browsish_inproc_on_bvs_envelope;
  rust_callbacks_.on_cdp_message = &browsish_inproc_on_cdp_message;
  rust_callbacks_.on_tab_closed = &browsish_inproc_on_tab_closed;
  rust_callbacks_.on_host_event = &browsish_inproc_on_host_event;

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
  if (notification_service_) {
    notification_service_->RemoveObserver(this);
    notification_service_ = nullptr;
  }
  active_notifications_.clear();
  bvs_receivers_.Clear();
  for (auto& [id, entry] : tabs_) {
    if (entry.perm_observer) {
      entry.perm_observer->Detach();
    }
    if (entry.agent_host && entry.devtools_client) {
      entry.agent_host->DetachClient(entry.devtools_client.get());
    }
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
  browser_ = CreateBrowserWindow(std::move(params));
  if (browser_ && browser_->GetWindow()) {
    browser_->GetWindow()->Show();
  }
  return browser_;
}

void BrowsishChromeHost::BindBvsSink(
    content::RenderFrameHost* rfh,
    mojo::PendingReceiver<headless::mojom::BrowsishBvsSink> receiver) {
  if (!rfh) return;
  content::WebContents* wc = content::WebContents::FromRenderFrameHost(rfh);
  if (!wc) return;

  auto it = wc_to_tab_id_.find(wc);
  if (it == wc_to_tab_id_.end()) {
    return;
  }
  bvs_receivers_.Add(this, std::move(receiver), it->second);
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

  TabEntry entry;
  entry.web_contents = wc;
  entry.devtools_client = std::make_unique<TabDevToolsClient>(this, tab_id);
  entry.agent_host = content::DevToolsAgentHost::GetOrCreateFor(wc);
  entry.agent_host->AttachClient(entry.devtools_client.get());

  // Register before inserting/navigating so the very first Mojo BvsSink bind
  // and DevTools events map cleanly to `tab_id`.
  wc_to_tab_id_[wc] = tab_id;
  tabs_.emplace(tab_id, std::move(entry));

  browser->tab_strip_model()->AppendWebContents(std::move(wc_owned),
                                                /*foreground=*/true);

  if (auto* prm = permissions::PermissionRequestManager::FromWebContents(wc)) {
    prm->set_view_factory_for_testing(base::BindRepeating(
        [](content::WebContents*, permissions::PermissionPrompt::Delegate*)
            -> std::unique_ptr<permissions::PermissionPrompt> {
          return std::make_unique<BrowsishPermissionPrompt>();
        }));
    auto it = tabs_.find(tab_id);
    if (it != tabs_.end()) {
      it->second.perm_observer =
          std::make_unique<TabPermissionObserver>(this, tab_id, prm);
    }
  }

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

  TabEntry entry = std::move(it->second);
  tabs_.erase(it);

  content::WebContents* wc = entry.web_contents.get();
  if (entry.perm_observer) {
    if (!entry.perm_observer->current_prompt_id().empty()) {
      prompt_id_to_tab_id_.erase(entry.perm_observer->current_prompt_id());
    }
    entry.perm_observer->Detach();
  }
  if (wc) {
    wc_to_tab_id_.erase(wc);
    entry.web_contents = nullptr;
  }
  if (entry.agent_host && entry.devtools_client) {
    entry.agent_host->DetachClient(entry.devtools_client.get());
  }
  entry.agent_host.reset();
  entry.devtools_client.reset();

  if (wc && browser_ && browser_->tab_strip_model()) {
    int idx = browser_->tab_strip_model()->GetIndexOfWebContents(wc);
    if (idx != TabStripModel::kNoTab) {
      browser_->tab_strip_model()->CloseWebContentsAt(
          idx, TabCloseTypes::CLOSE_NONE);
    }
  }
}

void BrowsishChromeHost::SendCdpOnUIThread(uint64_t tab_id, std::string json) {
  auto it = tabs_.find(tab_id);
  if (it == tabs_.end()) return;
  TabEntry& entry = it->second;
  if (!entry.agent_host || !entry.devtools_client) return;
  entry.agent_host->DispatchProtocolMessage(entry.devtools_client.get(),
                                            base::as_byte_span(json));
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
    if (it->second.perm_observer) {
      it->second.perm_observer->Detach();
    }
    if (it->second.web_contents) {
      wc_to_tab_id_.erase(it->second.web_contents.get());
    }
    tabs_.erase(it);
  }
  if (rust_callbacks_.on_tab_closed) {
    rust_callbacks_.on_tab_closed(tab_id);
  }
}

void BrowsishChromeHost::SendEnvelope(mojo_base::BigBuffer envelope) {
  if (!rust_callbacks_.on_bvs_envelope || envelope.size() == 0) return;
  const uint64_t tab_id = bvs_receivers_.current_context();
  rust_callbacks_.on_bvs_envelope(tab_id, envelope.data(), envelope.size());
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
  if (tab_it == tabs_.end()) return;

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
  rust_callbacks_.on_bvs_envelope(tab_id, env, sizeof(env));
}

void BrowsishChromeHost::OnNotificationDisplayed(
    const message_center::Notification& notification,
    const NotificationCommon::Metadata* const metadata) {
  ActiveNotification rec;
  rec.id = notification.id();
  rec.origin = notification.origin_url().spec();
  rec.title = base::UTF16ToUTF8(notification.title());
  rec.body = base::UTF16ToUTF8(notification.message());
  rec.delegate = notification.delegate();

  base::ListValue buttons;
  for (const auto& btn : notification.buttons()) {
    buttons.Append(base::UTF16ToUTF8(btn.title));
  }

  base::DictValue ev;
  ev.Set("event", "notification.shown");
  ev.Set("id", rec.id);
  ev.Set("origin", rec.origin);
  ev.Set("title", rec.title);
  ev.Set("body", rec.body);
  ev.Set("display_source", base::UTF16ToUTF8(notification.display_source()));
  ev.Set("buttons", std::move(buttons));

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

  if (*cmd == "resolve_prompt") {
    HandleResolvePrompt(req_id, *parsed);
  } else if (*cmd == "notification_action") {
    HandleNotificationAction(req_id, *parsed);
  } else if (*cmd == "list_permissions") {
    HandleListPermissions(req_id, *parsed);
  } else if (*cmd == "set_permission") {
    HandleSetPermission(req_id, *parsed);
  } else if (*cmd == "list_extensions") {
    HandleListExtensions(req_id, *parsed);
  } else if (*cmd == "install_crx") {
    HandleInstallCrx(req_id, *parsed);
  } else if (*cmd == "install_unpacked") {
    HandleInstallUnpacked(req_id, *parsed);
  } else if (*cmd == "set_extension_enabled") {
    HandleSetExtensionEnabled(req_id, *parsed);
  } else if (*cmd == "uninstall_extension") {
    HandleUninstallExtension(req_id, *parsed);
  } else if (*cmd == "trigger_extension_action") {
    HandleTriggerExtensionAction(req_id, *parsed);
  } else if (*cmd == "activate_tab") {
    std::optional<int> tid = parsed->FindInt("tab_id");
    if (tid && *tid > 0 && browser_ && browser_->tab_strip_model()) {
      auto it = tabs_.find(static_cast<uint64_t>(*tid));
      if (it != tabs_.end() && it->second.web_contents) {
        int idx = browser_->tab_strip_model()->GetIndexOfWebContents(
            it->second.web_contents.get());
        if (idx != TabStripModel::kNoTab) {
          browser_->tab_strip_model()->ActivateTabAt(idx);
          it->second.web_contents->WasShown();
        }
      }
    }
    if (!req_id.empty()) {
      base::DictValue ok;
      ok.Set("ok", true);
      ReplyHostCmd(req_id, std::move(ok));
    }
  } else {
    ReplyHostError(req_id, "unknown cmd: " + *cmd);
  }
}

void BrowsishChromeHost::HandleResolvePrompt(const std::string& req_id,
                                             const base::DictValue& cmd) {
  const std::string* prompt_id = cmd.FindString("prompt_id");
  const std::string* action = cmd.FindString("action");
  if (!prompt_id || !action) {
    ReplyHostError(req_id, "missing prompt_id or action");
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
  auto delegate = it->second.delegate;
  if (*action == "click") {
    std::optional<int> btn_idx = cmd.FindInt("button_index");
    if (delegate) {
      delegate->Click(btn_idx, std::nullopt);
    }
  } else {
    if (delegate) {
      delegate->Close(/*by_user=*/true);
    }
    if (notification_service_) {
      notification_service_->Close(NotificationHandler::Type::WEB_NON_PERSISTENT,
                                   *id);
      notification_service_->Close(NotificationHandler::Type::WEB_PERSISTENT,
                                   *id);
    }
    active_notifications_.erase(*id);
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

void BrowsishChromeHost::HandleListExtensions(const std::string& req_id,
                                              const base::DictValue& cmd) {
  if (!profile_) {
    ReplyHostError(req_id, "no profile");
    return;
  }
  auto* registry = extensions::ExtensionRegistry::Get(profile_);
  if (!registry) {
    ReplyHostError(req_id, "extensions registry unavailable");
    return;
  }

  int active_session_tab_id = -1;
  if (auto tab_id_opt = cmd.FindInt("tab_id")) {
    auto it = tabs_.find(static_cast<uint64_t>(*tab_id_opt));
    if (it != tabs_.end() && it->second.web_contents) {
      active_session_tab_id =
          sessions::SessionTabHelper::IdForTab(it->second.web_contents.get())
              .id();
    }
  }

  base::ListValue list;
  for (const auto& ext : registry->enabled_extensions()) {
    if (extensions::Manifest::IsComponentLocation(ext->location())) continue;
    list.Append(
        SerializeExtension(profile_, *ext, true, active_session_tab_id));
  }
  for (const auto& ext : registry->disabled_extensions()) {
    if (extensions::Manifest::IsComponentLocation(ext->location())) continue;
    list.Append(
        SerializeExtension(profile_, *ext, false, active_session_tab_id));
  }

  base::DictValue res;
  res.Set("ok", true);
  res.Set("extensions", std::move(list));
  ReplyHostCmd(req_id, std::move(res));
}

void BrowsishChromeHost::HandleInstallCrx(const std::string& req_id,
                                          const base::DictValue& cmd) {
  if (!profile_) {
    ReplyHostError(req_id, "no profile");
    return;
  }
  const std::string* path_str = cmd.FindString("path");
  if (!path_str || path_str->empty()) {
    ReplyHostError(req_id, "missing path");
    return;
  }
  scoped_refptr<extensions::CrxInstaller> installer =
      extensions::CrxInstaller::CreateSilent(profile_);
  installer->set_allow_silent_install(true);
  installer->set_off_store_install_allow_reason(
      extensions::CrxInstaller::OffStoreInstallAllowedFromSettingsPage);
  installer->AddInstallerCallback(base::BindOnce(
      [](BrowsishChromeHost* host, std::string rid,
         scoped_refptr<extensions::CrxInstaller> inst,
         const std::optional<extensions::CrxInstallError>& err) {
        if (err.has_value()) {
          host->ReplyHostError(rid, base::UTF16ToUTF8(err->message()));
          return;
        }
        base::DictValue res;
        res.Set("ok", true);
        if (inst && inst->extension()) {
          if (auto* registrar =
                  extensions::ExtensionRegistrar::Get(host->profile_)) {
            registrar->EnableExtension(inst->extension()->id());
          }
          res.Set("extension",
                  SerializeExtension(host->profile_, *inst->extension(), true,
                                     -1));
        }
        host->ReplyHostCmd(rid, std::move(res));
      },
      base::Unretained(this), req_id, installer));
  installer->InstallCrx(base::FilePath::FromUTF8Unsafe(*path_str));
}

void BrowsishChromeHost::HandleInstallUnpacked(const std::string& req_id,
                                               const base::DictValue& cmd) {
  if (!profile_) {
    ReplyHostError(req_id, "no profile");
    return;
  }
  const std::string* path_str = cmd.FindString("path");
  if (!path_str || path_str->empty()) {
    ReplyHostError(req_id, "missing path");
    return;
  }
  scoped_refptr<extensions::UnpackedInstaller> installer =
      extensions::UnpackedInstaller::Create(profile_);
  installer->set_be_noisy_on_failure(false);
  installer->set_completion_callback(base::BindOnce(
      [](BrowsishChromeHost* host, std::string rid,
         const extensions::Extension* ext, const base::FilePath&,
         const std::u16string& err) {
        if (!ext || !err.empty()) {
          host->ReplyHostError(
              rid, err.empty() ? "failed to load unpacked extension"
                               : base::UTF16ToUTF8(err));
          return;
        }
        if (auto* registrar =
                extensions::ExtensionRegistrar::Get(host->profile_)) {
          registrar->EnableExtension(ext->id());
        }
        base::DictValue res;
        res.Set("ok", true);
        res.Set("extension",
                SerializeExtension(host->profile_, *ext, true, -1));
        host->ReplyHostCmd(rid, std::move(res));
      },
      base::Unretained(this), req_id));
  installer->Load(base::FilePath::FromUTF8Unsafe(*path_str));
}

void BrowsishChromeHost::HandleSetExtensionEnabled(const std::string& req_id,
                                                   const base::DictValue& cmd) {
  if (!profile_) {
    ReplyHostError(req_id, "no profile");
    return;
  }
  const std::string* id = cmd.FindString("id");
  std::optional<bool> enabled = cmd.FindBool("enabled");
  if (!id || !enabled.has_value()) {
    ReplyHostError(req_id, "missing id or enabled");
    return;
  }
  auto* registrar = extensions::ExtensionRegistrar::Get(profile_);
  if (!registrar) {
    ReplyHostError(req_id, "ExtensionRegistrar unavailable");
    return;
  }
  if (*enabled) {
    registrar->EnableExtension(*id);
  } else {
    registrar->DisableExtension(*id,
                                {extensions::disable_reason::DISABLE_USER_ACTION});
  }
  base::DictValue res;
  res.Set("ok", true);
  res.Set("id", *id);
  res.Set("enabled", *enabled);
  ReplyHostCmd(req_id, std::move(res));
}

void BrowsishChromeHost::HandleUninstallExtension(const std::string& req_id,
                                                  const base::DictValue& cmd) {
  if (!profile_) {
    ReplyHostError(req_id, "no profile");
    return;
  }
  const std::string* id = cmd.FindString("id");
  if (!id) {
    ReplyHostError(req_id, "missing id");
    return;
  }
  auto* registrar = extensions::ExtensionRegistrar::Get(profile_);
  if (!registrar) {
    ReplyHostError(req_id, "ExtensionRegistrar unavailable");
    return;
  }
  std::u16string err;
  bool ok = registrar->UninstallExtension(
      *id, extensions::UNINSTALL_REASON_USER_INITIATED, &err);
  if (!ok) {
    ReplyHostError(req_id,
                   err.empty() ? "uninstall failed" : base::UTF16ToUTF8(err));
    return;
  }
  base::DictValue res;
  res.Set("ok", true);
  res.Set("id", *id);
  ReplyHostCmd(req_id, std::move(res));
}

void BrowsishChromeHost::HandleTriggerExtensionAction(
    const std::string& req_id,
    const base::DictValue& cmd) {
  if (!profile_) {
    ReplyHostError(req_id, "no profile");
    return;
  }
  const std::string* id = cmd.FindString("id");
  std::optional<int> tab_id_opt = cmd.FindInt("tab_id");
  if (!id) {
    ReplyHostError(req_id, "missing id");
    return;
  }
  auto* registry = extensions::ExtensionRegistry::Get(profile_);
  const extensions::Extension* ext =
      registry ? registry->enabled_extensions().GetByID(*id) : nullptr;
  if (!ext) {
    ReplyHostError(req_id, "enabled extension not found");
    return;
  }

  content::WebContents* wc = nullptr;
  if (tab_id_opt.has_value()) {
    auto it = tabs_.find(static_cast<uint64_t>(*tab_id_opt));
    if (it != tabs_.end()) {
      wc = it->second.web_contents.get();
    }
  } else if (!tabs_.empty()) {
    wc = tabs_.begin()->second.web_contents.get();
  }

  base::DictValue res;
  res.Set("ok", true);
  res.Set("id", *id);

  int session_tab_id =
      wc ? sessions::SessionTabHelper::IdForTab(wc).id()
         : extensions::ExtensionAction::kDefaultTabId;

  if (wc) {
    if (auto* runner =
            extensions::ExtensionActionRunner::GetForWebContents(wc)) {
      auto show = runner->RunAction(ext, /*grant_tab_permissions=*/true);
      if (show == extensions::ExtensionAction::ShowAction::kShowPopup) {
        if (auto* mgr = extensions::ExtensionActionManager::Get(profile_)) {
          if (auto* action = mgr->GetExtensionAction(*ext)) {
            GURL popup = action->GetPopupUrl(session_tab_id);
            if (popup.is_valid()) {
              res.Set("action", "show_popup");
              res.Set("popup_url", popup.spec());
              ReplyHostCmd(req_id, std::move(res));
              return;
            }
          }
        }
      }
    }
  }

  // Fallback: if the extension declares a default popup URL, return it.
  if (auto* mgr = extensions::ExtensionActionManager::Get(profile_)) {
    if (auto* action = mgr->GetExtensionAction(*ext)) {
      GURL popup = action->GetPopupUrl(session_tab_id);
      if (popup.is_valid()) {
        res.Set("action", "show_popup");
        res.Set("popup_url", popup.spec());
        ReplyHostCmd(req_id, std::move(res));
        return;
      }
    }
  }

  res.Set("action", "triggered");
  ReplyHostCmd(req_id, std::move(res));
}

}  // namespace browsish
