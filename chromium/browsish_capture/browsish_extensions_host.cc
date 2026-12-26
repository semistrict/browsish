#ifdef __clang__
#pragma clang diagnostic ignored "-Wunsafe-buffer-usage"
#endif

#include "chrome/browser/browsish/browsish_extensions_host.h"

#include <algorithm>
#include <utility>
#include <vector>

#include "base/base64.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/ref_counted_memory.h"
#include "base/strings/string_number_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "base/strings/stringprintf.h"
#include "base/strings/utf_string_conversions.h"
#include "base/values.h"
#include "chrome/browser/browsish/browsish_vault_extensions.h"
#include "chrome/browser/extensions/commands/command_service.h"
#include "chrome/browser/extensions/context_menu_helpers.h"
#include "chrome/browser/extensions/context_menu_matcher.h"
#include "chrome/browser/extensions/extension_install_prompt_show_params.h"
#include "chrome/browser/extensions/extension_tab_util.h"
#include "chrome/browser/extensions/menu_manager.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/renderer_context_menu/render_view_context_menu.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/extensions/extension_side_panel_utils.h"
#include "chrome/browser/ui/extensions/extensions_container.h"
#include "chrome/browser/ui/toolbar/toolbar_action_view_model.h"
#include "chrome/browser/ui/toolbar/toolbar_actions_model.h"
#include "content/public/browser/console_message.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_widget_host.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/service_worker_context.h"
#include "content/public/browser/service_worker_running_info.h"
#include "content/public/browser/storage_partition.h"
#include "content/public/browser/web_contents.h"
#include "extensions/browser/crx_installer.h"
#include "extensions/browser/disable_reason.h"
#include "extensions/browser/extension_action.h"
#include "extensions/browser/extension_action_manager.h"
#include "extensions/browser/extension_error.h"
#include "extensions/browser/extension_host.h"
#include "extensions/browser/extension_registrar.h"
#include "extensions/browser/extension_system.h"
#include "extensions/browser/install/crx_install_error.h"
#include "extensions/browser/install_prompt_data.h"
#include "extensions/browser/management_policy.h"
#include "extensions/browser/permissions/site_permissions_helper.h"
#include "extensions/browser/permissions_manager.h"
#include "extensions/browser/uninstall_reason.h"
#include "extensions/browser/unpacked_installer.h"
#include "extensions/browser/view_type_utils.h"
#include "extensions/common/api/extension_action/action_info.h"
#include "extensions/common/command.h"
#include "extensions/common/constants.h"
#include "extensions/common/extension.h"
#include "extensions/common/install_warning.h"
#include "extensions/common/manifest.h"
#include "extensions/common/manifest_handlers/background_info.h"
#include "extensions/common/manifest_handlers/icons_handler.h"
#include "extensions/common/manifest_handlers/options_page_info.h"
#include "extensions/common/mojom/view_type.mojom.h"
#include "extensions/common/permissions/permissions_data.h"
#include "third_party/blink/public/common/input/web_input_event.h"
#include "third_party/blink/public/common/input/web_mouse_event.h"
#include "third_party/blink/public/common/storage_key/storage_key.h"
#include "third_party/blink/public/mojom/devtools/console_message.mojom-shared.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/accelerators/command.h"
#include "ui/base/base_window.h"
#include "ui/gfx/image/image.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/views/controls/menu/menu_controller.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/widget/widget.h"
#include "url/origin.h"

namespace browsish {

namespace {

constexpr char kPromptPrefix[] = "extprompt-";
constexpr base::TimeDelta kContextMenuTimeout = base::Seconds(5);
constexpr base::TimeDelta kReloadTimeout = base::Seconds(12);

// The single live host, used by the static install-prompt override.
BrowsishExtensionsHost* g_extensions_host = nullptr;

std::string ColorToCss(SkColor color) {
  return base::StringPrintf("#%02x%02x%02x%02x", SkColorGetR(color),
                            SkColorGetG(color), SkColorGetB(color),
                            SkColorGetA(color));
}

std::string ImageToDataUrl(const gfx::Image& image) {
  if (image.IsEmpty()) {
    return std::string();
  }
  scoped_refptr<base::RefCountedMemory> png = image.As1xPNGBytes();
  if (!png || png->size() == 0) {
    return std::string();
  }
  return "data:image/png;base64," + base::Base64Encode(*png);
}

std::string ReadManifestIconDataUrl(const extensions::Extension& ext) {
  const ExtensionIconSet& icons = extensions::IconsInfo::GetIcons(&ext);
  std::string rel_path = icons.Get(48, ExtensionIconSet::Match::kBigger);
  if (rel_path.empty()) {
    rel_path = icons.Get(32, ExtensionIconSet::Match::kSmaller);
  }
  if (rel_path.empty()) {
    return std::string();
  }
  base::FilePath icon_path = ext.path().AppendASCII(rel_path);
  std::string bytes;
  if (!base::ReadFileToStringWithMaxSize(icon_path, &bytes, 256 * 1024)) {
    return std::string();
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

const char* LocationName(extensions::mojom::ManifestLocation location) {
  using extensions::mojom::ManifestLocation;
  switch (location) {
    case ManifestLocation::kUnpacked:
    case ManifestLocation::kCommandLine:
      return "unpacked";
    case ManifestLocation::kInternal:
      return "internal";
    case ManifestLocation::kExternalPref:
    case ManifestLocation::kExternalRegistry:
    case ManifestLocation::kExternalPrefDownload:
      return "external";
    case ManifestLocation::kExternalPolicy:
    case ManifestLocation::kExternalPolicyDownload:
      return "policy";
    case ManifestLocation::kComponent:
    case ManifestLocation::kExternalComponent:
      return "component";
    default:
      return "other";
  }
}

const char* SiteAccessName(
    extensions::PermissionsManager::UserSiteAccess access) {
  using Access = extensions::PermissionsManager::UserSiteAccess;
  switch (access) {
    case Access::kOnClick:
      return "on_click";
    case Access::kOnSite:
      return "on_site";
    case Access::kOnAllSites:
      return "on_all_sites";
  }
  return "on_click";
}

std::optional<extensions::PermissionsManager::UserSiteAccess> ParseSiteAccess(
    const std::string& name) {
  using Access = extensions::PermissionsManager::UserSiteAccess;
  if (name == "on_click") {
    return Access::kOnClick;
  }
  if (name == "on_site") {
    return Access::kOnSite;
  }
  if (name == "on_all_sites") {
    return Access::kOnAllSites;
  }
  return std::nullopt;
}

const char* SiteInteractionName(
    extensions::SitePermissionsHelper::SiteInteraction interaction) {
  using Interaction = extensions::SitePermissionsHelper::SiteInteraction;
  switch (interaction) {
    case Interaction::kNone:
      return "none";
    case Interaction::kWithheld:
      return "withheld";
    case Interaction::kActiveTab:
      return "active_tab";
    case Interaction::kGranted:
      return "granted";
  }
  return "none";
}

const char* ConsoleLevelName(blink::mojom::ConsoleMessageLevel level) {
  switch (level) {
    case blink::mojom::ConsoleMessageLevel::kVerbose:
      return "debug";
    case blink::mojom::ConsoleMessageLevel::kInfo:
      return "info";
    case blink::mojom::ConsoleMessageLevel::kWarning:
      return "warning";
    case blink::mojom::ConsoleMessageLevel::kError:
      return "error";
  }
  return "info";
}

const char* SeverityName(logging::LogSeverity severity) {
  if (severity >= logging::LOGGING_ERROR) {
    return "error";
  }
  if (severity == logging::LOGGING_WARNING) {
    return "warning";
  }
  return "info";
}

const char* PromptTypeName(extensions::InstallPromptData::PromptType type) {
  using Data = extensions::InstallPromptData;
  switch (type) {
    case Data::INSTALL_PROMPT:
      return "install";
    case Data::RE_ENABLE_PROMPT:
      return "re_enable";
    case Data::PERMISSIONS_PROMPT:
      return "permissions";
    case Data::EXTERNAL_INSTALL_PROMPT:
      return "external_install";
    case Data::REMOTE_INSTALL_PROMPT:
      return "remote_install";
    case Data::REPAIR_PROMPT:
      return "repair";
    default:
      return "other";
  }
}

std::string MenuItemIdString(const extensions::MenuItem::Id& id) {
  return id.string_uid.empty() ? base::NumberToString(id.uid) : id.string_uid;
}

std::optional<uint64_t> FindTabIdArg(const base::DictValue& args) {
  if (std::optional<double> t = args.FindDouble("tab_id"); t && *t > 0) {
    return static_cast<uint64_t>(*t);
  }
  return std::nullopt;
}

// Accelerator -> JSON (key code is a Windows virtual key code, as CDP uses).
base::DictValue SerializeAccelerator(const ui::Accelerator& accelerator) {
  base::DictValue dict;
  dict.Set("shortcut", base::UTF16ToUTF8(accelerator.GetShortcutText()));
  dict.Set("key_code", static_cast<int>(accelerator.key_code()));
  dict.Set("ctrl", accelerator.IsCtrlDown());
  dict.Set("alt", accelerator.IsAltDown());
  dict.Set("shift", accelerator.IsShiftDown());
  dict.Set("command", accelerator.IsCmdDown());
  return dict;
}

base::DictValue SerializeCommand(const ui::Command& command,
                                 const std::string& name) {
  base::DictValue c;
  c.Set("name", name);
  c.Set("description", base::UTF16ToUTF8(command.description()));
  c.Set("global", command.global());
  if (command.accelerator().key_code() != ui::VKEY_UNKNOWN) {
    c.Set("accelerator", SerializeAccelerator(command.accelerator()));
  }
  return c;
}

// Menu model delegate for building extension context menus off-screen.
class NullMenuDelegate final : public ui::SimpleMenuModel::Delegate {
 public:
  void ExecuteCommand(int command_id, int event_flags) override {}
};

void SerializeMenuModel(ui::MenuModel* model,
                        const std::map<int, extensions::MenuItem::Id>& id_map,
                        base::ListValue* out) {
  for (size_t i = 0; i < model->GetItemCount(); ++i) {
    const ui::MenuModel::ItemType type = model->GetTypeAt(i);
    if (type == ui::MenuModel::TYPE_SEPARATOR) {
      continue;
    }
    const int command_id = model->GetCommandIdAt(i);
    base::DictValue item;
    item.Set("label", base::UTF16ToUTF8(model->GetLabelAt(i)));
    item.Set("enabled", model->IsEnabledAt(i));
    auto id_it = id_map.find(command_id);
    if (id_it != id_map.end()) {
      item.Set("id", MenuItemIdString(id_it->second));
      item.Set("extension_id", id_it->second.extension_key.extension_id);
    }
    switch (type) {
      case ui::MenuModel::TYPE_CHECK:
        item.Set("type", "checkbox");
        item.Set("checked", model->IsItemCheckedAt(i));
        break;
      case ui::MenuModel::TYPE_RADIO:
        item.Set("type", "radio");
        item.Set("checked", model->IsItemCheckedAt(i));
        break;
      case ui::MenuModel::TYPE_SUBMENU: {
        item.Set("type", "submenu");
        base::ListValue children;
        if (ui::MenuModel* sub = model->GetSubmenuModelAt(i)) {
          SerializeMenuModel(sub, id_map, &children);
        }
        item.Set("children", std::move(children));
        break;
      }
      default:
        item.Set("type", "normal");
        break;
    }
    out->Append(std::move(item));
  }
}

}  // namespace

const char* TargetKindName(TargetKind kind) {
  switch (kind) {
    case TargetKind::kTab:
      return "tab";
    case TargetKind::kExtensionPopup:
      return "extension_popup";
    case TargetKind::kExtensionSidePanel:
      return "extension_side_panel";
    case TargetKind::kOffscreenDocument:
      return "offscreen_document";
  }
  return "tab";
}

BrowsishExtensionsHost::PendingPrompt::PendingPrompt() = default;
BrowsishExtensionsHost::PendingPrompt::~PendingPrompt() = default;
BrowsishExtensionsHost::PendingPrompt::PendingPrompt(PendingPrompt&&) =
    default;
BrowsishExtensionsHost::PendingPrompt&
BrowsishExtensionsHost::PendingPrompt::operator=(PendingPrompt&&) = default;

BrowsishExtensionsHost::BrowsishExtensionsHost(Profile* profile,
                                               Delegate* delegate)
    : profile_(profile), delegate_(delegate) {
  g_extensions_host = this;
  host_registry_observation_.Observe(
      extensions::ExtensionHostRegistry::Get(profile_));
  registry_observation_.Observe(extensions::ExtensionRegistry::Get(profile_));
  if (auto* error_console = extensions::ErrorConsole::Get(profile_)) {
    error_console_observation_.Observe(error_console);
  }
  if (auto* load_errors = extensions::LoadErrorReporter::GetInstance()) {
    load_error_observation_.Observe(load_errors);
  }
  if (auto* dispatcher = extensions::ExtensionActionDispatcher::Get(profile_)) {
    dispatcher->AddObserver(this);
    observing_action_dispatcher_ = true;
  }
  if (content::ServiceWorkerContext* sw = service_worker_context()) {
    service_worker_observation_.Observe(sw);
    for (const auto& [version_id, info] : sw->GetRunningServiceWorkerInfos()) {
      if (info.scope.SchemeIs(extensions::kExtensionScheme)) {
        running_workers_[version_id] = std::string(info.scope.host());
      }
    }
  }
  ExtensionInstallPrompt::SetShowDialogCallbackOverride(base::BindRepeating(
      [](std::unique_ptr<ExtensionInstallPromptShowParams> show_params,
         ExtensionInstallPrompt::DoneCallback done_callback,
         std::unique_ptr<extensions::InstallPromptData> prompt) {
        if (!g_extensions_host) {
          std::move(done_callback)
              .Run(ExtensionInstallPrompt::DoneCallbackPayload(
                  ExtensionInstallPrompt::Result::ABORTED));
          return;
        }
        g_extensions_host->ShowInstallPrompt(std::move(show_params),
                                             std::move(done_callback),
                                             std::move(prompt));
      }));
}

BrowsishExtensionsHost::~BrowsishExtensionsHost() {
  ExtensionInstallPrompt::SetShowDialogCallbackOverride(
      ExtensionInstallPrompt::ShowDialogCallback());
  if (observing_action_dispatcher_) {
    if (auto* dispatcher =
            extensions::ExtensionActionDispatcher::Get(profile_)) {
      dispatcher->RemoveObserver(this);
    }
  }
  for (auto& [id, pending] : pending_prompts_) {
    if (pending.done) {
      std::move(pending.done)
          .Run(ExtensionInstallPrompt::DoneCallbackPayload(
              ExtensionInstallPrompt::Result::ABORTED));
    }
  }
  pending_prompts_.clear();
  if (g_extensions_host == this) {
    g_extensions_host = nullptr;
  }
}

content::ServiceWorkerContext* BrowsishExtensionsHost::service_worker_context()
    const {
  return profile_->GetDefaultStoragePartition()->GetServiceWorkerContext();
}

const extensions::Extension* BrowsishExtensionsHost::FindEnabled(
    const std::string& id) const {
  return extensions::ExtensionRegistry::Get(profile_)
      ->enabled_extensions()
      .GetByID(id);
}

const extensions::Extension* BrowsishExtensionsHost::FindAny(
    const std::string& id) const {
  return extensions::ExtensionRegistry::Get(profile_)->GetExtensionById(
      id, extensions::ExtensionRegistry::EVERYTHING);
}

bool BrowsishExtensionsHost::IsServiceWorkerRunning(
    const extensions::Extension& extension) const {
  for (const auto& [version_id, ext_id] : running_workers_) {
    if (ext_id == extension.id()) {
      return true;
    }
  }
  return false;
}

bool BrowsishExtensionsHost::HandleCommand(const std::string& cmd,
                                           const std::string& req_id,
                                           const base::DictValue& args) {
  if (cmd == "list_extensions") {
    HandleListExtensions(req_id, args);
  } else if (cmd == "install_crx") {
    HandleInstallCrx(req_id, args);
  } else if (cmd == "set_extension_enabled") {
    HandleSetEnabled(req_id, args);
  } else if (cmd == "uninstall_extension") {
    HandleUninstall(req_id, args);
  } else if (cmd == "load_unpacked") {
    HandleLoadUnpacked(req_id, args);
  } else if (cmd == "reload_extension") {
    HandleReload(req_id, args);
  } else if (cmd == "get_extension") {
    HandleGetExtension(req_id, args);
  } else if (cmd == "click_extension_action") {
    HandleClickAction(req_id, args);
  } else if (cmd == "close_extension_popup") {
    HandleClosePopup(req_id, args);
  } else if (cmd == "set_extension_pinned") {
    HandleSetPinned(req_id, args);
  } else if (cmd == "run_extension_command") {
    HandleRunCommand(req_id, args);
  } else if (cmd == "extension_context_menu") {
    HandleContextMenu(req_id, args);
  } else if (cmd == "set_extension_site_access") {
    HandleSetSiteAccess(req_id, args);
  } else if (cmd == "toggle_extension_side_panel") {
    HandleToggleSidePanel(req_id, args);
  } else if (cmd == "open_extension_options") {
    HandleOpenOptions(req_id, args);
  } else if (cmd == "extension_service_worker") {
    HandleServiceWorker(req_id, args);
  } else if (cmd == "list_extension_surfaces") {
    HandleListSurfaces(req_id, args);
  } else {
    return false;
  }
  return true;
}

base::DictValue BrowsishExtensionsHost::SerializeExtension(
    const extensions::Extension& ext,
    bool enabled,
    content::WebContents* web_contents) {
  base::DictValue item;
  item.Set("id", ext.id());
  item.Set("name", ext.name());
  item.Set("version", ext.VersionString());
  const std::string* desc = ext.manifest()->FindStringPath("description");
  item.Set("description", desc ? *desc : std::string());
  item.Set("enabled", enabled);
  item.Set("manifest_version", ext.manifest_version());
  item.Set("location", LocationName(ext.location()));
  item.Set("is_component",
           extensions::Manifest::IsComponentLocation(ext.location()));
  if (extensions::Manifest::IsUnpackedLocation(ext.location())) {
    item.Set("path", ext.path().AsUTF8Unsafe());
  }
  item.Set("url", ext.url().spec());
  item.Set("vault", IsVaultExtension(ext.id()));

  base::ListValue permissions;
  for (const std::string& name :
       ext.permissions_data()->active_permissions().GetAPIsAsStrings()) {
    permissions.Append(name);
  }
  item.Set("permissions", std::move(permissions));
  base::ListValue hosts;
  for (const URLPattern& pattern :
       ext.permissions_data()->active_permissions().explicit_hosts()) {
    hosts.Append(pattern.GetAsString());
  }
  item.Set("host_permissions", std::move(hosts));

  base::ListValue warnings;
  for (const extensions::InstallWarning& warning : ext.install_warnings()) {
    warnings.Append(warning.message);
  }
  item.Set("install_warnings", std::move(warnings));

  const GURL& options_url = extensions::OptionsPageInfo::GetOptionsPage(&ext);
  if (options_url.is_valid()) {
    item.Set("options_url", options_url.spec());
  }
  std::string icon = ReadManifestIconDataUrl(ext);
  if (!icon.empty()) {
    item.Set("icon_data_url", std::move(icon));
  }

  const int tab_id =
      web_contents ? extensions::ExtensionTabUtil::GetTabId(web_contents)
                   : extensions::ExtensionAction::kDefaultTabId;
  if (auto* mgr = extensions::ExtensionActionManager::Get(profile_)) {
    if (extensions::ExtensionAction* action = mgr->GetExtensionAction(ext)) {
      base::DictValue a;
      a.Set("title", action->GetTitle(tab_id));
      a.Set("badge_text", action->GetDisplayBadgeText(tab_id));
      a.Set("badge_background_color",
            ColorToCss(action->GetBadgeBackgroundColor(tab_id)));
      a.Set("badge_text_color", ColorToCss(action->GetBadgeTextColor(tab_id)));
      a.Set("enabled", action->GetIsVisible(tab_id));
      GURL popup = action->GetPopupUrl(tab_id);
      if (popup.is_valid()) {
        a.Set("popup_url", popup.spec());
      }
      std::string action_icon =
          ImageToDataUrl(action->GetExplicitlySetIcon(tab_id));
      if (action_icon.empty()) {
        action_icon = ImageToDataUrl(action->GetDeclarativeIcon(tab_id));
      }
      if (action_icon.empty()) {
        action_icon = ImageToDataUrl(action->GetDefaultIconImage());
      }
      if (!action_icon.empty()) {
        a.Set("icon_data_url", std::move(action_icon));
      }
      if (auto* model = ToolbarActionsModel::Get(profile_)) {
        a.Set("pinned", model->IsActionPinned(ext.id()));
      }
      item.Set("action", std::move(a));
    }
  }

  base::ListValue commands;
  if (auto* command_service = extensions::CommandService::Get(profile_)) {
    ui::CommandMap named;
    command_service->GetNamedCommands(
        ext.id(), extensions::CommandService::ACTIVE_OR_USER_MODIFIED,
        extensions::CommandService::ANY_SCOPE, &named);
    for (const auto& [name, command] : named) {
      commands.Append(SerializeCommand(command, name));
    }
    extensions::Command action_command;
    bool active = false;
    if (command_service->GetExtensionActionCommand(
            ext.id(), extensions::ActionInfo::Type::kAction,
            extensions::CommandService::ACTIVE_OR_USER_MODIFIED,
            &action_command, &active)) {
      commands.Append(
          SerializeCommand(action_command, action_command.command_name()));
    }
  }
  item.Set("commands", std::move(commands));

  if (web_contents) {
    const GURL& url = web_contents->GetLastCommittedURL();
    base::DictValue site;
    site.Set("url", url.spec());
    if (auto* permissions_manager =
            extensions::PermissionsManager::Get(profile_)) {
      site.Set("access",
               SiteAccessName(
                   permissions_manager->GetUserSiteAccess(ext, url)));
    }
    extensions::SitePermissionsHelper helper(profile_);
    site.Set("interaction", SiteInteractionName(helper.GetSiteInteraction(
                                ext, web_contents)));
    item.Set("site_access", std::move(site));
  }

  if (extensions::BackgroundInfo::IsServiceWorkerBased(&ext)) {
    base::DictValue sw;
    sw.Set("script",
           extensions::BackgroundInfo::GetBackgroundServiceWorkerScriptURL(&ext)
               .spec());
    sw.Set("running", IsServiceWorkerRunning(ext));
    item.Set("service_worker", std::move(sw));
  }
  return item;
}

void BrowsishExtensionsHost::HandleListExtensions(
    const std::string& req_id,
    const base::DictValue& args) {
  content::WebContents* wc = delegate_->WebContentsForTarget(FindTabIdArg(args));
  auto* registry = extensions::ExtensionRegistry::Get(profile_);
  base::ListValue list;
  for (const auto& ext : registry->enabled_extensions()) {
    if (!extensions::Manifest::IsComponentLocation(ext->location())) {
      list.Append(SerializeExtension(*ext, true, wc));
    }
  }
  for (const auto& ext : registry->disabled_extensions()) {
    if (!extensions::Manifest::IsComponentLocation(ext->location())) {
      list.Append(SerializeExtension(*ext, false, wc));
    }
  }
  base::DictValue res;
  res.Set("ok", true);
  res.Set("extensions", std::move(list));
  delegate_->ReplyHostCmd(req_id, std::move(res));
}

void BrowsishExtensionsHost::HandleInstallCrx(const std::string& req_id,
                                              const base::DictValue& args) {
  const std::string* path_str = args.FindString("path");
  if (!path_str || path_str->empty()) {
    delegate_->ReplyHostError(req_id, "missing path");
    return;
  }
  scoped_refptr<extensions::CrxInstaller> installer =
      extensions::CrxInstaller::CreateSilent(profile_);
  installer->set_allow_silent_install(true);
  installer->set_off_store_install_allow_reason(
      extensions::CrxInstaller::OffStoreInstallAllowedFromSettingsPage);
  installer->AddInstallerCallback(base::BindOnce(
      [](base::WeakPtr<BrowsishExtensionsHost> self, std::string rid,
         scoped_refptr<extensions::CrxInstaller> inst,
         const std::optional<extensions::CrxInstallError>& err) {
        if (!self) {
          return;
        }
        if (err.has_value()) {
          self->delegate_->ReplyHostError(rid,
                                          base::UTF16ToUTF8(err->message()));
          return;
        }
        base::DictValue res;
        res.Set("ok", true);
        if (inst && inst->extension()) {
          extensions::ExtensionRegistrar::Get(self->profile_)
              ->EnableExtension(inst->extension()->id());
          res.Set("extension",
                  self->SerializeExtension(
                      *inst->extension(), true,
                      self->delegate_->WebContentsForTarget(std::nullopt)));
        }
        self->delegate_->ReplyHostCmd(rid, std::move(res));
      },
      weak_factory_.GetWeakPtr(), req_id, installer));
  installer->InstallCrx(base::FilePath::FromUTF8Unsafe(*path_str));
}

void BrowsishExtensionsHost::HandleSetEnabled(const std::string& req_id,
                                              const base::DictValue& args) {
  const std::string* id = args.FindString("id");
  std::optional<bool> enabled = args.FindBool("enabled");
  if (!id || !enabled.has_value()) {
    delegate_->ReplyHostError(req_id, "missing id or enabled");
    return;
  }
  if (!FindAny(*id)) {
    delegate_->ReplyHostError(req_id, "extension not found");
    return;
  }
  auto* registrar = extensions::ExtensionRegistrar::Get(profile_);
  if (*enabled) {
    registrar->EnableExtension(*id);
  } else {
    registrar->DisableExtension(
        *id, {extensions::disable_reason::DISABLE_USER_ACTION});
  }
  // Chrome ignores the request when policy decides (a force-installed
  // extension stays enabled), so report what it did, not what was asked.
  if ((FindEnabled(*id) != nullptr) != *enabled) {
    std::u16string why;
    extensions::ExtensionSystem::Get(profile_)
        ->management_policy()
        ->UserMayModifySettings(FindAny(*id), &why);
    delegate_->ReplyHostError(
        req_id, !why.empty() ? base::UTF16ToUTF8(why)
                : *enabled  ? "Chrome kept the extension disabled"
                            : "Chrome kept the extension enabled");
    return;
  }
  base::DictValue res;
  res.Set("ok", true);
  res.Set("id", *id);
  res.Set("enabled", *enabled);
  delegate_->ReplyHostCmd(req_id, std::move(res));
}

void BrowsishExtensionsHost::HandleUninstall(const std::string& req_id,
                                             const base::DictValue& args) {
  const std::string* id = args.FindString("id");
  if (!id) {
    delegate_->ReplyHostError(req_id, "missing id");
    return;
  }
  if (!FindAny(*id)) {
    delegate_->ReplyHostError(req_id, "extension not found");
    return;
  }
  std::u16string err;
  if (!extensions::ExtensionRegistrar::Get(profile_)->UninstallExtension(
          *id, extensions::UNINSTALL_REASON_USER_INITIATED, &err)) {
    delegate_->ReplyHostError(
        req_id, err.empty() ? "uninstall failed" : base::UTF16ToUTF8(err));
    return;
  }
  base::DictValue res;
  res.Set("ok", true);
  res.Set("id", *id);
  delegate_->ReplyHostCmd(req_id, std::move(res));
}

void BrowsishExtensionsHost::HandleLoadUnpacked(const std::string& req_id,
                                                const base::DictValue& args) {
  const std::string* path_str = args.FindString("path");
  if (!path_str || path_str->empty()) {
    delegate_->ReplyHostError(req_id, "missing path");
    return;
  }
  const base::FilePath path = base::FilePath::FromUTF8Unsafe(*path_str);
  scoped_refptr<extensions::UnpackedInstaller> installer =
      extensions::UnpackedInstaller::Create(profile_);
  installer->set_be_noisy_on_failure(false);
  installer->set_completion_callback(base::BindOnce(
      [](base::WeakPtr<BrowsishExtensionsHost> self, std::string rid,
         const extensions::Extension* ext, const base::FilePath& loaded_path,
         const std::u16string& err) {
        if (!self) {
          return;
        }
        if (!ext || !err.empty()) {
          self->delegate_->ReplyHostError(
              rid, err.empty() ? "failed to load unpacked extension"
                               : base::UTF16ToUTF8(err));
          return;
        }
        if (auto* registrar =
                extensions::ExtensionRegistrar::Get(self->profile_)) {
          registrar->EnableExtension(ext->id());
        }
        base::DictValue res;
        res.Set("ok", true);
        res.Set("extension", self->SerializeExtension(
                                 *ext, true,
                                 self->delegate_->WebContentsForTarget(
                                     std::nullopt)));
        self->delegate_->ReplyHostCmd(rid, std::move(res));
      },
      weak_factory_.GetWeakPtr(), req_id));
  installer->Load(path);
}

void BrowsishExtensionsHost::HandleReload(const std::string& req_id,
                                          const base::DictValue& args) {
  const std::string* id = args.FindString("id");
  const extensions::Extension* ext = id ? FindAny(*id) : nullptr;
  if (!ext) {
    delegate_->ReplyHostError(req_id, "extension not found");
    return;
  }
  if (!extensions::Manifest::IsUnpackedLocation(ext->location())) {
    delegate_->ReplyHostError(req_id,
                              "only unpacked extensions can be reloaded");
    return;
  }
  if (!FindEnabled(ext->id())) {
    delegate_->ReplyHostError(req_id, "enable the extension before reloading");
    return;
  }
  if (std::ranges::any_of(pending_loads_, [&](const PendingLoad& p) {
        return p.extension_id == ext->id();
      })) {
    delegate_->ReplyHostError(req_id,
                              "a reload of this extension is in progress");
    return;
  }
  pending_loads_.push_back({req_id, ext->path(), ext->id()});
  // A reload that neither loads nor fails (no load/error notification) must
  // not leave its request waiting forever or answer a later one.
  base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(
      FROM_HERE,
      base::BindOnce(&BrowsishExtensionsHost::ExpirePendingLoad,
                     weak_factory_.GetWeakPtr(), req_id),
      kReloadTimeout);
  // Same path as the Reload button in chrome://extensions: unload, re-read
  // the directory, and load again (keeping the extension id).
  extensions::ExtensionRegistrar::Get(profile_)
      ->ReloadExtensionWithQuietFailure(ext->id());
}

void BrowsishExtensionsHost::ExpirePendingLoad(const std::string& req_id) {
  auto it = std::ranges::find(pending_loads_, req_id, &PendingLoad::req_id);
  if (it == pending_loads_.end()) {
    return;
  }
  pending_loads_.erase(it);
  delegate_->ReplyHostError(req_id,
                            "the extension did not finish reloading in time");
}

void BrowsishExtensionsHost::FinishPendingLoad(
    const base::FilePath& path,
    const extensions::Extension* extension,
    const std::string& error) {
  for (auto it = pending_loads_.begin(); it != pending_loads_.end(); ++it) {
    const bool matches =
        (extension && it->extension_id == extension->id()) ||
        (!path.empty() && it->path == path);
    if (!matches) {
      continue;
    }
    PendingLoad pending = std::move(*it);
    pending_loads_.erase(it);
    if (!extension) {
      delegate_->ReplyHostError(pending.req_id, error);
      return;
    }
    base::DictValue res;
    res.Set("ok", true);
    res.Set("extension",
            SerializeExtension(*extension, true,
                               delegate_->WebContentsForTarget(std::nullopt)));
    delegate_->ReplyHostCmd(pending.req_id, std::move(res));
    return;
  }
}

void BrowsishExtensionsHost::HandleGetExtension(const std::string& req_id,
                                                const base::DictValue& args) {
  const std::string* id = args.FindString("id");
  const extensions::Extension* ext = id ? FindAny(*id) : nullptr;
  if (!ext) {
    delegate_->ReplyHostError(req_id, "extension not found");
    return;
  }
  base::DictValue res;
  res.Set("ok", true);
  res.Set("extension",
          SerializeExtension(*ext, FindEnabled(ext->id()) != nullptr,
                             delegate_->WebContentsForTarget(
                                 FindTabIdArg(args))));
  delegate_->ReplyHostCmd(req_id, std::move(res));
}

void BrowsishExtensionsHost::HandleClickAction(const std::string& req_id,
                                               const base::DictValue& args) {
  const std::string* id = args.FindString("id");
  const extensions::Extension* ext = id ? FindEnabled(*id) : nullptr;
  if (!ext) {
    delegate_->ReplyHostError(req_id, "enabled extension not found");
    return;
  }
  content::WebContents* wc = delegate_->WebContentsForTarget(FindTabIdArg(args));
  if (!wc) {
    delegate_->ReplyHostError(req_id, "no tab to run the action on");
    return;
  }
  BrowserWindowInterface* browser = delegate_->ActivateTab(wc);
  if (!browser) {
    delegate_->ReplyHostError(req_id, "target is not a browser tab");
    return;
  }
  ExtensionsContainer* container = ExtensionsContainer::From(*browser);
  ToolbarActionViewModel* action =
      container ? container->GetActionForId(ext->id()) : nullptr;
  if (!action) {
    delegate_->ReplyHostError(req_id,
                              "extension has no toolbar action in this window");
    return;
  }

  // Exactly what clicking the toolbar button does: RunAction() grants
  // activeTab to the current tab, then shows the popup, toggles the side
  // panel, or dispatches action.onClicked.
  action->ExecuteUserAction(
      ToolbarActionViewModel::InvocationSource::kToolbarButton);

  base::DictValue res;
  res.Set("ok", true);
  res.Set("id", ext->id());
  if (std::optional<uint64_t> target = delegate_->TargetIdForWebContents(wc)) {
    res.Set("tab_id", static_cast<int>(*target));
  }
  std::string result = "clicked";
  for (extensions::ExtensionHost* host :
       extensions::ExtensionHostRegistry::Get(profile_)->GetHostsForExtension(
           ext->id())) {
    if (host->extension_host_type() !=
        extensions::mojom::ViewType::kExtensionPopup) {
      continue;
    }
    MaybeAdoptHost(host);
    result = "popup";
    if (std::optional<uint64_t> popup_target =
            delegate_->TargetIdForWebContents(host->host_contents())) {
      res.Set("popup_tab_id", static_cast<int>(*popup_target));
    }
    res.Set("popup_url", host->initial_url().spec());
  }
  res.Set("result", result);
  delegate_->ReplyHostCmd(req_id, std::move(res));
}

void BrowsishExtensionsHost::HandleClosePopup(const std::string& req_id,
                                              const base::DictValue& args) {
  content::WebContents* wc = delegate_->WebContentsForTarget(std::nullopt);
  BrowserWindowInterface* browser = wc ? delegate_->ActivateTab(wc) : nullptr;
  ExtensionsContainer* container =
      browser ? ExtensionsContainer::From(*browser) : nullptr;
  if (!container) {
    delegate_->ReplyHostError(req_id, "no browser window");
    return;
  }
  // The toolbar's own dismissal, as when focus moves outside the popup.
  container->HideActivePopup();
  base::DictValue res;
  res.Set("ok", true);
  delegate_->ReplyHostCmd(req_id, std::move(res));
}

void BrowsishExtensionsHost::HandleSetPinned(const std::string& req_id,
                                             const base::DictValue& args) {
  const std::string* id = args.FindString("id");
  std::optional<bool> pinned = args.FindBool("pinned");
  const extensions::Extension* ext = id ? FindEnabled(*id) : nullptr;
  if (!ext || !pinned) {
    delegate_->ReplyHostError(req_id, "missing enabled extension or pinned");
    return;
  }
  ToolbarActionsModel* model = ToolbarActionsModel::Get(profile_);
  if (!model || !model->HasAction(ext->id())) {
    delegate_->ReplyHostError(req_id, "extension has no toolbar action");
    return;
  }
  model->SetActionVisibility(ext->id(), *pinned);
  base::DictValue res;
  res.Set("ok", true);
  res.Set("id", ext->id());
  res.Set("pinned", model->IsActionPinned(ext->id()));
  delegate_->ReplyHostCmd(req_id, std::move(res));
}

void BrowsishExtensionsHost::HandleRunCommand(const std::string& req_id,
                                              const base::DictValue& args) {
  const std::string* id = args.FindString("id");
  const std::string* name = args.FindString("command");
  const extensions::Extension* ext = id ? FindEnabled(*id) : nullptr;
  if (!ext || !name) {
    delegate_->ReplyHostError(req_id, "missing enabled extension or command");
    return;
  }
  auto* command_service = extensions::CommandService::Get(profile_);
  std::optional<ui::Accelerator> accelerator;
  ui::CommandMap named;
  command_service->GetNamedCommands(ext->id(),
                                    extensions::CommandService::ACTIVE,
                                    extensions::CommandService::ANY_SCOPE,
                                    &named);
  if (auto it = named.find(*name); it != named.end()) {
    accelerator = it->second.accelerator();
  } else {
    extensions::Command action_command;
    bool active = false;
    if (command_service->GetExtensionActionCommand(
            ext->id(), extensions::ActionInfo::Type::kAction,
            extensions::CommandService::ACTIVE, &action_command, &active) &&
        action_command.command_name() == *name) {
      accelerator = action_command.accelerator();
    }
  }
  if (!accelerator || accelerator->key_code() == ui::VKEY_UNKNOWN) {
    delegate_->ReplyHostError(
        req_id, "command not found or has no active keyboard shortcut");
    return;
  }
  content::WebContents* wc = delegate_->WebContentsForTarget(FindTabIdArg(args));
  BrowserWindowInterface* browser = wc ? delegate_->ActivateTab(wc) : nullptr;
  views::Widget* widget =
      browser && browser->GetWindow()
          ? views::Widget::GetWidgetForNativeWindow(
                browser->GetWindow()->GetNativeWindow())
          : nullptr;
  views::FocusManager* focus_manager =
      widget ? widget->GetFocusManager() : nullptr;
  if (!focus_manager) {
    delegate_->ReplyHostError(req_id, "no browser window focus manager");
    return;
  }
  // The browser window's accelerator dispatch, as when the key combination
  // reaches the window: extension keybindings are registered here.
  const bool handled = focus_manager->ProcessAccelerator(*accelerator);
  base::DictValue res;
  res.Set("ok", true);
  res.Set("handled", handled);
  res.Set("accelerator", SerializeAccelerator(*accelerator));
  delegate_->ReplyHostCmd(req_id, std::move(res));
}

void BrowsishExtensionsHost::HandleContextMenu(const std::string& req_id,
                                               const base::DictValue& args) {
  content::WebContents* wc = delegate_->WebContentsForTarget(FindTabIdArg(args));
  if (!wc) {
    delegate_->ReplyHostError(req_id, "no tab");
    return;
  }
  PendingContextMenu pending;
  pending.req_id = req_id;
  pending.tab_id = delegate_->TargetIdForWebContents(wc).value_or(0);
  if (const std::string* ext = args.FindString("extension_id")) {
    pending.extension_id = *ext;
  }
  if (const std::string* item = args.FindString("item_id")) {
    pending.execute_item_id = *item;
  }

  const std::string* context = args.FindString("context");
  if (context && *context == "action") {
    // Toolbar action context menu: items with contexts ["action"], built for
    // the current page as ExtensionContextMenuModel does.
    content::ContextMenuParams params;
    params.page_url = wc->GetLastCommittedURL();
    params.frame_url = params.page_url;
    ReplyContextMenu(pending, wc, wc->GetPrimaryMainFrame(), params,
                     /*is_action_menu=*/true);
    return;
  }

  if (pending_context_menu_) {
    delegate_->ReplyHostError(req_id, "another context menu request is active");
    return;
  }
  std::optional<double> x = args.FindDouble("x");
  std::optional<double> y = args.FindDouble("y");
  content::RenderWidgetHostView* view = wc->GetRenderWidgetHostView();
  if (!x || !y || !view) {
    delegate_->ReplyHostError(req_id, "missing x/y or no rendered page");
    return;
  }
  delegate_->ActivateTab(wc);
  pending_context_menu_ = std::move(pending);
  RenderViewContextMenu::RegisterMenuShownCallbackForTesting(base::BindOnce(
      &BrowsishExtensionsHost::OnContextMenuShown,
      weak_factory_.GetWeakPtr()));
  context_menu_timer_.Start(FROM_HERE, kContextMenuTimeout, this,
                            &BrowsishExtensionsHost::OnContextMenuTimeout);

  // A real right click: the renderer runs hit testing, fires `contextmenu`,
  // and asks the browser to show the context menu with real params.
  const gfx::PointF point(static_cast<float>(*x), static_cast<float>(*y));
  content::RenderWidgetHost* widget = view->GetRenderWidgetHost();
  const base::TimeTicks now = base::TimeTicks::Now();
  blink::WebMouseEvent down(blink::WebInputEvent::Type::kMouseDown, point,
                            point, blink::WebPointerProperties::Button::kRight,
                            1, blink::WebInputEvent::kRightButtonDown, now);
  widget->ForwardMouseEvent(down);
  blink::WebMouseEvent up(blink::WebInputEvent::Type::kMouseUp, point, point,
                          blink::WebPointerProperties::Button::kRight, 1, 0,
                          now);
  widget->ForwardMouseEvent(up);
}

void BrowsishExtensionsHost::OnContextMenuShown(RenderViewContextMenu* menu) {
  context_menu_timer_.Stop();
  if (!pending_context_menu_) {
    return;
  }
  PendingContextMenu pending = std::move(*pending_context_menu_);
  pending_context_menu_.reset();
  const content::ContextMenuParams params = menu->params();
  content::RenderFrameHost* frame = menu->GetRenderFrameHost();
  content::WebContents* wc =
      frame ? content::WebContents::FromRenderFrameHost(frame) : nullptr;
  // The native menu is invisible in headless mode. This runs while the menu is
  // opening, so dismiss it afterwards, as a click outside it would.
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce([] {
        if (views::MenuController* controller =
                views::MenuController::GetActiveInstance()) {
          controller->Cancel(views::MenuController::ExitType::kAll);
        }
      }));
  ReplyContextMenu(pending, wc, frame, params, /*is_action_menu=*/false);
}

void BrowsishExtensionsHost::OnContextMenuTimeout() {
  if (!pending_context_menu_) {
    return;
  }
  const std::string req_id = pending_context_menu_->req_id;
  pending_context_menu_.reset();
  delegate_->ReplyHostError(
      req_id,
      "no context menu was shown (the page may have cancelled the "
      "contextmenu event)");
}

void BrowsishExtensionsHost::ReplyContextMenu(
    const PendingContextMenu& pending,
    content::WebContents* wc,
    content::RenderFrameHost* frame,
    const content::ContextMenuParams& params,
    bool is_action_menu) {
  if (!wc || !frame) {
    delegate_->ReplyHostError(pending.req_id, "tab went away");
    return;
  }
  NullMenuDelegate menu_delegate;
  ui::SimpleMenuModel model(&menu_delegate);
  // The page menu shows items whose contexts match the right-click; the
  // toolbar action menu shows "action" (and "all") items, as in
  // ExtensionContextMenuModel.
  auto filter =
      is_action_menu
          ? base::BindRepeating([](const extensions::MenuItem* item) {
              const extensions::MenuItem::ContextList& contexts =
                  item->contexts();
              return contexts.Contains(extensions::MenuItem::ALL) ||
                     contexts.Contains(extensions::MenuItem::ACTION);
            })
          : base::BindRepeating(
                extensions::context_menu_helpers::MenuItemMatchesParams,
                params);
  extensions::ContextMenuMatcher matcher(profile_, &menu_delegate, &model,
                                         std::move(filter));
  int index = 0;
  for (const auto& ext :
       extensions::ExtensionRegistry::Get(profile_)->enabled_extensions()) {
    if (!pending.extension_id.empty() && ext->id() != pending.extension_id) {
      continue;
    }
    matcher.AppendExtensionItems(extensions::MenuItem::ExtensionKey(ext->id()),
                                 params.selection_text, &index,
                                 is_action_menu);
  }
  const std::map<int, extensions::MenuItem::Id> id_map =
      matcher.extension_item_map();

  base::DictValue res;
  res.Set("ok", true);
  base::DictValue p;
  p.Set("page_url", params.page_url.spec());
  p.Set("frame_url", params.frame_url.spec());
  p.Set("link_url", params.link_url.spec());
  p.Set("src_url", params.src_url.spec());
  p.Set("selection_text", base::UTF16ToUTF8(params.selection_text));
  p.Set("is_editable", params.is_editable);
  res.Set("params", std::move(p));
  base::ListValue items;
  SerializeMenuModel(&model, id_map, &items);
  res.Set("items", std::move(items));

  if (!pending.execute_item_id.empty()) {
    std::optional<int> command_id;
    for (const auto& [cmd, item_id] : id_map) {
      if (MenuItemIdString(item_id) == pending.execute_item_id &&
          (pending.extension_id.empty() ||
           item_id.extension_key.extension_id == pending.extension_id)) {
        command_id = cmd;
        break;
      }
    }
    if (!command_id) {
      delegate_->ReplyHostError(pending.req_id,
                                "context menu item not shown for this target");
      return;
    }
    if (!matcher.IsCommandIdEnabled(*command_id)) {
      delegate_->ReplyHostError(pending.req_id, "context menu item disabled");
      return;
    }
    // Same as choosing the item in the real menu: dispatches
    // contextMenus.onClicked and grants activeTab.
    matcher.ExecuteCommand(*command_id, wc, frame, params);
    res.Set("clicked", pending.execute_item_id);
  }
  delegate_->ReplyHostCmd(pending.req_id, std::move(res));
}

void BrowsishExtensionsHost::HandleSetSiteAccess(const std::string& req_id,
                                                 const base::DictValue& args) {
  const std::string* id = args.FindString("id");
  const std::string* access_name = args.FindString("access");
  const extensions::Extension* ext = id ? FindEnabled(*id) : nullptr;
  std::optional<extensions::PermissionsManager::UserSiteAccess> access =
      access_name ? ParseSiteAccess(*access_name) : std::nullopt;
  if (!ext || !access) {
    delegate_->ReplyHostError(
        req_id,
        "missing enabled extension or access (on_click|on_site|on_all_sites)");
    return;
  }
  content::WebContents* wc = delegate_->WebContentsForTarget(FindTabIdArg(args));
  if (!wc) {
    delegate_->ReplyHostError(req_id, "no tab");
    return;
  }
  auto* permissions_manager = extensions::PermissionsManager::Get(profile_);
  if (!permissions_manager->CanUserSelectSiteAccess(
          *ext, wc->GetLastCommittedURL(), *access)) {
    delegate_->ReplyHostError(
        req_id, "this site access cannot be selected for the extension here");
    return;
  }
  // What the site access menu in the extensions menu does.
  extensions::SitePermissionsHelper(profile_).UpdateSiteAccess(
      *ext, wc, *access, wc->GetPrimaryMainFrame()->GetLastCommittedOrigin());
  base::DictValue res;
  res.Set("ok", true);
  res.Set("extension", SerializeExtension(*ext, true, wc));
  delegate_->ReplyHostCmd(req_id, std::move(res));
}

void BrowsishExtensionsHost::HandleToggleSidePanel(
    const std::string& req_id,
    const base::DictValue& args) {
  const std::string* id = args.FindString("id");
  const extensions::Extension* ext = id ? FindEnabled(*id) : nullptr;
  if (!ext) {
    delegate_->ReplyHostError(req_id, "enabled extension not found");
    return;
  }
  content::WebContents* wc = delegate_->WebContentsForTarget(FindTabIdArg(args));
  BrowserWindowInterface* browser = wc ? delegate_->ActivateTab(wc) : nullptr;
  if (!browser) {
    delegate_->ReplyHostError(req_id, "no browser window");
    return;
  }
  extensions::side_panel_util::ToggleExtensionSidePanel(browser, ext->id());
  base::DictValue res;
  res.Set("ok", true);
  delegate_->ReplyHostCmd(req_id, std::move(res));
}

void BrowsishExtensionsHost::HandleOpenOptions(const std::string& req_id,
                                               const base::DictValue& args) {
  const std::string* id = args.FindString("id");
  const extensions::Extension* ext = id ? FindEnabled(*id) : nullptr;
  if (!ext) {
    delegate_->ReplyHostError(req_id, "enabled extension not found");
    return;
  }
  content::WebContents* wc = delegate_->WebContentsForTarget(std::nullopt);
  BrowserWindowInterface* browser = wc ? delegate_->ActivateTab(wc) : nullptr;
  if (!browser ||
      !extensions::ExtensionTabUtil::OpenOptionsPage(ext, browser)) {
    delegate_->ReplyHostError(req_id, "extension has no options page");
    return;
  }
  base::DictValue res;
  res.Set("ok", true);
  delegate_->ReplyHostCmd(req_id, std::move(res));
}

void BrowsishExtensionsHost::HandleServiceWorker(const std::string& req_id,
                                                 const base::DictValue& args) {
  const std::string* id = args.FindString("id");
  const std::string* op = args.FindString("op");
  const extensions::Extension* ext = id ? FindEnabled(*id) : nullptr;
  if (!ext || !op) {
    delegate_->ReplyHostError(req_id, "missing enabled extension or op");
    return;
  }
  if (!extensions::BackgroundInfo::IsServiceWorkerBased(ext)) {
    delegate_->ReplyHostError(req_id, "extension has no service worker");
    return;
  }
  content::ServiceWorkerContext* sw = service_worker_context();
  const GURL scope = ext->url();
  const blink::StorageKey key =
      blink::StorageKey::CreateFirstParty(url::Origin::Create(scope));
  if (*op == "stop") {
    // As the "Stop" button in chrome://serviceworker-internals.
    sw->StopAllServiceWorkersForStorageKey(key);
    base::DictValue res;
    res.Set("ok", true);
    delegate_->ReplyHostCmd(req_id, std::move(res));
    return;
  }
  if (*op == "start") {
    auto [on_started, on_failed] = base::SplitOnceCallback(base::BindOnce(
        [](base::WeakPtr<BrowsishExtensionsHost> self, std::string rid,
           bool started) {
          if (!self) {
            return;
          }
          if (!started) {
            self->delegate_->ReplyHostError(rid,
                                            "failed to start service worker");
            return;
          }
          base::DictValue res;
          res.Set("ok", true);
          self->delegate_->ReplyHostCmd(rid, std::move(res));
        },
        weak_factory_.GetWeakPtr(), req_id));
    sw->StartWorkerForScope(
        scope, key,
        base::BindOnce(
            [](base::OnceCallback<void(bool)> done, int64_t,
               content::ChildProcessId, int,
               const blink::ServiceWorkerToken&) {
              std::move(done).Run(true);
            },
            std::move(on_started)),
        base::BindOnce(
            [](base::OnceCallback<void(bool)> done,
               content::StatusCodeResponse) { std::move(done).Run(false); },
            std::move(on_failed)));
    return;
  }
  if (*op == "status") {
    base::DictValue res;
    res.Set("ok", true);
    res.Set("running", IsServiceWorkerRunning(*ext));
    delegate_->ReplyHostCmd(req_id, std::move(res));
    return;
  }
  delegate_->ReplyHostError(req_id, "op must be start, stop or status");
}

void BrowsishExtensionsHost::HandleListSurfaces(const std::string& req_id,
                                                const base::DictValue& args) {
  const std::string* filter = args.FindString("id");
  base::ListValue surfaces;
  for (const auto& ext :
       extensions::ExtensionRegistry::Get(profile_)->enabled_extensions()) {
    if (filter && !filter->empty() && ext->id() != *filter) {
      continue;
    }
    for (extensions::ExtensionHost* host :
         extensions::ExtensionHostRegistry::Get(profile_)
             ->GetHostsForExtension(ext->id())) {
      TargetKind kind;
      switch (host->extension_host_type()) {
        case extensions::mojom::ViewType::kExtensionPopup:
          kind = TargetKind::kExtensionPopup;
          break;
        case extensions::mojom::ViewType::kExtensionSidePanel:
          kind = TargetKind::kExtensionSidePanel;
          break;
        case extensions::mojom::ViewType::kOffscreenDocument:
          kind = TargetKind::kOffscreenDocument;
          break;
        default:
          continue;
      }
      MaybeAdoptHost(host);
      base::DictValue s;
      s.Set("kind", TargetKindName(kind));
      s.Set("extension_id", ext->id());
      s.Set("url", host->GetLastCommittedURL().is_valid()
                       ? host->GetLastCommittedURL().spec()
                       : host->initial_url().spec());
      if (std::optional<uint64_t> target =
              delegate_->TargetIdForWebContents(host->host_contents())) {
        s.Set("tab_id", static_cast<int>(*target));
      }
      surfaces.Append(std::move(s));
    }
    if (extensions::BackgroundInfo::IsServiceWorkerBased(ext.get())) {
      base::DictValue s;
      s.Set("kind", "service_worker");
      s.Set("extension_id", ext->id());
      s.Set("url",
            extensions::BackgroundInfo::GetBackgroundServiceWorkerScriptURL(
                ext.get())
                .spec());
      s.Set("running", IsServiceWorkerRunning(*ext));
      surfaces.Append(std::move(s));
    }
  }
  base::DictValue res;
  res.Set("ok", true);
  res.Set("surfaces", std::move(surfaces));
  delegate_->ReplyHostCmd(req_id, std::move(res));
}

void BrowsishExtensionsHost::MaybeAdoptHost(extensions::ExtensionHost* host) {
  if (!host || !host->host_contents()) {
    return;
  }
  switch (host->extension_host_type()) {
    case extensions::mojom::ViewType::kExtensionPopup:
      delegate_->AdoptWebContents(host->host_contents(),
                                  TargetKind::kExtensionPopup,
                                  host->extension_id(), /*activate=*/true);
      break;
    case extensions::mojom::ViewType::kExtensionSidePanel:
      delegate_->AdoptWebContents(host->host_contents(),
                                  TargetKind::kExtensionSidePanel,
                                  host->extension_id(), /*activate=*/false);
      break;
    case extensions::mojom::ViewType::kOffscreenDocument:
      delegate_->AdoptWebContents(host->host_contents(),
                                  TargetKind::kOffscreenDocument,
                                  host->extension_id(), /*activate=*/false);
      break;
    default:
      break;
  }
}

void BrowsishExtensionsHost::OnExtensionHostRenderProcessReady(
    content::BrowserContext* browser_context,
    extensions::ExtensionHost* host) {
  MaybeAdoptHost(host);
}

void BrowsishExtensionsHost::OnExtensionHostDocumentElementAvailable(
    content::BrowserContext* browser_context,
    extensions::ExtensionHost* host) {
  MaybeAdoptHost(host);
}

void BrowsishExtensionsHost::OnExtensionHostRegistryShutdown(
    extensions::ExtensionHostRegistry* registry) {
  host_registry_observation_.Reset();
}

void BrowsishExtensionsHost::OnExtensionActionUpdated(
    extensions::ExtensionAction* extension_action,
    content::WebContents* web_contents,
    content::BrowserContext* browser_context) {
  if (browser_context != profile_) {
    return;
  }
  const extensions::Extension* ext =
      FindEnabled(extension_action->extension_id());
  if (!ext) {
    return;
  }
  base::DictValue ev;
  ev.Set("event", "extension.action_updated");
  ev.Set("extension_id", ext->id());
  if (web_contents) {
    if (std::optional<uint64_t> target =
            delegate_->TargetIdForWebContents(web_contents)) {
      ev.Set("tab_id", static_cast<int>(*target));
    }
  }
  base::DictValue serialized = SerializeExtension(
      *ext, true,
      web_contents ? web_contents
                   : delegate_->WebContentsForTarget(std::nullopt));
  if (base::DictValue* action = serialized.FindDict("action")) {
    ev.Set("action", std::move(*action));
  }
  delegate_->EmitHostEvent(ev);
}

void BrowsishExtensionsHost::OnShuttingDown() {
  if (observing_action_dispatcher_) {
    if (auto* dispatcher =
            extensions::ExtensionActionDispatcher::Get(profile_)) {
      dispatcher->RemoveObserver(this);
    }
    observing_action_dispatcher_ = false;
  }
}

void BrowsishExtensionsHost::OnErrorAdded(
    const extensions::ExtensionError* error) {
  // Runtime errors also arrive as console messages from the page or service
  // worker (OnExtensionPageConsoleMessage / OnReportConsoleMessage); only
  // manifest problems are unique to the ErrorConsole.
  if (error->type() != extensions::ExtensionError::Type::kManifestError) {
    return;
  }
  EmitLog(error->extension_id(), "manifest", SeverityName(error->level()),
          base::UTF16ToUTF8(error->message()),
          base::UTF16ToUTF8(error->source()), 0, 0);
}

void BrowsishExtensionsHost::OnExtensionPageConsoleMessage(
    const url::Origin& origin,
    blink::mojom::ConsoleMessageLevel level,
    const std::u16string& message,
    int32_t line,
    const std::u16string& source) {
  if (origin.scheme() != extensions::kExtensionScheme) {
    return;
  }
  EmitLog(origin.host(), "extension_page", ConsoleLevelName(level),
          base::UTF16ToUTF8(message), base::UTF16ToUTF8(source), line, 0);
}

void BrowsishExtensionsHost::OnErrorConsoleDestroyed() {
  error_console_observation_.Reset();
}

void BrowsishExtensionsHost::OnLoadFailure(
    content::BrowserContext* browser_context,
    const base::FilePath& extension_path,
    const std::u16string& error) {
  const std::string message = base::UTF16ToUTF8(error);
  base::DictValue ev;
  ev.Set("event", "extension.load_failed");
  ev.Set("path", extension_path.AsUTF8Unsafe());
  ev.Set("error", message);
  delegate_->EmitHostEvent(ev);
  FinishPendingLoad(extension_path, nullptr, message);
}

void BrowsishExtensionsHost::OnExtensionLoaded(
    content::BrowserContext* browser_context,
    const extensions::Extension* extension) {
  FinishPendingLoad(extension->path(), extension, std::string());
}

void BrowsishExtensionsHost::OnExtensionUnloaded(
    content::BrowserContext* browser_context,
    const extensions::Extension* extension,
    extensions::UnloadedExtensionReason reason) {
  std::erase_if(running_workers_, [&](const auto& entry) {
    return entry.second == extension->id();
  });
}

void BrowsishExtensionsHost::OnVersionStartedRunning(
    int64_t version_id,
    const content::ServiceWorkerRunningInfo& running_info) {
  if (!running_info.scope.SchemeIs(extensions::kExtensionScheme)) {
    return;
  }
  const std::string ext_id(running_info.scope.host());
  running_workers_[version_id] = ext_id;
  EmitServiceWorkerState(ext_id, "running", version_id);
}

void BrowsishExtensionsHost::OnVersionStoppedRunning(int64_t version_id) {
  auto it = running_workers_.find(version_id);
  if (it == running_workers_.end()) {
    return;
  }
  const std::string ext_id = it->second;
  running_workers_.erase(it);
  EmitServiceWorkerState(ext_id, "stopped", version_id);
}

void BrowsishExtensionsHost::OnErrorReported(int64_t version_id,
                                             const GURL& scope,
                                             const ErrorInfo& info) {
  if (!scope.SchemeIs(extensions::kExtensionScheme)) {
    return;
  }
  EmitLog(std::string(scope.host()), "service_worker", "error",
          base::UTF16ToUTF8(info.error_message), info.source_url.spec(),
          info.line_number, info.column_number);
}

void BrowsishExtensionsHost::OnReportConsoleMessage(
    int64_t version_id,
    const GURL& scope,
    const content::ConsoleMessage& message) {
  if (!scope.SchemeIs(extensions::kExtensionScheme)) {
    return;
  }
  EmitLog(std::string(scope.host()), "service_worker",
          ConsoleLevelName(message.message_level),
          base::UTF16ToUTF8(message.message), message.source_url.spec(),
          message.line_number, 0);
}

void BrowsishExtensionsHost::OnDestruct(content::ServiceWorkerContext* context) {
  service_worker_observation_.Reset();
}

void BrowsishExtensionsHost::EmitLog(const std::string& extension_id,
                                     const std::string& source,
                                     const std::string& level,
                                     const std::string& message,
                                     const std::string& url,
                                     int line,
                                     int column) {
  base::DictValue ev;
  ev.Set("event", "extension.log");
  ev.Set("extension_id", extension_id);
  ev.Set("source", source);
  ev.Set("level", level);
  ev.Set("message", message);
  ev.Set("url", url);
  ev.Set("line", line);
  ev.Set("column", column);
  delegate_->EmitHostEvent(ev);
}

void BrowsishExtensionsHost::EmitServiceWorkerState(
    const std::string& extension_id,
    const std::string& state,
    int64_t version_id) {
  base::DictValue ev;
  ev.Set("event", "extension.service_worker");
  ev.Set("extension_id", extension_id);
  ev.Set("state", state);
  ev.Set("version_id", base::NumberToString(version_id));
  delegate_->EmitHostEvent(ev);
}

void BrowsishExtensionsHost::ShowInstallPrompt(
    std::unique_ptr<ExtensionInstallPromptShowParams> show_params,
    ExtensionInstallPrompt::DoneCallback done_callback,
    std::unique_ptr<extensions::InstallPromptData> prompt) {
  const std::string prompt_id =
      base::StringPrintf("%s%llu", kPromptPrefix,
                         static_cast<unsigned long long>(next_prompt_seq_++));
  base::DictValue ev;
  ev.Set("event", "prompt.opened");
  ev.Set("prompt_id", prompt_id);
  ev.Set("kind", "extension_install");
  ev.Set("prompt_type", PromptTypeName(prompt->type()));
  ev.Set("title", base::UTF16ToUTF8(prompt->GetDialogTitle()));
  ev.Set("message", base::UTF16ToUTF8(prompt->GetPermissionsHeading()));
  if (const extensions::Extension* ext = prompt->extension()) {
    ev.Set("extension_id", ext->id());
    ev.Set("origin", ext->url().spec());
  }
  base::ListValue permissions;
  for (size_t i = 0; i < prompt->GetPermissionCount(); ++i) {
    permissions.Append(base::UTF16ToUTF8(prompt->GetPermission(i)));
  }
  ev.Set("permissions", std::move(permissions));
  base::ListValue actions;
  actions.Append("accept");
  actions.Append("deny");
  ev.Set("actions", std::move(actions));

  PendingPrompt pending;
  pending.done = std::move(done_callback);
  pending.data = std::move(prompt);
  pending_prompts_.emplace(prompt_id, std::move(pending));
  delegate_->EmitHostEvent(ev);
}

bool BrowsishExtensionsHost::ResolvePrompt(const std::string& req_id,
                                           const std::string& prompt_id,
                                           const std::string& action) {
  if (!prompt_id.starts_with(kPromptPrefix)) {
    return false;
  }
  auto it = pending_prompts_.find(prompt_id);
  if (it == pending_prompts_.end()) {
    delegate_->ReplyHostError(req_id, "prompt not found or already resolved");
    return true;
  }
  PendingPrompt pending = std::move(it->second);
  pending_prompts_.erase(it);
  const bool accept = action == "accept" || action == "allow";
  std::move(pending.done)
      .Run(ExtensionInstallPrompt::DoneCallbackPayload(
          accept ? ExtensionInstallPrompt::Result::ACCEPTED
                 : ExtensionInstallPrompt::Result::USER_CANCELED));

  base::DictValue ev;
  ev.Set("event", "prompt.resolved");
  ev.Set("prompt_id", prompt_id);
  ev.Set("state", accept ? "accepted" : "denied");
  ev.Set("decided_by", "user");
  delegate_->EmitHostEvent(ev);

  base::DictValue res;
  res.Set("ok", true);
  res.Set("prompt_id", prompt_id);
  res.Set("action", action);
  delegate_->ReplyHostCmd(req_id, std::move(res));
  return true;
}

}  // namespace browsish
