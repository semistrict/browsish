# loopin browser guide

Chrome and Loopin Browser default to **Encrypted CLI only**. Use the open-source CLI directly or run `loopin mcp` for local stdio MCP. Both encrypt commands and results end to end. Sign in to the browser and run `loopin login` with the same account. Confirm the code and device fingerprint on Bouncer.

For agents running on the **same machine** as the browser, loopin also has an optional **Local mode** (no Cloudflare relay, no account): choose **Use locally (same machine)** in the browser popup and pass `--local` (or run `loopin local enable`). If a shared tab link includes `#pair=lp2...`, run `loopin pair "<token>" --local` first to auto-start the local relay and pair once. If you are running on a **different computer** (remote server, container, or cloud agent) and the user accidentally shared a local link or `loopin --local` finds no browser, tell the user to open the loopin popup and click **Another computer** (to sign in with Bouncer — their shared tabs stay shared), run `loopin login` on your machine, and use the new link instead.

If the CLI is missing, use `npx -y @semistrict/loopin login` with Node 22+ or run from source with Node 22.12+ and pnpm.

```sh
git clone https://github.com/semistrict/browsish
cd browsish
pnpm install --frozen-lockfile
pnpm --filter @semistrict/loopin build
node apps/cli/dist/cli.js login
```

In the commands below, substitute `npx -y @semistrict/loopin` or `node apps/cli/dist/cli.js` from the checkout root for `loopin`.

**Hosted MCP is a backup only if the CLI cannot run.** Never switch automatically after an error or because a server is configured. Only the user should opt in by turning off **Encrypted CLI only** under **End-to-end encryption** in the popup. Hosted MCP can read shared URLs, titles, commands and results. For `E2EE_REQUIRED`, return to the CLI or its local stdio server.

## Find the browser

Use `loopin browsers` or the MCP tool `browser_list` to find connected browsers, even when no tabs are shared. Each browser has a short ID such as `k`. The tab share IDs for that browser start with the same character.

- Use **Loopin Browser** by default. Every tab in the browser is shared while signed in. There is no per-tab Stop button. If the browser is closed, launch it with `loopin browser` (or `npx -y @semistrict/loopin browser`) and list browsers again.
- Use **Browsish** (typically browser ID `b`) when the user asks for their cloud browser or headless remote tabs. Every tab in Browsish is accessible directly through `loopin tabs`, `loopin open --browser b`, `loopin snapshot`, etc. (waking automatically when sleeping), and cloud lifecycle/recording/Tailscale controls live under `loopin browsish <status|wake|sleep|snapshot|reset|record|tailscale>`.
- Use the **Chrome extension** when the user asks for Chrome or an existing Chrome tab. Existing tabs stay private until the user shares them.

Run `loopin inventory --json` or call `browser_inventory` with `{}` for a read-only report by browser. Filter with `--browser k` or `{"browser":"k"}`. Saved site grants allow access on that site. Only live shared tabs can take commands. Paused shares need approval. Unshared tabs show their window, position and active state only. Recent closures cover up to 20 shared tabs this browser session. An older browser reports shares only, with unknown grants and history.

## Parallel agents

Use a distinct name per CLI agent. Set `LOOPIN_SESSION=frontend` in that agent's environment or pass `--session frontend` on every command. A local MCP server can start with `loopin mcp --session frontend`. Keep using the name assigned to you.

- Start with `loopin --session frontend select <shareId>`, `snapshot --tab <shareId>` or `open <url>`. A named session never guesses a tab. Use `loopin sessions` to see local selections.
- Use separate tabs. Sessions share browser data and access rights. The last agent to use a tab determines its workspace.
- A closed or stale selection needs an explicit new selection. Respect a user's decision to stop sharing.

## Evaluate JavaScript

Run `loopin eval --help` or read the MCP resource `loopin://evaluation/api` before writing a function. It lists the API reported by each connected browser, TypeScript signatures and JavaScript examples. Match the first character of the share ID to the browser. If its API is unknown, do not assume sandbox isolation or live element handles.

Include the optional `--description` (CLI) or `description` (MCP) on each script or website skill. Choose a short action phrase that makes sense to the person watching the tab. Use at most 80 characters and omit sensitive data.

In Chrome 0.12+, `loopin eval`, `browser_evaluate` and website skills run in a fresh sandbox. Read a snapshot with `loopin eval --description "Reading the page title" '() => document.title'` or call `browser_evaluate` with `{"description":"Reading the selected field","function":"(el) => el.value","ref":"e12"}` using a ref from the latest snapshot. The snapshot belongs to the selected frame. Page globals, direct network access, cookies and extension APIs are unavailable. Changes to the snapshot stay local except for supported background highlights.

For live actions, await each operation. For example, `loopin eval --description "Filling the search field" 'async () => { const field = await page.querySelector("#search"); if (field) await field.fill("release notes"); }'`. Use `await page.querySelectorAll(css)` for multiple matches. Element methods include `textContent()`, `getAttribute(name)`, `value()`, `highlight(color)`, `scrollIntoView()`, `focus()`, `click()` and `fill(text)`. Handles expire when evaluation ends, the document changes, the element is replaced or sharing stops. Prefer the built-in browser commands for navigation and actions across browsers. Native Loopin and older Chrome agents use a live page interpreter.

## Local website skills

- Use `loopin skills list` or local MCP `website_skills` to find a skill for the exact site origin. Read its guide and code with `loopin skills inspect <name>` or `website_skill_inspect`. Only use trusted actions within the user's request.
- Use `loopin skills run outline --description "Reading headings" --tab <shareId> --args '{"selector":"h1"}'` or `website_skill_run` with `{"name":"outline","description":"Reading headings","args":{"selector":"h1"}}`. The default action is `run`. Omit the arguments for an empty object and the tab to use the session's explicit selection.
- When asked to save a workflow, use `loopin skills init <name> <origin>`. Edit the local SKILL.md and replace the example scripts with one page function per action, e.g. a count action with `({ selector }) => document.querySelectorAll(selector).length` and `--description "Counting matching elements"`. Delete unused examples. Leave approval of `loopin skills watch outline highlight --description "Highlighting headings after reload"` to the user in their terminal.

## Open a new tab

1. Choose the intended browser. If several are connected, specify its ID. When only one is connected, you can omit the ID.
2. Run `loopin open "<url>" --browser k` or call `browser_open_tab` with `{"browser":"k","url":"https://example.com/"}`. Use the actual ID and URL. This makes the new tab your current tab and returns its share ID. It opens in the background, so the user keeps their place. Add `--foreground` (`"foreground":true`) only when the user asked to see the page.
3. If access is paused, ask the user to switch to the new tab, then wait for them to choose **Allow this site** in the loopin popup and confirm in Chrome. For temporary access, use **Extensions** (puzzle piece) → **loopin** on the new tab. Continue in the same tab after approval. If the user cancels, stop.
4. Run `loopin snapshot` or call `browser_snapshot` to read the selected page.
5. When you no longer need a tab you opened, run `loopin close <shareId>` or call `browser_close_tab` with the `tab` argument. Keep it open if the user may want to see the result. You cannot close tabs that the user or another agent opened.

## Use an existing tab

Run `loopin tabs` or call `browser_tabs` to list shared tabs. In Chrome, if the desired page is missing, ask the user to click the loopin icon on it and enable **This tab**. Select it with `loopin select <shareId>` or `browser_snapshot` with the `tab` argument. Use `loopin navigate "<url>"` to reuse the selected tab.

The `Access` line of a snapshot says what access you hold. `saved for <site>` means the user allowed the site for good: it works again when the tab comes back, and in new tabs. `this tab only, until it leaves the site` is temporary. Older versions of loopin do not say.

In Chrome, same-origin navigation keeps access. A cross-origin jump to a site without permission pauses access with `ACTIVE_TAB_REQUIRED`. Ask the user to click the loopin icon on that tab once to resume. The page overlay has a **Stop** button: after the user presses it, commands fail with `TAB_NOT_FOUND`. Treat that as the user taking the tab back.

## Give up access when the user asks

Do this only when the user asks you to, for example "you're done with that site, remove your access".

- `loopin revoke <site>` or `browser_revoke_site` removes the site's saved grant and stops sharing every tab on it. Add `--browser <id>` when several browsers are connected.
- `loopin unshare <shareId>` or `browser_unshare_tab` stops sharing one tab. A saved grant of its site stays.

Both take effect at once for every agent. The answer lists what was removed and what is left, read back from the browser: tell the user both. If the command fails, do not claim either way: say what the error says, since some tabs may be unshared already, and look at `loopin inventory` or `browser_inventory` for what is left. Only the user can give access again.

## Working in a tab

- `loopin --help` lists every command. Read with `snapshot` (`--interactive` to trim it) and act on its `[ref=eN]` refs; refs go stale after the page changes, so take a fresh snapshot.
- Give every action an `--element "<label>"` the user can read: it shows next to the cursor on their screen ("Generate token", not "e14").
- To see how something looks, `loopin screenshot --ref <ref> --out <file>` captures just that element; without `--ref` it captures the viewport. Chrome can capture only the tab the user is looking at, so a background tab fails unless you add `--foreground`, which briefly switches the user to it and back. Prefer `snapshot`, which never interrupts them.
- Let the user complete passkeys, 2FA and payment confirmations themselves; wait with `loopin wait --text ...`.
- When the task is done, `loopin done "<short summary>"`. The page shows a green check so the user knows they can take over.

## When something is missing

Run these checks only when a step above fails:

- **Not signed in** (`loopin status` says so, or commands fail on auth): `loopin login`, then tell the user to confirm the code and fingerprint on Bouncer and approve.
- **`loopin browser` can't find its host binary:** install `@semistrict/loopin` via npm/npx (which installs the platform binary) or build from source with `cargo build --release -p loopin-host`.
- **`loopin browsers` shows no Loopin browser after launch:** check that the browser is signed in. Ask the user to click the loopin toolbar button in Loopin Browser and **Sign in**.

## Reporting a loopin problem

If loopin itself misbehaves (unexpected errors, broken commands, hangs, or protocol/extension issues), submit a report with `loopin report "<summary>" -m "<details>"` or the MCP tool `report_problem`. By default this sends only your description and safe diagnostics (versions, OS, error code, connected browser names) without page URLs, titles, snapshots, or screenshots. Only pass `--include-url`, `--include-snapshot`, or `--include-screenshot` (or the corresponding MCP booleans) when the user explicitly wants page context attached.

When the user states a lasting preference ("always use Chrome for loopin"), save it to memory and follow it from then on.
