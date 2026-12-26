# Developing and testing Chrome extensions in Browsish

Browsish runs real Chrome (`//chrome --headless=new`), so an extension under development
behaves exactly as in desktop Chrome. You (or an agent) can load an unpacked build, use it
as a user would — toolbar button, popup, keyboard shortcuts, context menus, permission
prompts, notifications, side panel, options page — and inspect what happens: badge, title
and icon, service worker state, console output and errors.

Every browser-level interaction runs through the same Chrome code a real user gesture runs:

| Interaction | Chrome code path |
|---|---|
| Toolbar click | `ExtensionsContainer` → `ToolbarActionViewModel::ExecuteUserAction(kToolbarButton)`: grants **activeTab** to the tab, then opens the popup, toggles the side panel or fires `action.onClicked` |
| Keyboard shortcut | the browser window's `FocusManager::ProcessAccelerator` (extension keybindings); pressed in the client, it comes before the client's own shortcuts, and Cmd counts as Ctrl |
| Context menu item | a real right-click in the page (renderer hit test, `contextmenu` event), then `ContextMenuMatcher::ExecuteCommand` — fires `contextMenus.onClicked`, grants activeTab |
| Pin / unpin | `ToolbarActionsModel::SetActionVisibility` |
| Site access ("on click" / "on this site" / "on all sites") | `SitePermissionsHelper::UpdateSiteAccess` |
| Close popup | `ExtensionsContainer::HideActivePopup` (as when focus leaves the popup) |
| Install / permission dialogs (`chrome.permissions.request`) | `ExtensionInstallPrompt` dialog, answered through the prompt API |
| Notification click / close | `NotificationDisplayServiceImpl::ProcessNotificationOperation` (as the OS notification bridge) |
| Reload | `ExtensionRegistrar::ReloadExtension` (the Reload button in `chrome://extensions`) |
| Stop / start service worker | `ServiceWorkerContext::StopAllServiceWorkersForStorageKey` / `StartWorkerForScope` |

Extension popups, side panels and offscreen documents are **targets** like tabs: streamed
to the client, listed by `/api/tabs` (with a `kind`), automatable over CDP
(`/api/tabs/{id}/cdp`, a DevTools session per connection) and over Chrome's `--remote-debugging-port` (Playwright sees the
popup and side panel as pages). Tabs that Chrome opens on its own — `chrome.tabs.create`,
`window.open`, `target=_blank`, options pages, `chrome.identity.launchWebAuthFlow` windows
— become targets too.

The client presents popups and side panels as Chrome does, alongside the page rather than
in its place. A popup is a bubble hanging from its toolbar button (or from the extensions
button, for an extension without one), drawn over the live page at the size Chrome gives
it; a click outside it, Escape or its toolbar button again closes it through Chrome. A
side panel docks to the right of the page, which narrows to make room, and its close
button closes it through Chrome. Each streams over a connection of its own
(`/ws/surface?tab=<id>`, see `docs/PROTOCOL.md`), so the page keeps streaming
underneath, and opening a popup in one viewer never switches what another viewer shows.

A renderer and a connection take longer to start than a popup takes to load: over a distant
link, seconds. So while the browser has extensions with a toolbar button, the client keeps one
of each standing by (`/ws/surface?after=<id>`), and the next popup or side panel to open appears
in it. A popup is shown, and takes a new size, only once it has been drawn at that size.

## Quick start (local)

```sh
# Build the Chrome bundle once (see docs/DEPLOY.md), then run it with CDP enabled:
./target/release/browsish-chrome/browsish \
  --listen 127.0.0.1:4747 \
  --user-data-dir ~/.browsish-dev \
  --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1

# Load your build in place (Chrome reads the directory; reload re-reads it):
curl -s localhost:4747/api/extensions/unpacked \
  -H 'Content-Type: application/json' -d '{"path": "/abs/path/to/my-extension/dist"}'

# Edit → rebuild → reload:
pnpm build && curl -s -X POST localhost:4747/api/extensions/<id>/reload
```

Open `http://127.0.0.1:4747`, click the extension in the toolbar strip, and the real popup
appears under its button, over the page.

## Bundled Chrome policy (preinstalled extensions)

Every Browsish instance, local or deployed, on any profile, runs with the managed Chrome
policy its bundle ships: [`chromium/policies/managed/*.json`](../chromium/policies/managed/),
staged at `<bundle>/policies/` by `build_single_binary.sh --chrome`. In Browsish mode,
Chrome reads machine policy from that directory instead of `/etc/chromium/policies` (Linux;
`BROWSISH_POLICY_DIR=<dir>` points it elsewhere, e.g. at an empty directory to run
without it).

By default the bundled policy sets `DeveloperToolsAvailability` to `1` (allowed everywhere),
turns off Chrome's own password manager (`PasswordManagerEnabled`, see [Password
managers](#password-managers)) and does not force-install any extensions. Chrome's default blocks DevTools on
policy-installed extensions, and Browsish streams and drives every target, popups and side
panels included, over DevTools: without it a force-installed extension's popup never loads
in Browsish.

To preinstall an extension in every instance, add an entry under `ExtensionSettings` in
`chromium/policies/managed/browsish.json` (`installation_mode: "force_installed"`,
`update_url`, and optionally `toolbar_pin: "force_pinned"`) and rebuild the bundle. A
policy-installed extension is present in fresh profiles and after restarts/resets, cannot be
disabled or uninstalled (`location` is `policy`), and Chrome keeps it updated from its
`update_url`. To test an unpacked build of an id owned by policy, run a local instance with
`BROWSISH_POLICY_DIR` set to an empty directory.

`tests/e2e/test_bundled_policy.mjs` verifies the bundled policy (and checks install,
pinning, refusal to disable/uninstall, popup streaming, and restart persistence for any
extension it force-installs).

## Password managers

Browser menu → **Connect your vault** installs Bitwarden. Sign in from its toolbar button, or from the same menu item, now **Open your vault**.
For Vaultwarden or another self-hosted server, choose *self-hosted* on Bitwarden's sign-in page and enter its `https://` address.
Fill a login from the popup, the page's context menu, or with Ctrl+Shift+L (Cmd+Shift+L on a Mac).
After the browser restarts, the vault is still signed in but locked.

Other password managers install like any extension.
The ones listed in [`browsish_vault_extensions.cc`](../chromium/browsish_capture/browsish_vault_extensions.cc) get the protection below (`vault: true` in `/api/extensions`, `/api/extensions/surfaces` and `/api/tabs`).

An unlocked password manager's pages and workers can read every secret in the vault, so agents are kept out of them:

- Chromium refuses every DevTools client: the CDP endpoints, `--remote-debugging-port` (Playwright, the MCP tools), DevTools windows, and `Extensions.getStorageItems` from a page.
- A client attached to a tab is detached when the tab navigates to a password manager.
- The server answers 403 for such a tab's CDP, DevTools, screenshot, page archive and element endpoints.
- Only the session that streams the browser to its viewers attaches to them.

What this does not cover:

- An agent can use a site you are signed in to, and can read a password once it is filled into a page the agent drives.
- Anyone with a link that can control the browser can use an unlocked vault as you can.
- An agent that can load extensions can load one that imitates a password manager.
- The encrypted vault is stored in the browser profile, so keep a vault timeout: with *Never*, its key is stored there too.

## Remote (Cloudflare) sessions

The browser runs in a container, so upload the build as a zip. Use a signed instance URL
(`deploy/cloudflare/mint.mjs`) or the dashboard link as `$B` (e.g. `https://browsish.example.com/i/<token>`).
A link opens on a new device only for 10 minutes, then keeps working on the devices that opened
it in time. Make curl one with a cookie jar: `POST $B/token` stores the link's access
token (good for an hour) and device grant (a refresh token) in the jar, and the same call trades
the grant for fresh ones whenever the access token has run out. (`curl "$B/"` prints a guide to
both, and the CDP endpoint for agent-browser.)

```sh
J=~/.browsish-cookies
curl -s -c $J -b $J -X POST "$B/token"   # again whenever calls answer 403
(cd dist && zip -qr - .) | curl -s -c $J -b $J "$B/api/extensions/unpacked?name=my-ext" \
  -H 'Content-Type: application/zip' --data-binary @-
# after a rebuild: replace the files and reload, same id
(cd dist && zip -qr - .) | curl -s -c $J -b $J "$B/api/extensions/<id>/reload" \
  -H 'Content-Type: application/zip' --data-binary @-
```

Uploads are extracted to `<profile>/browsish-extensions/unpacked/<name>`. The path never
changes, so the extension id (derived from the path unless the manifest has a `key`) is
stable across reloads, re-uploads and container restarts. In the web client: drawer →
Extensions → **Load unpacked** → *Choose folder…* (zipped in the browser) or *Upload .zip*;
each extension card has **Reload** and **Reload from folder…**.

## HTTP API

All endpoints are under the session (`http://127.0.0.1:4747` locally, `$B` remotely).
`tab_id` defaults to the active browser tab.

| Method & path | Body / query | Does |
|---|---|---|
| `GET /api/extensions` | `?tab_id=` | List extensions with action state for that tab |
| `GET /api/extensions/{id}` | `?tab_id=` | One extension (see fields below) |
| `POST /api/extensions/unpacked` | `{"path"}` · zip body + `?name=` · `{"zip_base64","name"}` | Load unpacked |
| `POST /api/extensions/{id}/reload` | empty · zip body · `{"zip_base64"}` | Reload (uploads replace files first) |
| `POST /api/extensions/install` | `{"store_id_or_url"}` · `{"crx_base64","filename"}` · `{"crx_path"}` | Install a packed extension |
| `POST /api/extensions/{id}/enable` · `/disable`, `DELETE /api/extensions/{id}` | | Enable, disable, uninstall |
| `POST /api/extensions/{id}/action` | `{"tab_id"}` | Real toolbar click → `{"result": "popup"\|"clicked", "popup_tab_id", "popup_url"}` |
| `POST /api/extensions/popup/close` | | Close the open popup |
| `POST /api/extensions/{id}/pin` | `{"pinned": true}` | Pin / unpin |
| `POST /api/extensions/{id}/commands/{name}` | `{"tab_id"}` | Press a `commands` shortcut (`_execute_action` opens the popup) |
| `POST /api/extensions/{id}/context-menu` | `{"x","y","tab_id","item_id","context":"page"\|"action"}` | List the extension's items for a right-click at x,y (CSS px); with `item_id`, click it |
| `PUT /api/extensions/{id}/site-access` | `{"access":"on_click"\|"on_site"\|"on_all_sites","tab_id"}` | Site access for the tab's site (host-permission extensions) |
| `POST /api/extensions/{id}/side-panel` | `{"tab_id"}` | Toggle the side panel |
| `POST /api/extensions/{id}/options` | `{"mode":"tab"\|"chrome"}` | Open the options page (`tab`: its URL in a tab; `chrome`: Chrome's own behavior) |
| `GET /api/extensions/{id}/service-worker` | | `{"running"}` |
| `POST /api/extensions/{id}/service-worker/{stop\|start}` | | Stop (as when idle) / wake the MV3 worker |
| `GET /api/extensions/{id}/logs` | `?since=&level=&source=&limit=` | Console output, uncaught errors, lifecycle events |
| `DELETE /api/extensions/{id}/logs` | | Clear the stored log |
| `GET /api/extensions/surfaces` | `?extension_id=` | Open popups, side panels, offscreen documents, extension tabs and service workers, with `tab_id`, `devtools_id`, `cdp_path` |
| `GET /api/prompts?state=pending`, `POST /api/prompts/{id}/resolve` | `{"action":"accept"\|"accept_once"\|"deny"\|"dismiss"}` | Permission prompts (`kind: "extension_install"` for install/permission dialogs, `"permission"` for web permissions), JS dialogs, file choosers |
| `GET /api/notifications`, `POST /api/notifications/{id}/click` (`{"button_index"}`), `POST /api/notifications/{id}/dismiss` | | Page and `chrome.notifications` notifications |
| `GET /api/tabs` | | Targets: `tab_id`, `kind` (`tab`, `extension_popup`, `extension_side_panel`, `offscreen_document`), `extension_id`, `devtools_id`, URL, title |

Extension fields: `id`, `name`, `version`, `location` (`unpacked`, `internal`, …), `path`
(unpacked), `permissions`, `host_permissions`, `install_warnings`, `options_url`,
`action` (`title`, `badge_text`, `badge_background_color`, `badge_text_color` as
`#rrggbbaa`, `enabled`, `popup_url`, `icon_data_url`, `pinned`), `commands` (`name`,
`description`, `global`, `accelerator`), `site_access` (`access`, `interaction`: `none`,
`withheld`, `active_tab`, `granted`), `service_worker` (`script`, `running`).

Log entries: `seq`, `source` (`service_worker` console and uncaught errors,
`extension_page` console/errors from the popup, options and other extension pages,
`manifest` warnings, `lifecycle` service worker started/stopped), `level`
(`debug`/`info`/`warning`/`error`), `message`, `url`, `line`. Poll with `?since=<last_seq>`;
`/api/events` also streams `extension.log`, `extension.action_updated`,
`extension.service_worker` and `target.created`.

## Agents (MCP)

The deployed instance's `/mcp` endpoint and the local stdio server expose the same tools:
all `@playwright/mcp` browser tools (`browser_snapshot`, `browser_click`, `browser_type`,
`browser_press_key`, `browser_select_option`, `browser_hover`, `browser_take_screenshot`,
`browser_evaluate`, `browser_tabs`, …) plus these:

| Tool | Purpose |
|---|---|
| `browsish_extension_list`, `browsish_extension_get` | State: action title/badge/colors/icon/pinned, commands, site access, service worker |
| `browsish_extension_load_unpacked` | `path` (loaded in place when the browser is local, else zipped and uploaded) or `zip_base64`, optional `name` |
| `browsish_extension_reload` | Reload after a rebuild; `path` / `zip_base64` for uploaded builds |
| `browsish_extension_click_action` | Real toolbar click (grants activeTab); the popup becomes the current tab for `browser_*` tools |
| `browsish_extension_close_popup` | Close the popup as a click outside does |
| `browsish_extension_set_pinned` | Pin / unpin |
| `browsish_extension_run_command` | Press a `commands` shortcut |
| `browsish_extension_context_menu` | Right-click an element (`target` ref from `browser_snapshot`, or `x`/`y`), list items, click one with `item_id`; `context: "action"` for the toolbar button menu |
| `browsish_extension_site_access` | `on_click` / `on_site` / `on_all_sites` |
| `browsish_extension_side_panel` | Toggle the side panel and select it |
| `browsish_extension_open_options` | Open the options page and select it |
| `browsish_extension_surfaces`, `browsish_extension_select_surface` | List open surfaces; make one the current tab for `browser_*` tools |
| `browsish_extension_evaluate` | Evaluate in any surface by `tab_id` (including offscreen documents) |
| `browsish_extension_service_worker` | `status`, `stop`, `start`, `evaluate` in the service worker |
| `browsish_extension_logs` | Console output, errors and lifecycle events (`since`, `level`, `source`, `clear`) |
| `browsish_prompts`, `browsish_prompt_resolve` | Answer permission/install prompts, web permission requests and dialogs |
| `browsish_notifications`, `browsish_notification_action` | Click (or click a button) / close notifications |
| `browsish_extension_install`, `browsish_extension_set_enabled`, `browsish_extension_uninstall` | Packed installs and management |

The full JSON schemas are in
[`deploy/cloudflare/container/mcp/extension_tools.mjs`](../deploy/cloudflare/container/mcp/extension_tools.mjs).

Local MCP server (Claude Code example):

```sh
npm install --prefix deploy/cloudflare/container/mcp
claude mcp add browsish -- node /abs/path/to/browsish/deploy/cloudflare/container/mcp/stdio.mjs
# env: BROWSISH_HTTP_ENDPOINT (default http://127.0.0.1:4747),
#      BROWSISH_CDP_ENDPOINT (default http://127.0.0.1:9222), BROWSISH_AUTH_TOKEN
```

A typical agent loop:

1. `browser_navigate` to the page under test.
2. `browsish_extension_load_unpacked {path: ".../dist"}` → note the id.
3. `browsish_extension_click_action {extension_id}` → the popup is selected;
   `browser_snapshot`, then `browser_click` / `browser_type` on its refs.
4. `browsish_extension_get` for the badge; `browsish_extension_logs` for the service worker's output.
5. Rebuild, `browsish_extension_reload`, repeat.

## Testing

`tests/e2e/test_extension_dev.mjs` drives
[`tests/e2e/fixtures/extensions/activetab-fixture`](../tests/e2e/fixtures/extensions/activetab-fixture)
(MV3, `activeTab` + `scripting` + `storage`, context menus, commands, notifications,
side panel, offscreen document, optional permission) through the MCP tools: it checks that
activeTab is denied before and granted by the toolbar click, drives the popup, reads the
badge, clicks context menu items and notifications, answers the permission prompt,
evaluates in the offscreen document, opens the side panel and options page, stops/starts
the service worker, reads its logs and errors, and reloads a rebuild with the same id.

`tests/e2e/test_extension_surfaces.mjs` checks how the client presents the fixture's popup
and side panel. A second Browsish instance plays the user's browser and clicks through the
client: the popup is a bubble under its toolbar button at the popup's real size, rendered,
takes clicks and keys, and closes on a click outside, Escape or its button; the side panel
docks at its real size, the page narrows to make room, and widens again when it closes. The
first popup must appear in the renderer that stood by for it, and never before it is drawn.

```sh
npm install --prefix deploy/cloudflare/container/mcp
node tests/e2e/test_extension_dev.mjs --bin target/release/browsish-chrome/browsish
node tests/e2e/test_extension_surfaces.mjs --bin target/release/browsish-chrome/browsish
node tests/e2e/test_bundled_policy.mjs --bin target/release/browsish-chrome/browsish
node tests/e2e/test_vault_guard.mjs --bin target/release/browsish-chrome/browsish
node tests/e2e/test_keyboard.mjs --bin target/release/browsish-chrome/browsish
```

`tests/e2e/test_vault_guard.mjs` loads a stand-in extension with Bitwarden's id and checks
every way in listed under [Password managers](#password-managers).

`tests/e2e/test_keyboard.mjs` presses keys in the client: Enter, an extension's shortcut, and
one of the client's own.

## Notes and limits

- Loading unpacked never shows an install dialog in Chrome (developer mode), and neither
  does Browsish. Packed `.crx` installs are silent. Dialogs Chrome shows later —
  `chrome.permissions.request`, re-enable prompts — go through the prompt API.
- While a CDP client (such as the MCP server's Playwright connection) is attached to a
  service worker, Chrome does not stop it for being idle. Use
  `service-worker/stop` to test MV3 lifecycle behavior.
- `"global": true` commands are registered with the OS, which headless Chrome doesn't
  have; `commands/{name}` only triggers browser-window shortcuts.
