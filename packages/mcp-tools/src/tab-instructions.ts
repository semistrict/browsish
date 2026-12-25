import { DEFAULT_LOCAL_RELAY_PORT } from "@loopin/protocol";
import { CLI_FROM_SOURCE } from "./cli-setup";

export interface TabInstructionsOptions {
  e2eeOnly?: boolean;
  /** Render local-only (same-machine) instructions instead of cloud/Bouncer instructions. */
  local?: boolean;
  /** Optional custom loopback port when rendering local instructions from a remote doc URL. */
  localPort?: number;
}

export function isE2eeOnlyQuery(searchParams: URLSearchParams): boolean {
  const e2ee = searchParams.get("e2ee");
  if (e2ee !== null) {
    const norm = e2ee.toLowerCase();
    return norm === "" || norm === "1" || norm === "true" || norm === "only";
  }
  const cli = searchParams.get("cli");
  if (cli !== null) {
    const norm = cli.toLowerCase();
    return norm === "" || norm === "1" || norm === "true" || norm === "only";
  }
  const mode = searchParams.get("mode")?.toLowerCase();
  return mode === "e2ee" || mode === "cli";
}

export function isLocalQuery(searchParams: URLSearchParams): { local: boolean; port?: number } {
  const raw = searchParams.get("local");
  if (raw !== null) {
    const norm = raw.trim().toLowerCase();
    if (norm === "0" || norm === "false") return { local: false };
    const asPort = /^\d+$/.test(norm) ? Number(norm) : null;
    if (asPort !== null && asPort >= 1024 && asPort <= 65535) {
      return { local: true, port: asPort };
    }
    return { local: true };
  }
  if (searchParams.get("mode")?.toLowerCase() === "local") {
    return { local: true };
  }
  return { local: false };
}

const cliSetup = [
  "Use the open-source `loopin` CLI. **Encrypted CLI only** is the default in Chrome and Loopin Browser. Local stdio MCP (`loopin mcp`) uses the same end-to-end encryption. Never switch to plaintext on failure.",
  "",
  "Sign in to the same account in the browser and CLI. Run `loopin login` if needed and confirm the code and device fingerprint on Bouncer. Run `loopin browser` to launch the standalone cross-platform Loopin browser.",
  "",
  "With Node 22+, you can use `npx -y @semistrict/loopin login`. To run from source with Node 22.12+ and pnpm, use this checkout instead.",
  "",
  "```sh",
  CLI_FROM_SOURCE,
  "```",
  "",
  "In these examples, replace `loopin` with `npx -y @semistrict/loopin` or `node apps/cli/dist/cli.js` from the checkout root.",
];

function localCliSetup(localOrigin: string): string[] {
  const isDefaultOrigin = localOrigin === `http://127.0.0.1:${DEFAULT_LOCAL_RELAY_PORT}`;
  const originFlag = isDefaultOrigin ? "--local" : `--origin ${localOrigin}`;
  return [
    "**Local mode (same machine only — no Cloudflare proxy, no account).** This browser is sharing directly over loopback (`" +
      localOrigin +
      "`) using post-quantum end-to-end encryption. Local mode only works for agents running on the **same computer** as the user's browser.",
    "",
    "**Running on a different computer (remote server, container, or cloud agent)?** Local mode cannot reach the user's browser over `127.0.0.1`. If you are not on the user's machine — or if `loopin` finds no connected local browser — tell the user to open the loopin popup in their browser and click **Another computer** (or **Another computer · Sign in** if they are not signed in yet; their already-shared tabs stay shared), approve sign-in on Bouncer, and paste the new link. On your machine, run `loopin login` (without `--local`) with the same account.",
    "",
    "If you **are** on the same computer, use the open-source `loopin` CLI (or `npx -y @semistrict/loopin` with Node 22+). All commands below run strictly locally and auto-start the background local relay if it is not already running:",
    "",
    `- **If the pasted link ends with \`#pair=lp2...\`** (first-time Chrome setup before pairing), pair once first: \`loopin pair "<lp2-token>" ${originFlag}\`. That automatically starts the local relay on \`${localOrigin}\`, waits for the browser to connect, and completes post-quantum pairing.`,
    "- **Optional (Chrome auto-start):** Run `loopin local install` once so Chrome auto-starts the local relay via native messaging on future restarts without needing `#pair=...` again.",
    `- **MCP:** For local stdio MCP, launch \`loopin mcp ${originFlag}\` (or run \`loopin local enable\` once so plain \`loopin\` / \`loopin mcp\` always targets local mode).`,
    "",
    "To run from source with Node 22.12+ and pnpm:",
    "",
    "```sh",
    CLI_FROM_SOURCE.replace("node apps/cli/dist/cli.js login", `node apps/cli/dist/cli.js local enable`),
    "```",
    "",
    "In these examples, replace `loopin` with `npx -y @semistrict/loopin` or `node apps/cli/dist/cli.js` from the checkout root.",
  ];
}

const accessLine =
  "The `Access` line of a snapshot, and each line of `loopin tabs`, says what access you hold. `saved for <site>`: the user allowed the site for good, so it works again when the tab comes back to it, and in new tabs, without another click. `this tab only, until it leaves the site`: temporary access, and the user has to click the loopin icon again after the tab has left the site. Older versions of loopin do not say.";

function hostedBackup(origin: string, options: TabInstructionsOptions): string[] {
  if (options.e2eeOnly || options.local) return [];
  return [
    "## Hosted MCP backup",
    "",
    "Only if the CLI cannot run and the user explicitly opts in, use hosted MCP. The service can read shared URLs, titles, commands and results. A configured server or a link alone is not consent.",
    "",
    `The user can turn off **Encrypted CLI only** under **End-to-end encryption** in the browser popup, then connect to \`${origin.replace(/\/+$/, "")}/mcp\` over Streamable HTTP and sign in. If you see \`E2EE_REQUIRED\`, use the CLI or local stdio. Never change this setting for the user.`,
    "",
  ];
}

function resolveLocalOrigin(origin: string, localPort?: number): string {
  const clean = origin.replace(/\/+$/, "");
  if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(clean)) {
    return clean;
  }
  const port = localPort ?? DEFAULT_LOCAL_RELAY_PORT;
  return `http://127.0.0.1:${port}`;
}

export function renderTabInstructionsMarkdown(
  origin: string,
  shareId: string,
  options: TabInstructionsOptions = {},
): string {
  if (options.local) {
    const localOrigin = resolveLocalOrigin(origin, options.localPort);
    const isDefaultOrigin = localOrigin === `http://127.0.0.1:${DEFAULT_LOCAL_RELAY_PORT}`;
    const localFlag = isDefaultOrigin ? "--local" : `--origin ${localOrigin}`;
    const isLocalDocOrigin = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin);
    const skillUrl = isLocalDocOrigin
      ? `${localOrigin}/skill.md`
      : `${origin.replace(/\/+$/, "")}/skill.md?local=${options.localPort ?? 1}`;

    return [
      "# loopin shared browser tab (local — same machine only)",
      "",
      `Inspect the shared tab with \`loopin snapshot --tab ${shareId} ${localFlag}\` (or call \`browser_snapshot\` with \`{"tab":"${shareId}"}\` over local stdio MCP).`,
      "",
      ...localCliSetup(localOrigin),
      "",
      `For this tab, run \`npx -y @semistrict/loopin snapshot --tab ${shareId} ${localFlag}\` or \`node apps/cli/dist/cli.js snapshot --tab ${shareId} ${localFlag}\`.`,
      "",
      `Read the [full guide](${skillUrl}) once per session. Use clear \`--element\` labels and respect Stop.`,
      "",
      accessLine,
      "",
    ].join("\n");
  }

  const skillUrl = `${origin.replace(/\/+$/, "")}/skill.md${options.e2eeOnly ? "?e2ee=1" : ""}`;
  return [
    "# loopin shared browser tab",
    "",
    `Inspect the shared tab with \`loopin snapshot --tab ${shareId}\` or call \`browser_snapshot\` with \`{"tab":"${shareId}"}\` over local stdio MCP.`,
    "",
    ...cliSetup,
    "",
    `For this tab, run \`npx -y @semistrict/loopin snapshot --tab ${shareId}\` or \`node apps/cli/dist/cli.js snapshot --tab ${shareId}\`.`,
    "",
    `Read the [full guide](${skillUrl}) once per session. Use clear \`--element\` labels and respect Stop.`,
    "",
    accessLine,
    "",
    ...hostedBackup(origin, options),
  ].join("\n");
}

export function renderLoopinSkillMarkdown(
  origin: string,
  options: TabInstructionsOptions = {},
): string {
  const localOrigin = options.local ? resolveLocalOrigin(origin, options.localPort) : null;
  const setupBlock = localOrigin ? localCliSetup(localOrigin) : cliSetup;
  const transportNote = localOrigin
    ? `Traffic stays on \`${localOrigin}\` between your local CLI and browser with post-quantum end-to-end encryption — nothing goes through Cloudflare. Local mode only works for agents running on the same machine as the browser.`
    : "The relay sees routing IDs, certificates, timing and message sizes. CLI commands and results, including URLs, titles, snapshots and screenshots, are encrypted between CLI and browser. Manual `loopin pair` is optional.";

  return [
    "---",
    "name: loopin",
    "description: Drive shared browser tabs with the end-to-end encrypted loopin CLI or its local stdio MCP server.",
    "---",
    "",
    localOrigin ? "# loopin browser guide (local — same machine only)" : "# loopin browser guide",
    "",
    ...setupBlock,
    "",
    transportNote,
    "",
    "- List shared tabs with `loopin tabs` or `browser_tabs`. In Chrome, ask the user to switch on **This tab** for an existing page. Loopin Browser shares every tab while active.",
    "- Select the requested tab with `loopin snapshot --tab <shareId>` or `browser_snapshot` with the `tab` argument. Use `loopin --help` for commands and `loopin skill` for the installed guide.",
    "- To use MCP locally, start `loopin mcp` as a stdio server. From source, configure Node with the absolute path to `apps/cli/dist/cli.js` followed by `mcp`.",
    "",
    ...hostedBackup(origin, options),
    "## Chrome permission model (`activeTab`, zero install-time host permissions)",
    "",
    "loopin uses Chrome's `activeTab` permission and optional per-site grants. No host access is required at install time.",
    "",
    `- **Which access you hold.** ${accessLine}`,
    "- Run `loopin inventory --json` or call `browser_inventory` to see saved site grants, live domains, open tabs and recently closed shares by browser. Use `--browser <id>` for one browser.",
    "- Say what a script does with `--description` on `loopin eval` and `loopin skills run` (`description` over MCP), e.g. `Reading page headings`. The user sees it while and after it runs. Keep it brief and omit sensitive data.",
    "- Read `loopin://evaluation/api` or run `loopin eval --help` for the connected browsers’ evaluation APIs and examples.",
    "- **New tabs.** List browsers with `loopin browsers` (`browser_list`), then run `loopin open <url> --browser <id>` (`browser_open_tab`). No existing share is needed. The tab opens in the background, so the user keeps their place. For a new site, ask the user to switch to the tab, then wait for them to choose **Allow this site** in the loopin popup and confirm in Chrome, or use **Extensions → loopin** for temporary access. If the user cancels, stop.",
    "- **Leave the user where they are.** The user keeps working in the browser while you do. Every command except screenshots works in a background tab. Pass `--foreground` (`foreground: true`) to `loopin open` only when the user asked to see the page, and to `loopin screenshot` only when a snapshot cannot answer the question: Chrome can capture only the visible tab, so that briefly switches the user's tab and back.",
    "- **Closing tabs.** Run `loopin close <shareId>` (`browser_close_tab`) on a tab you opened once neither you nor the user needs it. Tabs that the user or another agent opened stay open (`TAB_NOT_OWNED`).",
    "- **Giving up access.** Only when the user asks for it, never on your own initiative. `loopin revoke <site>` (`browser_revoke_site`) removes the site's saved grant and stops sharing every tab on it. `loopin unshare [<shareId>]` (`browser_unshare_tab`) stops sharing one tab and leaves a saved grant in place. Both take effect at once for every agent, and commands under way in those tabs fail. The answer lists what was removed and what is left, as read back from the browser: tell the user both. If the command fails, do not claim either way: say what the error says, since some tabs may be unshared already, and look at `loopin inventory` (`browser_inventory`) for what is left. You cannot restore access; only the user can, in the browser. Loopin for Mac and Loopin Browser share every tab, so both commands refuse there.",
    "- **Same-origin navigations keep access automatically.** Clicking links, submitting forms, or running `loopin navigate` / `loopin back` / `loopin forward` within the same origin (for example across pages under `https://github.com/settings/...`) preserves `activeTab`, and returns a fresh snapshot directly — do **not** ask the user to click the extension again.",
    "- **Waiting for pages.** After a navigation, including a click that navigates, loopin waits for the page to load and then until it has stopped changing for a moment, for up to 5 seconds. A note says if the page was still changing. loopin cannot see requests that are still running, so a page that is slow to fetch its data can come back unfinished without a note: if you see a loading screen, or something you expect is missing, run `loopin wait --text \"…\"` (`browser_wait_for`) before you conclude that it is not there. An action that stays on the page returns at once, without this wait.",
    "- **When you know what to expect**, add `--text \"…\"` (`text`) to `loopin navigate`, `loopin back`, `loopin forward` or `loopin click`: the command then answers as soon as the page shows that text, which saves a separate `loopin wait`. `--text-gone \"…\"` (`textGone`) waits for a text such as `Loading` to go away. Both give up after 8 seconds, or after `--time <sec>` (`time`, at most 15), and then return the page as it is with a note. A text that the page showed before a click matches at once, so name one that only the result has.",
    "- **Cross-origin navigations revoke `activeTab`.** Jumping to a different origin (including redirects through an external SSO/OAuth domain) revokes temporary access. Without a site grant the command returns a `navigated` note or `ACTIVE_TAB_REQUIRED`. Ask the user to click the loopin toolbar icon once on that tab to resume.",
    "- **Restricted pages** (`chrome://`, Chrome Web Store, etc.) cannot be scripted (`RESTRICTED_URL`).",
    "",
    "## What the user sees while you work",
    "",
    "In Chrome, the user can watch your actions and stop sharing. Loopin Browser shares all tabs while active and has no per-tab Stop button.",
    "",
    "- **On-page autonomous cursor & glow:** A colored cursor glides across the page to targeted elements, highlights the element, plays click ripples, and shows a subtle viewport edge glow while a command executes (blue for read-only commands, violet for commands that interact with the page).",
    "- **Clear `--element` labels matter:** The `--element` description you pass to `loopin click`, `loopin type`, `loopin hover`, `loopin select-option`, `loopin drag`, and `loopin eval` is displayed directly next to the cursor and in the floating top pill. Keep it short and human-readable (e.g. `Generate token`, `Expiration dropdown`).",
    "- **Chrome status bar & Stop button:** A compact pill at the top of the page shows your live or recent activity (for 3 minutes after a query or mutation) alongside a **Stop** button. If the user clicks **Stop**, the tab detaches immediately and subsequent commands fail with `TAB_NOT_FOUND` — respect that and do not ask to reconnect unless they want to continue.",
    "- **Chrome toolbar badge:** The loopin toolbar icon reflects live and recent activity (last 3 minutes): blue `QRY` for queries (`loopin snapshot`, `loopin screenshot`, `loopin wait`, `loopin hover`), violet `ACT` for actions that interact with the page (`loopin click`, `loopin type`, `loopin select-option`, `loopin drag`, `loopin press`, `loopin navigate`, `loopin eval`), green `DONE` after `loopin done`, green `ON` when idle, and amber `!` when paused after a cross-origin navigation.",
    "- **Done:** When you have finished what the user asked for in a tab, run `loopin done` once (optionally with a short summary such as `\"Token created\"`). The page shows a green ✓ with your summary so the user knows they can take over; your next command in that tab clears it.",
    "",
    "## Best practices",
    "",
    "- Prefer `loopin snapshot` (optionally with `--interactive` or `--include <pattern>`) over `loopin screenshot` for reading state and locating `ref`s.",
    "- `loopin screenshot` temporarily hides the loopin overlay during capture so screenshots stay clean. Pass `--ref <ref>` to capture just that element.",
    "- Avoid unnecessary mutations when a read-only command suffices — mutations flip both the on-page bar and toolbar badge to violet for 3 minutes.",
    "- Run `loopin done` when you are finished with a tab so the user is not left wondering whether you are still working.",
    "- Never ask the user to bypass passkeys, 2FA, or sudo prompts automatically; pause and let the user complete sensitive confirmations themselves.",
    "",
  ].join("\n");
}
