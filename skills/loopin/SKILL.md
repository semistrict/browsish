---
name: loopin
description: Open and drive pages in the user's own browser with loopin, through its Chrome extension or the standalone Loopin Browser. Covers installing, signing in, sharing tabs, every command and what to do when one fails. Use when the user says loopin, pastes a loopin tab link, asks to open a URL in loopin, or wants you working in their real, signed-in browser where they can watch.
---

# loopin guide

loopin lets you work in a browser the user can watch, with their logins.
You run the `loopin` CLI (or its local MCP server), and it controls one of these browsers:

| Browser | What it is | What you can reach |
| --- | --- | --- |
| **Chrome extension** | The Chrome the user already works in, with their logins | Tabs the user shares, and new tabs on sites they allow |
| **Loopin Browser** | A standalone app with logins of its own (macOS, Windows, Linux) | Every tab, from the moment it opens |
| **Browsish** (usually browser ID `b`) | The user's cloud browser | Every tab. It wakes by itself; `loopin browsish <status\|wake\|sleep\|record>` controls it |

### Which browser to use

1. The one the user names, now or as a lasting preference. When they state one ("always use Chrome for loopin"), save it to memory. Use Browsish only when they ask for their cloud browser or for remote tabs.
2. Otherwise the one they already have: whichever `loopin browsers` lists, or one that `loopin status` shows as set up but offline, once it is open again. Do not start or install another. If it lists both Chrome and Loopin Browser, use Chrome.
3. If they have neither, let them choose, and suggest the Chrome extension: it works in the browser and logins they have. Loopin Browser needs no installation, but they sign in to each site again there. Set up the one they pick.

## Set up

Start with `loopin status` and `loopin browsers`.
If they show a sign-in or local mode, and the browser you need, skip to [Work in a tab](#work-in-a-tab).

### 1. The CLI

It needs Node 22+.
Run it with `npx -y @semistrict/loopin <command>`, or install it with `npm install -g @semistrict/loopin`.
This guide writes `loopin` for either one.

To run it from source instead, with Node 22.12+ and pnpm, use `node apps/cli/dist/cli.js` in place of `loopin`:

```sh
git clone https://github.com/semistrict/browsish
cd browsish
pnpm install --frozen-lockfile
pnpm --filter @semistrict/loopin build
node apps/cli/dist/cli.js login
```

### 2. Sign in

Run `loopin login` (`npx -y @semistrict/loopin login`), on the machine you run on.
It waits until the user approves, so run it in the background and give the user the link, code and fingerprint it prints.
They confirm that both match on Bouncer, the sign-in page, and approve.
The browser must be signed in to the same account.

If you run on the same computer as the browser, you can skip accounts: see [Local mode](#local-mode).
Browsish always needs this sign-in, and cannot be reached in local mode.

### 3. A browser

[Which browser to use](#which-browser-to-use) says which of these to set up.

**Chrome extension:** ask the user to

1. add loopin from the [Chrome Web Store](https://chromewebstore.google.com/detail/bckkdkglbcghhkppcpdigcpgjccdggig),
2. click the loopin icon in the toolbar (it may be under **Extensions**, the puzzle piece) and choose **Sign in**,
3. on a page they want to share, open loopin and switch on **This tab**.

They can **Copy** a link to the tab for you, such as `https://loopin.semistrict.com/tab/k3v`.
The last part (`k3v`) is the tab's share ID.

**Loopin Browser:** run `loopin browser`, with a URL to open a page at once.
The command keeps running for as long as the window is open, so start it in the background.
The first time, it prints a sign-in link and code for the user to approve; they can also click the loopin toolbar button and **Sign in**.
Logins and tabs are kept between launches.
`--profile <name>` keeps a separate set.

**Browsish:** there is nothing to install. After `loopin login`, `loopin browsers` lists it.

Check with `loopin browsers`.
Each browser has a one-character ID, such as `k`, and the share IDs of its tabs start with it.

### Use it as an MCP server

`loopin mcp` runs a local stdio server with the same access and encryption as the CLI, for example `claude mcp add loopin -- npx -y @semistrict/loopin mcp`.
Its tools match the commands below: `loopin open` is `browser_open_tab`, `loopin snapshot` is `browser_snapshot`, and so on.

## Work in a tab

```sh
loopin open "https://example.com/" --browser k      # a new tab, or: loopin tabs, then loopin select <shareId>
loopin wait --access                                # if Chrome paused it for site approval; returns a snapshot once allowed
loopin snapshot                                     # read the page; elements carry refs like [ref=e12]
loopin type e12 "release notes" --element "Search field" --submit
loopin snapshot                                     # refs go stale when the page changes
loopin stop                                         # finish interacting so the loopin pill and badge go away
```

- **Stay out of the user's way.** They keep using the browser while you work, and everything except screenshots in Chrome works in a background tab. Pass `--foreground` to `loopin open` only when they asked to see the page.
- **Label what you do.** The `--element` text shows next to a cursor on the user's screen: write "Generate token", not "e14".
- **Leave sign-ins and confirmations to the user.** Let them sign in, approve access between apps, and complete passkeys, 2FA and payments themselves. Tell them which tab needs them, by its title, and wait with `loopin wait --text "..."` or by checking `loopin tabs`.
- **Clean up when you are done.** Run `loopin stop [<shareId>]` (or `loopin stop-site <site>` for all tabs on a site) when you are finished interacting and want to leave the page open for the user with the loopin pill and toolbar badge gone immediately. In Chrome this stops sharing the tab(s) while keeping any saved site access; in Loopin Browser it clears the pill and activity badge. Use `loopin done [<summary>]` only if you want to leave a brief green check summary on the page while keeping the tab shared.
- **Respect Stop.** Chrome shows a **Stop** button on the page while you work. After the user presses it, commands fail with `TAB_NOT_FOUND`. Do not ask to reconnect unless they want to continue.

### Commands

`loopin --help` lists everything, and `loopin <command> --help` shows one command.
Add `--tab <shareId>` to act on a tab other than the selected one, and `--json` for raw output.

| To | Run |
| --- | --- |
| List browsers, tabs, or saved access | `loopin browsers`, `loopin tabs`, `loopin inventory` |
| Open, select or close a tab | `loopin open <url>`, `loopin select <shareId>`, `loopin close <shareId>` |
| Read the page | `loopin snapshot`, trimmed with `-i`/`--interactive`, `-c`/`--compact`, `-s`/`--selector <css>`, `-d`/`--depth <n>`, `--delta`, `--full`, or `--include <pattern>` |
| Go somewhere | `loopin navigate <url>`, `loopin back`, `loopin forward` |
| Click or hover | `loopin click <ref> --element "..."` (`--double`; `--selector <css>` if the element has no ref), `loopin hover <ref>` |
| Replace a field's text | `loopin type <ref> "text" --element "..."` (`--submit` presses Enter; `--slowly` appends key by key) |
| Fill several fields at once | `loopin fill-form '[{"ref":"e3","type":"textbox","value":"Ada"},{"ref":"e5","type":"checkbox","value":true}]'` (also `radio`, `combobox`, `slider`) |
| Run multiple actions in one round-trip | `loopin batch '[["type","e3","Ada"],["select","e4","Admin"],["click","e9"]]'` (or `loopin batch -` from stdin) |
| Choose from a dropdown | `loopin select-option <ref> <value> --element "..."` |
| Press a key, or drag | `loopin press Enter`, `loopin drag <startRef> <endRef>` |
| Wait | `loopin wait --access [--time <sec>]`, `--text "Saved"`, `--text-gone "Loading"`, `--time <seconds>` |
| Stop interacting | `loopin stop [<shareId>]`, `loopin stop-site <site>` (clears pill & badge; keeps saved site access) |
| Mark done | `loopin done [<summary>]` (shows a green check summary on the page) |
| See how it looks | `loopin screenshot --out page.jpg` (`--ref <ref>` for one element) |
| Run JavaScript | `loopin eval` (see [Evaluate JavaScript](#evaluate-javascript)) |

- **Modals and duplicate buttons.** When a modal dialog (`aria-modal="true"`) is open, snapshots automatically scope to the modal (pass `--full` for the background page). Unnamed icon controls and duplicate-named buttons (like repeated `Edit` buttons in a table) carry `[hint="in:..."]` row/card context.
- **Run JavaScript.** `loopin eval -` reads the function from stdin (use a quoted heredoc to avoid shell escaping issues).
- **Pages still loading.** After a navigation, loopin waits up to 5 seconds for the page to load and stop changing. It cannot see requests that are still running. If something you expect is missing, `loopin wait --text "..."` before you conclude that it is not there.
- **When you know what to expect**, add `--text "..."` to `navigate`, `back`, `forward` or `click`, for example `loopin click e7 --element "Save" --text "Changes saved"`. It answers as soon as the resulting page shows that text, which saves a separate `loopin wait`. `--text-gone "Loading"` waits for a text to go away. After 8 seconds, or `--time <seconds>` (at most 15), you get the page as it is, with a note. Text that was already there before a click matches at once, so name one that only the result has.
- **Screenshots.** Prefer a snapshot, which never interrupts the user. Chrome can capture only the tab the user is looking at, so a background tab is refused unless you add `--foreground`, which briefly switches them to it and back.
- **Embedded frames.** In Loopin Browser on Windows and Linux, frames that a page embeds from another site cannot be read or used.

### Several agents at once

Give each agent its own name: set `LOOPIN_SESSION=frontend`, pass `--session frontend` on every command, or start its server with `loopin mcp --session frontend`.
Keep using the name you were given.

- Each named session has its own selected tab, and never guesses one: `open` or `select` a tab first. `loopin sessions` lists them.
- Work in separate tabs. Sessions share the browser's logins and access.

## Access in Chrome

In Chrome, you can reach only what the user lets you.
The other browsers share every tab, so none of this applies there.

- **An open tab that is not listed** is not shared. Ask the user to click the loopin icon on it and switch on **This tab**.
- **A new tab on a new site** starts paused. Ask the user to switch to it, choose **Allow this site** in the loopin popup and confirm in Chrome (or click **Extensions → loopin** there for temporary access to this tab only), and wait for it with `loopin wait --access [--tab <shareId>] [--time <sec>]` (MCP: `browser_wait_for` with `access: true`, default timeout 120s, max 600s). It resolves as soon as the user grants access and returns the page snapshot and access scope. If they cancel or close the tab, it fails with `TAB_NOT_FOUND` — stop.
- **What you hold** is on the `Access` line of a snapshot. `saved for <site>` also works in new tabs and when the tab comes back to the site. `this tab only, until it leaves the site` is temporary. Older versions of the extension do not say.
- **Moving within a site keeps access.** Moving to another site without saved access, including through a sign-in redirect, pauses it with `ACTIVE_TAB_REQUIRED`: ask the user to click the loopin icon on that tab once (**Always allow this site** in the popup avoids the next interruption), and wait with `loopin wait --access`.
- **Chrome's own pages** and the Chrome Web Store can never be used (`RESTRICTED_URL`).
- `loopin inventory` lists saved sites, shared tabs, and up to 20 shared tabs closed recently. Tabs that are not shared show only their position.

### Give up access

Do this only when the user asks, for example "you're done with that site, remove your access".

- `loopin revoke <site>` removes the site's saved access and stops sharing every tab on it.
- `loopin unshare <shareId>` stops sharing one tab, and leaves any saved access to its site.

Both apply at once to every agent, and only the user can give access back.
The answer lists what was removed and what is left: tell the user both.
If the command fails, some tabs may be unshared already: say what the error says, and check `loopin inventory` for what is left.
In the browsers that share every tab, both are refused; the user ends access by signing out in the loopin popup.

### Closing tabs

Close a tab you opened once neither you nor the user needs it.
You cannot close tabs that the user or another agent opened (`TAB_NOT_OWNED`).

## Evaluate JavaScript

Prefer the commands above for navigating and acting.
For anything else, run `loopin eval --help` first (over MCP, read `loopin://evaluation/api`): it prints the API of each connected browser, with types and examples.

```sh
loopin eval --description "Reading the page title" '() => document.title'
loopin eval --description "Reading the field" --ref e12 '(el) => el.value'
loopin eval --description "Filling the search field" 'async () => {
  const field = await page.querySelector("#search")
  if (field) await field.fill("release notes")
}'
```

- `--description` is what the user sees while the script runs: a short action, at most 80 characters, with nothing sensitive in it.
- **In Chrome**, the function runs in a sandbox on a copy of the page. It cannot use the page's own JavaScript, cookies or the network, and changes to the copy do not reach the page. For the live page, use `await page.querySelector(css)` or `querySelectorAll(css)`, and await each call on what they return: `textContent()`, `getAttribute(name)`, `value()`, `fill(text)`, `click()`, `focus()`, `scrollIntoView()`, `highlight(color)`.
- **In Loopin Browser**, the function runs in the live page.

### Website skills

The user can keep instructions and scripts for a site on this machine, as local website skills.

- `loopin skills list` shows them, and `loopin skills inspect <name>` prints a skill's guide and code. Read both before you run one, and use only what the user's request calls for.
- `loopin skills run <name> [action] --description "Reading headings" --args '{"selector":"h1"}'` runs an action, `run` by default.
- When the user asks to save a workflow, `loopin skills init <name> <origin>` creates one to edit: instructions in `SKILL.md`, and one page function per `<action>.js`. Delete the examples you do not use.
- `loopin skills watch` repeats an action on every page load. Leave starting it to the user, in their own terminal.

## Local mode

When you run on the same computer as the browser, loopin can work without an account, and nothing leaves the machine.

- **Loopin Browser:** `loopin browser --local`.
- **Chrome:** the user chooses **Use locally (same machine)** in the loopin popup, or **This computer** if they are signed in. If the link they copy ends in `#pair=lp2...`, run `loopin pair "<the part after #pair=>" --local` once.
- Then add `--local` to every command, or run `loopin local enable` once to make it the default (`loopin local disable` goes back).
- Optionally, `loopin local install` lets Chrome start the local connection by itself from then on.

Local mode cannot reach a browser on another computer, nor Browsish.
If you run on a server, in a container or in the cloud, ask the user to click **Another computer** in the loopin popup, which keeps their tabs shared, then run `loopin login` and use the new link.

## When something fails

| What you see | What to do |
| --- | --- |
| Not signed in, or an authentication error | `loopin login`, as in [Sign in](#2-sign-in) |
| No browser is listed | Have the user open the browser they have set up, or start it if it is Loopin Browser; with none, see [Which browser to use](#which-browser-to-use). Check that it is signed in to the account `loopin status` shows, or that both sides use local mode |
| `ACTIVE_TAB_REQUIRED` | Ask the user to allow the site and wait with `loopin wait --access`: see [Access in Chrome](#access-in-chrome) |
| `TAB_NOT_FOUND` | The tab was closed or the user stopped sharing it. Check `loopin tabs`, and do not switch to another tab by guessing |
| Browsish is not listed, or `loopin browsish` says you are not signed in | You are in local mode, or signed in without access to Browsish. Run `loopin login`, which also makes the account the default instead of local mode; `loopin local enable` goes back |
| `UPGRADE_REQUIRED` | The browser is older than the command. Ask the user to update the extension, or restart Loopin Browser with the newest CLI |
| `E2EE_REQUIRED` | You are using a server the user has not allowed. Go back to the CLI or `loopin mcp` |
| `loopin browser` finds no host binary | Reinstall `@semistrict/loopin` without omitting optional dependencies, or build it from source with `cargo build --release -p loopin-host` |
| A command here is unknown, or works differently | `loopin skill` prints this guide as it was for the installed version. Follow that one, or update the CLI |

If loopin itself misbehaves, run `loopin report "<summary>" -m "<details>"`.
It sends your description and safe diagnostics, without page addresses or content.
Add `--include-url`, `--include-snapshot` or `--include-screenshot` only when the user wants that attached.

## Privacy

The CLI, `loopin mcp` and the browser encrypt commands and results between them, end to end.
This is **Encrypted CLI only**, and it is on by default.
The relay between them sees only connection details, such as IDs, message sizes and timing.
Never switch to an unencrypted connection because something failed.

## Hosted MCP backup

Only if the CLI cannot run and the user explicitly opts in, use hosted MCP.
The service can read shared URLs, titles, commands and results.
A configured server or a link is not consent.

The user can opt in from the loopin popup: expand **End-to-end encryption** and turn off **Encrypted CLI only**.
Then connect to `https://loopin.semistrict.com/mcp` over Streamable HTTP and sign in.
Never change this setting for the user.

Browsish has no such setting, since its browser runs in the cloud.
There the user opts in by opening the Loopin panel in Browsish's toolbar and choosing **Turn on**, which gives hosted MCP every tab of that browser.
It uses their Browsish sign-in; if it asks them to sign in to Browsish again, they do that once.
