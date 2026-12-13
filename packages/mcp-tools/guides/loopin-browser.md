# loopin browser guide

Use `loopin browsers` or the MCP tool `browser_list` to find connected browsers, even when no tabs are shared. Each browser has a short ID such as `k`. The tab share IDs for that browser start with the same character.

- Use **Loopin.app** by default. Every tab in the app is shared. If the app is closed, launch it with `open -b com.semistrict.loopin.browser` and list browsers again.
- Use the **Chrome extension** when the user asks for Chrome or an existing Chrome tab. Existing tabs stay private until the user shares them.

## Parallel agents

Use a distinct name per CLI agent. Set `LOOPIN_SESSION=frontend` in that agent's environment or pass `--session frontend` on every command. A local MCP server can start with `loopin mcp --session frontend`. Keep using the name assigned to you.

- Start with `loopin --session frontend select <shareId>`, `snapshot --tab <shareId>` or `open <url>`. A named session never guesses a tab. Use `loopin sessions` to see local selections.
- Use separate tabs. Sessions share browser data and access rights. The last agent to use a tab determines its workspace.
- A closed or stale selection needs an explicit new selection. Respect a user's decision to stop sharing.

## Local website skills

- Use `loopin skills list` or local MCP `website_skills` to find a skill for the exact site origin. Read its guide and code with `loopin skills inspect <name>` or `website_skill_inspect`. Only use trusted actions within the user's request.
- Use `loopin skills run <name> [action] --tab <shareId> --args '{"key":"value"}'` or `website_skill_run`. The default action is `run`. Omit the arguments for an empty object and the tab to use the session's explicit selection.
- When asked to save a workflow, use `loopin skills init <name> <origin>`. Edit the local SKILL.md and replace the example scripts with one page function per action, e.g. `({ selector }) => document.querySelectorAll(selector).length`. Delete unused examples. Leave approval of `loopin skills watch` to the user in their terminal.

## Open a new tab

1. Choose the intended browser. If several are connected, specify its ID. When only one is connected, you can omit the ID.
2. Run `loopin open "<url>" --browser k` or call `browser_open_tab` with `{"browser":"k","url":"https://example.com/"}`. Use the actual ID and URL. This selects the new tab and returns its share ID.
3. If access is paused, wait for the user to choose **Allow this site** in the loopin popup and confirm in Chrome. For temporary access, use **Extensions** (puzzle piece) → **loopin** on the new tab. Continue in the same tab after approval. If the user cancels, stop.
4. Run `loopin snapshot` or call `browser_snapshot` to read the selected page.

## Use an existing tab

Run `loopin tabs` or call `browser_tabs` to list shared tabs. In Chrome, if the desired page is missing, ask the user to click the loopin icon on it and enable **This tab**. Select it with `loopin select <shareId>` or `browser_snapshot` with the `tab` argument. Use `loopin navigate "<url>"` to reuse the selected tab.

Same-origin navigation keeps access. A cross-origin jump to a site without permission pauses access with `ACTIVE_TAB_REQUIRED`. Ask the user to click the loopin icon on that tab once to resume. The page overlay has a **Stop** button: after the user presses it, commands fail with `TAB_NOT_FOUND`. Treat that as the user taking the tab back.

## Working in a tab

- `loopin --help` lists every command. Read with `snapshot` (`--interactive` to trim it) and act on its `[ref=eN]` refs; refs go stale after the page changes, so take a fresh snapshot.
- Give every action an `--element "<label>"` the user can read: it shows next to the cursor on their screen ("Generate token", not "e14").
- To see how something looks, `loopin screenshot --ref <ref> --out <file>` captures just that element; without `--ref` it captures the viewport.
- Let the user complete passkeys, 2FA and payment confirmations themselves; wait with `loopin wait --text ...`.
- When the task is done, `loopin done "<short summary>"`. The page shows a green check so the user knows they can take over.

## When something is missing

Run these checks only when a step above fails:

- **Not signed in** (`loopin status` says so, or commands fail on auth): `loopin login`, then tell the user to confirm the code and fingerprint on Bouncer and approve.
- **`open -b` can't find the app:** Loopin.app isn't installed or has never been opened. Ask the user to install and open it, or offer the Chrome extension.
- **`loopin browsers` shows no Loopin browser after launch:** check that the app is signed in. Ask the user to click the loopin toolbar button in Loopin and **Sign in**.

When the user states a lasting preference ("always use Chrome for loopin"), save it to memory and follow it from then on.
