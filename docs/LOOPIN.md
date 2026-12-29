# Loopin

Loopin lets an agent work in your browser. In Chrome, switch on **This tab** to share an existing tab. Loopin Browser (`loopin browser`) shares every tab while signed in. Both default to **Encrypted CLI only**. Updates preserve your explicit choice.

Loopin lives in the `browsish` PNPM/Cargo workspace (`packages/*`, `apps/*`, `skills/`, `crates/loopin-host`), while continuing to publish the public Chrome Web Store extension (`@loopin/extension`), the npm CLI and cross-platform desktop browser (`@semistrict/loopin`, `loopin browser`), and the `loopin.semistrict.com` Cloudflare Worker (`@loopin/backend`).

## Connect your agent

Sign in from the browser toolbar. Use the open-source CLI on your agent’s machine and sign in to the same account. Confirm the code and device fingerprint on Bouncer. Run `npx @semistrict/loopin browser` (or `loopin browser`) to launch the standalone cross-platform Loopin browser directly from the CLI.

With Node 22+, run `npx @semistrict/loopin login`. To build and run from [source](https://github.com/semistrict/browsish), use Node 22.12+ and pnpm.

```sh
git clone https://github.com/semistrict/browsish
cd browsish
pnpm install --frozen-lockfile
pnpm --filter @semistrict/loopin build
node apps/cli/dist/cli.js login
```

Use the installed command below, or replace `loopin` with `npx @semistrict/loopin` or `node apps/cli/dist/cli.js` from the checkout root.

```sh
loopin browsers
loopin inventory --json
loopin open https://example.com/
loopin tabs
loopin snapshot
loopin mcp    # Local stdio server for an MCP client
```

For local stdio, configure your client to launch `loopin mcp` (for example, `claude mcp add loopin -- loopin mcp`). From source, launch `node` with the absolute path to `apps/cli/dist/cli.js` and `mcp` as arguments. Both direct commands and local stdio encrypt commands and results end to end between the CLI and browser. Bouncer certifies device keys at sign-in. Manage devices under **Your devices** on [Bouncer](https://bouncer.semistrict.com/). Manual pairing with `loopin pair` is optional.

With **Encrypted CLI only** on, the relay cannot read shared URLs, titles, inventory, page content, commands, snapshots or screenshots. It sees routing metadata including account and browser IDs, device certificates or key IDs, versions, message sizes and timing. Your CLI decrypts results for your agent. **Open in Browsish** is a separate, optional Chrome handoff. Browsish decrypts the transferred session, which can include the URL, title, cookies, local and session storage and IndexedDB.

### Hosted MCP backup

Only use hosted MCP if your agent cannot run the CLI. In the browser popup, expand **End-to-end encryption** and turn off **Encrypted CLI only**. Add `https://loopin.semistrict.com/mcp` as a Streamable HTTP server and sign in. This allows the service to read shared tab URLs and titles, hosted commands and results. Turn the switch back on to block access. CLI traffic stays encrypted and never falls back to hosted MCP.

### The Loopin built into Browsish

Browsish's cloud browser comes with Loopin. Its toolbar button opens a panel that the Browsish client draws itself, with the popup of `@loopin/browser-agent`. It has one switch:

- **Off until you turn it on.** Then every tab in that browser is available to the hosted MCP clients on your Loopin account.
- **Your Browsish sign-in is the only one.** Browsish exchanges it for a one-hour Loopin session (`packages/control-plane/src/loopin_panel.ts`) and renews that while a Browsish page is open. With none open, Loopin stays connected but cannot sign in again after a dropped connection until you open one.
- **No end-to-end encryption, pairing or local mode.** The browser runs in the cloud, and a delegated session has no device certificate. The CLI does not need this: it reaches Browsish directly through your account.

The agent is `apps/extension` built with `build:browsish`, without any pages. The control plane reaches it through the container bridge (`deploy/cloudflare/container/mcp/loopin.mjs`), which calls `globalThis.loopinHost` (`apps/extension/src/browsish-host.ts`) in its service worker. A link copied from the panel carries both of the tab's IDs, the relay's and the CLI's: `/tab/k7?browsish=b19`.

## Architecture

- **Chrome MV3 Extension (`apps/extension`)** uses `activeTab` and optional per-site grants with zero install-time host permissions, and a sandboxed iframe for `browser_evaluate`.
- **CLI and local stdio MCP (`apps/cli`)** use hybrid post-quantum encryption (ML-KEM-1024 + P-384, ML-DSA-87, HKDF-SHA-384, AES-256-GCM).
- **Cloudflare Workers + Per-User Durable Object (`apps/backend`)**: Streamable HTTP MCP server (`POST /mcp`) + E2EE relay (`GET /relay/peers`, `POST /relay/send`) + RFC 9728 Protected Resource metadata (`/.well-known/oauth-protected-resource`) backed by a per-user SQLite `UserDO` with WebSocket Hibernation.
- **Bouncer OAuth 2.1 Authentication (`https://bouncer.semistrict.com`)**:
  - Extension signs in via RFC 8628 Device Flow (`@bouncer/client`).
  - Hosted MCP clients authenticate via Bouncer OAuth 2.1 (DCR / CIMD / static `client_credentials`) and send ML-DSA-65 `at+jwt` access tokens verified via `verifyAccessToken()` from `@bouncer/client`.
- **Shared Protocol (`packages/protocol`)**: Zod schemas & discriminated TypeScript types shared between the extension, CLI, and backend, including the declarative command manifest schema (`CommandManifest`).
- **Unified Command & MCP Layer (`packages/mcp-tools`)**: One declarative command catalog (`BUILTIN_MANIFEST`) and shared arg-parser/executor driving the CLI, local stdio MCP (`loopin mcp`), hosted `/mcp`, and the backend's `GET /cli/manifest.json` endpoint. When the CLI encounters an unknown command, it automatically fetches `/cli/manifest.json` (ETag-cached, zero remote code execution, same-origin HTTP or E2EE browser RPC only) and executes newly shipped server/browser commands without a CLI release.
- **Host-independent Browser Agent (`packages/browser-agent`)**: the browser-side agent core (session, WebSocket, hosted commands, PQ E2EE relay), the in-page runtime (`page-runtime.js`) and the popup UI, written against a `BrowserPlatform` interface (`src/platform.ts`) that each host implements: the Chrome extension (`activeTab` access) and the cross-platform desktop browser (permanent access).
- **Loopin Desktop Browser (`apps/desktop` + `crates/loopin-host`)**: a lightweight, cross-platform native-webview browser (`WKWebView` on macOS, `WebView2` on Windows, `WebKitGTK` on Linux — zero Electron) launched directly via `npx @semistrict/loopin browser` (`loopin browser`). Node runs `@loopin/browser-agent` in-process over a stdio NDJSON-RPC bridge to `loopin-host`, with a dedicated persistent browser profile (cookies, logins, web storage, downloads, and restored tab sessions).

## Workspace Layout

```text
packages/
  protocol/       # @loopin/protocol — shared Playwright-MCP command, PQ E2EE crypto, relay, WS, and auth schemas
  browser-agent/  # @loopin/browser-agent — host-independent agent core, page runtime, and popup UI
  mcp-tools/      # @loopin/mcp-tools — MCP tools, result formatting and agent skills shared by the hosted and CLI MCP servers
apps/
  backend/      # @loopin/backend — Cloudflare Worker MCP server + E2EE relay + per-user SQLite UserDO
  cli/          # @semistrict/loopin — open-source post-quantum E2EE CLI (`loopin`), desktop browser launcher (`loopin browser`), and local stdio MCP bridge (`loopin mcp`)
  desktop/      # @loopin/desktop — cross-platform browser chrome, popup UI, page runtime, and Node host bridge
  extension/    # @loopin/extension — Chrome MV3 host of @loopin/browser-agent (activeTab and optional site access)
  e2e/          # @loopin/e2e — full-stack MCP → Worker → Chrome extension end-to-end tests
crates/
  loopin-host/  # Lightweight Rust tao + wry native webview host (macOS WKWebView, Windows WebView2, Linux WebKitGTK)
```

`pnpm build`, `pnpm typecheck` and `pnpm test` cover the TypeScript packages and apps; `cargo build --release -p loopin-host` builds the native desktop host binary.

## Quick Start

```bash
pnpm install
pnpm cf-typegen
pnpm build
pnpm typecheck
pnpm test
```

### Local Development

1. Start the Cloudflare Workers MCP backend:

   ```bash
   pnpm dev:backend
   ```

2. Build the Chrome extension into `~/.loopin/extension`, one directory for every checkout and worktree:

   ```bash
   pnpm install:extension
   ```

3. Load `~/.loopin/extension` once as an unpacked extension at `chrome://extensions`. To update it, run the command again from any worktree and reload loopin there. The manifest's `key` gives the build the published extension's ID wherever its directory is: the one origin the backend's `/auth` routes answer (`EXTENSION_ORIGINS`). `pnpm dev:extension` watches into `apps/extension/dist` instead, for a build you load from the worktree you are working in.
4. Open the loopin popup on a webpage, click **Sign in**, then switch on **This tab**. [Sign in to the CLI](#connect-your-agent) with the same account.
5. Click **Copy** and paste the short share link (e.g. `https://loopin.semistrict.com/tab/k3v`) into your agent. The link serves agent instructions; its ID is this browser's one-character prefix plus the Chrome tab ID in base32.

Run `LOOPIN_E2E_CHROME=1 pnpm --filter @loopin/e2e test` to test the unpacked extension in installed Google Chrome. The suite uses disposable headless profiles, local test accounts and a local Worker. Omit the environment variable to use Playwright Chromium.

### Loopin Desktop Browser (`loopin browser`)

Run the standalone cross-platform Loopin browser directly from the CLI (macOS `WKWebView`, Windows `WebView2`, Linux `WebKitGTK` — no Electron):

```bash
npx @semistrict/loopin browser                # launch with persistent default profile
loopin browser --profile work                 # separate persistent profile (cookies, logins, tabs)
loopin browser https://example.com/           # open directly to a URL
```

From a source checkout:

```bash
pnpm start:browser      # builds crates/loopin-host, @loopin/desktop, and @semistrict/loopin, then launches
pnpm build:desktop-host # release build of target/release/loopin-host
```

In the browser window, click the Loopin toolbar button and **Sign in** (Bouncer opens in a new tab). From then on every tab is shared with your agents from the moment it opens, and cookies, logins, web storage, and open tabs persist across restarts in your OS profile directory (`~/Library/Application Support/Loopin/browser`, `%LOCALAPPDATA%\Loopin\browser`, or `~/.local/share/loopin/browser`).

On Windows and Linux, agents cannot read or use frames that a page embeds from another site. On macOS they can.

#### Publishing the npm packages

`npx @semistrict/loopin` installs the CLI and, as an optional dependency, the `@semistrict/loopin-host-<os>-<arch>` package with the native browser for that machine. All six packages share the version in `apps/cli/package.json`. `apps/cli` is private because publishing it directly would leave the browsers out.

To release, raise the version in `apps/cli/package.json` and land it on `main`. The `Loopin npm packages` workflow then builds the browser on every platform, packs all six packages, installs them and lets an agent use the browser on each platform, and publishes exactly those packages. A change that leaves the version alone publishes nothing. `gh workflow run loopin-npm.yml --ref main` builds and checks without publishing.

If publishing stops halfway, rerun the failed job: it skips what npm already has.

npm accepts the packages because each one names this workflow and the `npm` environment, which only `main` can use, as its [trusted publisher](https://docs.npmjs.com/trusted-publishers). No npm token is stored. The packages' owner sets that up by running `apps/cli/scripts/trust-github.sh`, once, and again after adding a platform, when its first version is on npm. It also reruns the latest release if that failed.

#### Parallel agents

Give each CLI agent or local stdio MCP server a distinct session name. The first selection creates the session automatically.

```bash
loopin --session frontend open http://localhost:3000
loopin --session research select k3v
loopin --session frontend snapshot
loopin sessions
loopin mcp --session research
```

- Use `--session <name>` on each invocation or set `LOOPIN_SESSION` per agent. The flag wins. Names are case-sensitive and can contain up to 48 letters, digits, underscores and hyphens, starting with a letter or digit.
- Run `loopin session create <name>` to start empty. Select explicitly with `select`, `--tab` or `open`. If a selected tab disappears, both named and default sessions stop and require a new selection. `loopin session remove <name>` forgets the local selection and leaves browser tabs open.
- When several browsers are connected, use `--browser <prefix>` to select one. New tabs open in the background in every browser, unless `open` gets `--foreground`. Chrome follows the normal site-approval flow.
- Updated browser hosts display a colored agent name in the popup and a matching toolbar dot. In the Mac sidebar use the workspace menu to switch between agents or show all tabs. Each tab follows the last agent to use it. An unnamed command returns it to the ungrouped list.
- Session names travel inside the encrypted command. Sessions share a login, browser profile and permissions. Use separate tabs for concurrent work. This feature is for the CLI and local MCP bridge. Older hosts lack the workspace UI and browser restart check.

#### Website skills

Save a site's instructions and reusable page actions in a local directory. For example, select a shared tab on `https://example.com`, then try the two starter actions.

```bash
loopin skills init outline https://example.com
loopin skills list
loopin skills inspect outline
loopin skills run outline --description "Reading the page heading" --args '{"selector":"h1"}'
loopin skills run outline highlight --description "Highlighting headings" --args '{"color":"gold"}'
loopin skills watch outline highlight --description "Highlighting headings after reload"
loopin skills disable outline
loopin skills enable outline
```

- Edit `~/.config/loopin/skills/outline/` (or `skills/` under your Loopin config directory). `skill.json` sets one exact HTTP(S) origin including the port. Put site instructions in `SKILL.md` and one page function per `<action>.js`. Remove all actions to keep just the guide. Use lowercase letters, digits, hyphens and underscores in names, starting with a letter or digit.
- `run.js` is the default action. Functions receive the JSON object from `--args` and can return a value or promise. They use the same execution environment as `loopin eval`. For example, a `count.js` containing `({ selector = "a" }) => document.querySelectorAll(selector).length` adds `loopin skills run outline count --description "Counting links"`.
- Review scripts before use. They can read and change the page with your existing access. The CLI checks the origin before sending the encrypted command and the action checks the selected frame’s origin again before running. Use your session's selected tab or pass `--tab <shareId>`. Neither command changes your selection.
- `watch` requires an updated browser agent and interactive terminal approval. It runs immediately and polls every three seconds for completed page loads in that one tab. Use idempotent actions. Rapid loads may be combined and in-page DOM changes alone do not trigger runs. Stop with Ctrl+C. A change of origin, end of sharing, browser agent restart, disabled skill, changed action or failed run ends the watch. Stopping does not undo changes already made to the page.
- Local stdio MCP offers `website_skills`, `website_skill_inspect` and `website_skill_run` for one-off actions. Watching is CLI-only. The hosted MCP service has no access to your local skill directory.

#### Chrome evaluation

Run `loopin eval --help` or read the MCP resource `loopin://evaluation/api` for each connected browser’s API, TypeScript declarations and JavaScript examples. Both work without a shared tab. Offline help shows the bundled reference. After changing the Cap’n Web targets in `apps/extension/src/evaluation/page.ts`, run `pnpm --filter @loopin/protocol generate` to update the declarations and API identifier.

Starting in extension 0.12.0, `loopin eval`, `browser_evaluate` and website skills execute in a disposable worker owned by a sandboxed iframe in a Chrome offscreen document. The extension passes a fresh MessagePort to the iframe. Cap’n Web exposes a small set of operations on the original shared frame. The worker has no direct access to extension APIs, the live window, cookies or the network. Loopin Browser retains its native host’s live page interpreter.

Say what a script does with the optional `--description` on `eval`, `skills run` and `skills watch`, or `description` on `browser_evaluate` and `website_skill_run`. The user reads it (as `Script · Reading the page title`) in the page overlay, the popup and the toolbar tooltip, also after a short script has finished. It is one line of at most 80 characters and travels inside the encrypted command. Leave out sensitive data. Older browser agents ignore it.

```bash
loopin eval --description "Reading the page title" '() => document.title'
loopin eval --description "Highlighting the page heading" 'async () => {
  const heading = await page.querySelector("h1")
  if (!heading) return null
  await heading.highlight("gold")
  return await heading.textContent()
}'
```

- `document`, `window`, `location` and an optional element argument describe the frame at capture time. The DOM copy omits scripts, embedded documents and sensitive input values. It has no layout engine. Changes to the copy stay local except for `style.backgroundColor`, which preserves the starter highlight skill.
- Use `await page.querySelector(css)` or `await page.querySelectorAll(css)` for live handles. Await each call to `textContent()`, `value()`, `getAttribute(name)`, `highlight(color)`, `focus()`, `scrollIntoView()`, `fill(text)` or `click()`. A stale handle fails instead of selecting a replacement. Use the standard browser commands for navigation or interactions that span evaluations.
- Each evaluation has an eight-second deadline, a budget of 500 live calls, and up to 500 matches per query. Sharing must stay active. The browser discards the sandbox after the call.

#### Agent tools

[`skills/loopin/SKILL.md`](../skills/loopin/SKILL.md) tells agents how to set up and use the Chrome extension and Loopin Browser.
Install it with the [`skills` CLI](https://www.skills.sh/docs/cli):

```bash
npx skills add semistrict/browsish --skill loopin
```

It is the only copy of those instructions.
`loopin skill` prints the one built into that CLI version, `https://loopin.semistrict.com/skill.md` serves the deployed one, and both MCP servers serve it too.
`@loopin/mcp-tools` generates `src/skills.generated.ts` (contents, sizes, `sha256` digests) from `skills/`: after editing a skill, run `pnpm --filter @loopin/mcp-tools generate` (a test fails while it is stale).

A skill for work on this repository belongs in `.claude/skills/` with `metadata.internal: true` in its frontmatter, so that `npx skills add` does not offer it.

#### Skills over MCP

Both MCP servers (hosted `/mcp` and the local `loopin mcp`) serve the same skills through the [MCP Skills Extension](https://skills.extensions.modelcontextprotocol.io/specification/beta/skills) (`io.modelcontextprotocol/skills`): they declare it, answer `skills/list` and `skills/get`, and serve `skill://loopin/SKILL.md` through `resources/read`. The servers' `instructions` point at it for clients without the extension.

### Deploying Loopin

CI does both from `main`, once their tests pass (`.github/workflows/ci.yml`):

- **Backend Worker:** on every push that changes it.
- **Chrome extension:** only when a push raises its version. Set the same version in `apps/extension/public/manifest.json`, `apps/extension/package.json` and `packages/browser-agent/src/version.ts`, and add it to `CWS_RELEASE_HISTORY` in `packages/protocol/src/versions.ts` (a test checks that all four agree). CI submits it to the Chrome Web Store, Google reviews it, and Chrome then updates it for everyone who installed it from the store.

The Web Store job stores no key. Google Cloud's Workload Identity Federation lets this repository's `chrome-web-store` environment, which only `main` can use, act as the publishing service account. The environment's secrets are `CWS_WORKLOAD_IDENTITY_PROVIDER`, `CWS_SERVICE_ACCOUNT` and `CWS_PUBLISHER_ID`.

From a machine with `gcloud` access and a gitignored `apps/extension/.env.cws` (a worktree uses the main checkout's):

```bash
pnpm --filter @loopin/extension run cws status   # what the store serves and what is in review
pnpm --filter @loopin/extension run cws cancel   # withdraw a release that is in review
pnpm run deploy:backend                          # the Worker alone
```

## Playwright-MCP-Compatible Tools

- `browser_snapshot` — YAML accessibility tree snapshot with `[ref=eN]` element refs (`onlyInteractive`, `compact`, `selector`, `depth`, `delta`, `full`, `includePatterns`). Visible modal dialogs (`aria-modal="true"` or `dialog:modal`) auto-scope snapshots unless `full` or `selector` is set, and unnamed or duplicate-named controls carry `[hint="..."]` DOM/row context. Its header, and each tab in `browser_tabs`, says whether access is saved for the site, temporary (this tab, until it leaves the site) or covers every site. The browser decides this from its saved grants each time (`packages/browser-agent/src/tabs/tab-grants.ts`); agents before 0.15.0 do not report it.
- `browser_batch` — Run an ordered sequence of tab actions (`click`, `type`, `select`, `fill_form`, `press`, `hover`, `wait`, `navigate`) in one round-trip (`loopin batch <json-steps | ->`), returning a single post-action snapshot diff.
- `browser_click` — Click or double-click an element by `ref`
- `browser_hover` — Hover over an element by `ref`
- `browser_drag` — Drag and drop between `startRef` and `endRef`
- `browser_select_option` — Select dropdown option(s) by value or label
- `browser_type` — Type text into an editable element (`submit`, `slowly`)
- `browser_press_key` — Press a keyboard key
- `browser_list` — List connected browsers by name and short ID, including browsers with no shared tabs (`loopin browsers`). The ID is the first character of that browser’s tab share IDs.
- `browser_inventory` — Inspect all connected browsers, or pass `browser` to inspect one (`loopin inventory [--browser <id>] [--json]`). Lists saved host grants separately from live shared domains, open tabs by window and position, and the last 20 shared tabs closed this browser session. Unshared Chrome tabs expose only their position, window and active state. Paused tabs omit page details. Older agents return shared tabs only, with unknown permissions and recent closures. Inventory leaves the current selection alone.
- `browser_open_tab` — Open an HTTP(S) URL in a connected browser and make it the agent's current tab (`loopin open <url> [--browser <id>] [--foreground]`). The tab opens in the background and the user stays on theirs, unless `foreground` is set. In Chrome, Memory Saver leaves background tabs opened this way loaded. Supply the `browser` ID when several browsers are available. No shared tab is needed. Chrome reuses existing site grants. For a new site, switch to the tab, choose **Allow this site** in the loopin popup and confirm in Chrome to save access (or **Extensions → loopin** for temporary access), while the agent waits with `loopin wait --access` (`browser_wait_for` with `access: true`). **Cancel** stops sharing the new tab.
- `browser_stop_tab` — Finish interacting with a tab (`loopin stop [<tab>]`, default: the current tab) so the on-page loopin pill and toolbar badge disappear immediately. Leaves the tab open and keeps any saved site grant; in Chrome it stops sharing the tab without showing a revocation banner, and in Loopin Browser it clears the overlay and activity badge.
- `browser_stop_site` — Finish interacting with every shared tab on a website (`loopin stop-site <site> [--browser <id>]`) so their on-page pills and toolbar badges disappear immediately, while keeping any saved site grant (unlike `browser_revoke_site`).
- `browser_close_tab` — Close a tab the same agent opened with `browser_open_tab` (`loopin close [<tab>]`, default: the current tab). The browser records who opened each tab and refuses with `TAB_NOT_OWNED` for tabs opened by the user, by a page, or by another named session. Stopping sharing on a tab makes it the user's. A window's last tab stays open. Requires agent release 0.15.0; not available for Browsish tabs.
- `browser_revoke_site` — Remove the user's saved grant for a site and stop sharing every tab on it (`loopin revoke <site> [--browser <id>]`), when the user asks for it. The grant of the `www.` or apex host that the popup saves together with a site goes with it. The agent reads the grants back from Chrome and fails if one is still held. It refuses, changing nothing, when the access comes from a wider grant such as "on all sites", which it could not take away for one site. Requires agent release 0.15.0.
- `browser_unshare_tab` — Stop sharing a tab (`loopin unshare [<tab>]`, default: the current tab), whoever shared or opened it. The tab stays open and a saved grant of its site stays. Requires agent release 0.15.0.

  Both only ever take access away (`packages/browser-agent/src/core/access-revocation.ts`): no command grants, restores or widens it. They act for every agent at once. Commands under way in an unshared tab fail with `TAB_NOT_FOUND` and the reason, also when the user presses Stop. The page says which agent removed the access, and the popup keeps a notice until the user dismisses it. Browsers that share every tab (Loopin for Mac, the desktop browser, Browsish) refuse both.
- `browser_navigate` / `browser_navigate_back` / `browser_navigate_forward` — Navigate the shared tab (same-origin navigations keep Chrome's `activeTab` grant and return a fresh snapshot once the page has loaded and stopped changing, or after 5 s with a note; cross-origin navigations pause access unless the destination already has a site grant). These and `browser_click` take `text` / `textGone` (`--text`, `--text-gone`) to answer once the resulting page shows a text or no longer does, for up to `time` seconds (`--time`, default 8, at most 15); after that they return the page as it is, with a note
- `browser_take_screenshot` — Capture the visible viewport, or one element by `ref` (scrolled into view), as an MCP image (`png` or `jpeg`). Chrome can capture only the tab a window shows. A background tab is refused unless `foreground` (`--foreground`) is set, which switches the user to the tab, captures it and switches back. Loopin for Mac captures background tabs as they are.
- `browser_wait_for` — Wait for time, text to appear, text to disappear, or user site/tab access approval (`access: true` / `loopin wait --access [--time <sec>] [--tab <id>]`, default 120s, max 600s; event-driven on updated extensions with automatic fallback polling on older extensions, returning a fresh snapshot once granted)
- `browser_evaluate` — Run a function on the selected frame or a target `ref`. See Chrome evaluation above.
- `browser_done` — Tell the user you have finished in the tab: the page shows a green ✓ with your optional `message` (e.g. "Token created") and the toolbar badge reads `DONE`; any later command clears it
- `browser_tabs` — Inspect extension connection status and shared tab state
- `report_problem` — Submit a loopin problem report (`loopin report "<summary>" -m "<details>"`). Sends safe diagnostics only by default; page URL, snapshot, and screenshot are strictly opt-in (`--include-url`, `--include-snapshot`, `--include-screenshot`). Loopin admins can review and resolve reports in the webapp at `/admin/reports` or via MCP (`loopin_list_reports`, `loopin_get_report`, `loopin_update_report`).

## License

BSD 3-Clause. See [LICENSE](../LICENSE).
