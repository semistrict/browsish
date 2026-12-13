# loopin

Modern TypeScript pnpm monorepo for a Playwright-MCP-compatible AI agent browser-tab controller:

- **Chrome MV3 Extension (`apps/extension`)**: uses `activeTab` and optional per-site grants with **zero install-time host permissions**, a sandboxed iframe for `browser_evaluate`, and an optional **End-to-end encrypted (CLI only)** mode.
- **Open-Source Post-Quantum E2EE CLI & Local MCP Bridge (`apps/cli`)**: optional local CLI (`loopin snapshot`, `loopin click`, `loopin tabs`, etc.) and local stdio MCP server (`loopin mcp`). Uses CNSA 2.0 Level 5 + hybrid post-quantum E2EE (**ML-KEM-1024 + P-384** hybrid KEM, **ML-DSA-87** mutual signatures, **HKDF-SHA-384**, **AES-256-GCM**) with out-of-band pairing (`lp2.<prefix>.<keyId>.<secret>`), turning the Cloudflare backend into a blind ciphertext relay.
- **Cloudflare Workers + Per-User Durable Object (`apps/backend`)**: Streamable HTTP MCP server (`POST /mcp`) + blind E2EE relay (`GET /relay/peers`, `POST /relay/send`) + RFC 9728 Protected Resource metadata (`/.well-known/oauth-protected-resource`) backed by a per-user SQLite `UserDO` with WebSocket Hibernation.
- **Bouncer OAuth 2.1 Authentication (`https://bouncer.semistrict.com`)**:
  - Extension signs in via RFC 8628 Device Flow (`@bouncer/client`).
  - MCP clients (Claude Code, Cursor, Codex, etc.) authenticate via Bouncer OAuth 2.1 (DCR / CIMD / static `client_credentials`) and send ML-DSA-65 `at+jwt` access tokens verified via `verifyAccessToken()` from `@bouncer/client`.
- **Shared Protocol (`packages/protocol`)**: Zod schemas & discriminated TypeScript types shared between the extension and backend.
- **Host-independent Browser Agent (`packages/browser-agent`)**: the browser-side agent core (session, WebSocket, hosted commands, PQ E2EE relay), the in-page runtime (`page-runtime.js`) and the popup UI, written against a `BrowserPlatform` interface (`src/platform.ts`) that each host implements: the Chrome extension (`activeTab` access) and the Mac browser (permanent access).
- **Loopin for Mac (`apps/mac`)**: a native Swift/WKWebView tabbed browser with loopin built in, in which every tab is shared with your agents. A hidden agent page runs `@loopin/browser-agent` over a native bridge (`web/src/host-bridge.ts`); the toolbar button opens the shared popup in a popover. It ships the `loopin` CLI (as a standalone binary) and the agent skills in `skills/`.

## Monorepo Layout

```text
packages/
  protocol/       # @loopin/protocol — shared Playwright-MCP command, PQ E2EE crypto, relay, WS, and auth schemas
  browser-agent/  # @loopin/browser-agent — host-independent agent core, page runtime, and popup UI
  mcp-tools/      # @loopin/mcp-tools — MCP tools, result formatting and agent skills shared by the hosted and CLI MCP servers
apps/
  backend/      # @loopin/backend — Cloudflare Worker MCP server + blind E2EE relay + per-user SQLite UserDO
  cli/          # @semistrict/loopin — open-source post-quantum E2EE CLI (`loopin` / `npx @semistrict/loopin`) and local stdio MCP bridge (`loopin mcp`)
  extension/    # @loopin/extension — Chrome MV3 host of @loopin/browser-agent (activeTab and optional site access)
  mac/          # @loopin/mac — Mac browser (Swift package + web/ agent and popup pages) hosting @loopin/browser-agent
```

`pnpm build`, `pnpm typecheck` and `pnpm test` cover only TypeScript, so they also run on Linux; the Mac app's Swift build, tests and bundling have their own scripts (below).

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
4. Open the loopin popup on any webpage, click **Sign in**, then switch on **This tab**.
5. Click **Copy** and paste the short share link (e.g. `https://loopin.semistrict.com/tab/k3v`) into your agent. The link serves agent instructions; its ID is this browser's one-character prefix plus the Chrome tab ID in base32.

Run `LOOPIN_E2E_CHROME=1 pnpm --filter @loopin/e2e test` to test the unpacked extension in installed Google Chrome. The suite uses disposable headless profiles, local test accounts and a local Worker. Omit the environment variable to use Playwright Chromium.

### Loopin for Mac

Download the notarized app (Apple silicon, macOS 15+) from [Releases](https://github.com/semistrict/loopin/releases), or build it yourself. Building requires macOS 15+, a Swift 6 toolchain (Xcode or the command line tools) and Node 25.5+ to build the bundled CLI (`node --build-sea`).

```bash
pnpm start:mac        # build the web pages and Loopin.app (apps/mac/build/), then open it
pnpm bundle:mac       # just build apps/mac/build/Loopin.app
pnpm test:swift       # Swift unit tests (bridge contract, storage, tab order, address bar)
pnpm self-check:mac   # bundle, then drive the real agent core in the real app (below)
NOTARY_KEYCHAIN_PROFILE=<profile> pnpm --filter @loopin/mac package
                      # Developer ID-signed, notarized Loopin-<version>-macOS-<arch>.dmg in apps/mac/build/
```

In the app, click the loopin toolbar button and **Sign in** (Bouncer opens in a new tab). From then on every tab is shared with your agents, from the moment it opens: there is no per-tab switch and no Stop button, and the sidebar marks every tab. Tab IDs start over on every launch.

Other apps (and agents) open pages in Loopin like in any browser: `open -b com.semistrict.loopin.browser https://example.com` opens a new selected tab, which the agent then finds with `loopin tabs`. Loopin also offers itself as a default browser for `http`/`https` links.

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
- When several browsers are connected, use `--browser <prefix>` to select one. Named sessions open background tabs in the updated Mac app. Chrome follows the normal site-approval flow.
- Updated browser hosts display a colored agent name in the popup and a matching toolbar dot. In the Mac sidebar use the workspace menu to switch between agents or show all tabs. Each tab follows the last agent to use it. An unnamed command returns it to the ungrouped list.
- Session names travel inside the encrypted command. Sessions share a login, browser profile and permissions. Use separate tabs for concurrent work. This feature is for the CLI and local MCP bridge. Older hosts lack the workspace UI and browser restart check.

#### Website skills

Save a site's instructions and reusable page actions in a local directory. For example, select a shared tab on `https://example.com`, then try the two starter actions.

```bash
loopin skills init outline https://example.com
loopin skills list
loopin skills inspect outline
loopin skills run outline --args '{"selector":"h1"}'
loopin skills run outline highlight --args '{"color":"gold"}'
loopin skills watch outline highlight
loopin skills disable outline
loopin skills enable outline
```

- Edit `~/.config/loopin/skills/outline/` (or `skills/` under your Loopin config directory). `skill.json` sets one exact HTTP(S) origin including the port. Put site instructions in `SKILL.md` and one page function per `<action>.js`. Remove all actions to keep just the guide. Use lowercase letters, digits, hyphens and underscores in names, starting with a letter or digit.
- `run.js` is the default action. Functions receive the JSON object from `--args` and can return a value or promise. They use the same execution environment as `loopin eval`. For example, a `count.js` containing `({ selector = "a" }) => document.querySelectorAll(selector).length` adds `loopin skills run outline count`.
- Review scripts before use. They can read and change the page with your existing access. The CLI checks the origin before sending the encrypted command and the action checks the selected frame’s origin again before running. Use your session's selected tab or pass `--tab <shareId>`. Neither command changes your selection.
- `watch` requires an updated browser agent and interactive terminal approval. It runs immediately and polls every three seconds for completed page loads in that one tab. Use idempotent actions. Rapid loads may be combined and in-page DOM changes alone do not trigger runs. Stop with Ctrl+C. A change of origin, end of sharing, browser agent restart, disabled skill, changed action or failed run ends the watch. Stopping does not undo changes already made to the page.
- Local stdio MCP offers `website_skills`, `website_skill_inspect` and `website_skill_run` for one-off actions. Watching is CLI-only. The hosted MCP service has no access to your local skill directory.

#### Chrome evaluation

Run `loopin eval --help` or read the MCP resource `loopin://evaluation/api` for each connected browser’s API, TypeScript declarations and JavaScript examples. Both work without a shared tab. Offline help shows the bundled reference. After changing the Cap’n Web targets in `apps/extension/src/evaluation/page.ts`, run `pnpm --filter @loopin/protocol generate` to update the declarations and API identifier.

Starting in extension 0.12.0, `loopin eval`, `browser_evaluate` and website skills execute in a disposable worker owned by a sandboxed iframe in a Chrome offscreen document. The extension passes a fresh MessagePort to the iframe. Cap’n Web exposes a small set of operations on the original shared frame. The worker has no direct access to extension APIs, the live window, cookies or the network. The Mac app retains its native host’s live page interpreter.

```bash
loopin eval '() => document.title'
loopin eval 'async () => {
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

Loopin.app carries everything a coding agent needs: `Contents/Helpers/loopin` is the CLI built as a Node single executable (`pnpm --filter @semistrict/loopin build:sea`), and `Contents/Resources/skills/` holds the repository's `skills/`. At startup the app offers to install them (and **Loopin → Install Command-Line Tool & Agent Skills…** does it any time) as symlinks into the app: `~/.local/bin/loopin`, `~/.agents/skills/<name>`, and `~/.claude/skills/<name>` when Claude Code is set up. It never replaces a file or link that isn't its own.

The `loopin-browser` skill is a stub that runs `loopin skill`, which prints the guide built into that CLI version (`packages/mcp-tools/guides/loopin-browser.md`), so the instructions always match the installed app. Then "open example.com in Loopin" is all an agent needs to hear.

#### Skills over MCP

Both MCP servers (hosted `/mcp` and the local `loopin mcp`) serve the same skills through the [MCP Skills Extension](https://skills.extensions.modelcontextprotocol.io/specification/beta/skills) (`io.modelcontextprotocol/skills`): they declare it, answer `skills/list` and `skills/get`, and serve `skill://loopin-browser/SKILL.md` through `resources/read`. Over MCP the SKILL.md carries the guide itself under the installable skill's frontmatter, and the servers' `instructions` point at it for clients without the extension. `@loopin/mcp-tools` generates `src/skills.generated.ts` (contents, sizes, `sha256` digests) from `guides/` and `skills/`: after editing either, run `pnpm --filter @loopin/mcp-tools generate` (a test fails while it is stale).

The self-check (`apps/mac/scripts/self-check.mjs`) launches the app with throwaway storage and `--self-check`: the agent page boots the core, starts and cancels a Bouncer device login, then, signed in with a stand-in session against an in-page fake backend, checks that every tab is shared and nothing can stop sharing one, and runs every agent command through the core's WebSocket dispatch on a local fixture page, example.com and github.com; the app clicks the popover's Copy button and a link like a user. A URL is also handed to the app as `open` does (a GetURL Apple event), which must open in a selected tab that the agent shares. It prints each check and writes `apps/mac/self-check/out/report.json` with popover, tab and toolbar images. It needs network access.

### Optional Post-Quantum End-to-End Encrypted CLI (Blind Relay Mode)

If you want the Cloudflare backend to act strictly as a blind ciphertext proxy (unable to read URLs, titles, snapshots, screenshots, clicks, or typed text):

1. Run directly via `npx` (Node 22+) or build from source, and sign in with the open-source CLI (Bouncer certifies your CLI's post-quantum keys directly — confirm the displayed fingerprint on Bouncer before approving):

   ```bash
   npx @semistrict/loopin login
   # or from this repo:
   pnpm --filter @semistrict/loopin build
   node apps/cli/dist/cli.js login
   ```

2. Sign in to the loopin Chrome extension (`0.6.0+`, which also certifies its `ML-KEM-1024 + P-384` + `ML-DSA-87` keys directly with Bouncer). No manual `loopin pair` step is required! Optionally switch on **Encrypted CLI only** in the extension popup to block hosted `/mcp` commands and stop sending plaintext tab URLs/titles to Cloudflare.
3. Use either direct CLI subcommands or the local stdio MCP server:

   ```bash
   loopin browsers
   loopin inventory --json
   loopin open https://example.com/
   loopin tabs
   loopin snapshot
   loopin mcp    # Local stdio Playwright-MCP server over PQ E2EE (e.g. `claude mcp add loopin -- loopin mcp`)
   ```

   Manage or revoke any certified device anytime under **Your devices** on Bouncer (`https://bouncer.semistrict.com/`). Manual out-of-band pairing (`loopin pair lp2....`) remains available as an optional fallback.

### Deploying Everything

Redeploy both the Cloudflare Worker backend and the Chrome Web Store extension in one command (uses keyless `gcloud` service-account impersonation configured in gitignored `apps/extension/.env.cws`):

```bash
pnpm redeploy            # or: pnpm run deploy
pnpm run deploy:backend  # Cloudflare Worker only
pnpm run deploy:extension # Build dist + .zip/.crx + upload & submit to CWS
```

## Playwright-MCP-Compatible Tools

- `browser_snapshot` — YAML accessibility tree snapshot with `[ref=eN]` element refs (`onlyInteractive`, `includePatterns`)
- `browser_click` — Click or double-click an element by `ref`
- `browser_hover` — Hover over an element by `ref`
- `browser_drag` — Drag and drop between `startRef` and `endRef`
- `browser_select_option` — Select dropdown option(s) by value or label
- `browser_type` — Type text into an editable element (`submit`, `slowly`)
- `browser_press_key` — Press a keyboard key
- `browser_list` — List connected browsers by name and short ID, including browsers with no shared tabs (`loopin browsers`). The ID is the first character of that browser’s tab share IDs.
- `browser_inventory` — Inspect all connected browsers, or pass `browser` to inspect one (`loopin inventory [--browser <id>] [--json]`). Lists saved host grants separately from live shared domains, open tabs by window and position, and the last 20 shared tabs closed this browser session. Unshared Chrome tabs expose only their position, window and active state. Paused tabs omit page details. Older agents return shared tabs only, with unknown permissions and recent closures. Inventory leaves the current selection alone.
- `browser_open_tab` — Open and select an HTTP(S) URL in a connected browser (`loopin open <url> [--browser <id>]`). Supply the `browser` ID when several browsers are available. No shared tab is needed. Chrome reuses existing site grants. For a new site, choose **Allow this site** in the loopin popup and confirm in Chrome to save access. **Cancel** stops sharing the new tab. For temporary access, use **Extensions → loopin** on that tab.
- `browser_navigate` / `browser_navigate_back` / `browser_navigate_forward` — Navigate the shared tab (same-origin navigations keep Chrome's `activeTab` grant and return a fresh snapshot; cross-origin navigations pause access unless the destination already has a site grant)
- `browser_take_screenshot` — Capture the visible viewport, or one element by `ref` (scrolled into view), as an MCP image (`png` or `jpeg`)
- `browser_wait_for` — Wait for time, text to appear, or text to disappear
- `browser_evaluate` — Run a function on the selected frame or a target `ref`. See Chrome evaluation above.
- `browser_done` — Tell the user you have finished in the tab: the page shows a green ✓ with your optional `message` (e.g. "Token created") and the toolbar badge reads `DONE`; any later command clears it
- `browser_tabs` — Inspect extension connection status and shared tab state

## License

BSD 3-Clause. See [LICENSE](LICENSE).
