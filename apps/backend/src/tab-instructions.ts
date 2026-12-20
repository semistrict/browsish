import { CLI_FROM_SOURCE } from "@loopin/mcp-tools";

export interface TabInstructionsOptions {
  e2eeOnly?: boolean;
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

function hostedBackup(origin: string, options: TabInstructionsOptions): string[] {
  if (options.e2eeOnly) return [];
  return [
    "## Hosted MCP backup",
    "",
    "Only if the CLI cannot run and the user explicitly opts in, use hosted MCP. The service can read shared URLs, titles, commands and results. A configured server or a link alone is not consent.",
    "",
    `The user can turn off **Encrypted CLI only** under **End-to-end encryption** in the browser popup, then connect to \`${origin.replace(/\/+$/, "")}/mcp\` over Streamable HTTP and sign in. If you see \`E2EE_REQUIRED\`, use the CLI or local stdio. Never change this setting for the user.`,
    "",
  ];
}

export function renderTabInstructionsMarkdown(
  origin: string,
  shareId: string,
  options: TabInstructionsOptions = {},
): string {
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
    ...hostedBackup(origin, options),
  ].join("\n");
}

export function renderLoopinSkillMarkdown(
  origin: string,
  options: TabInstructionsOptions = {},
): string {
  return [
    "---",
    "name: loopin",
    "description: Drive shared browser tabs with the end-to-end encrypted loopin CLI or its local stdio MCP server.",
    "---",
    "",
    "# loopin browser guide",
    "",
    ...cliSetup,
    "",
    "The relay sees routing IDs, certificates, timing and message sizes. CLI commands and results, including URLs, titles, snapshots and screenshots, are encrypted between CLI and browser. Manual `loopin pair` is optional.",
    "",
    "- List shared tabs with `loopin tabs` or `browser_tabs`. In Chrome, ask the user to switch on **This tab** for an existing page. Loopin for Mac shares every tab while signed in.",
    "- Select the requested tab with `loopin snapshot --tab <shareId>` or `browser_snapshot` with the `tab` argument. Use `loopin --help` for commands and `loopin skill` for the installed guide.",
    "- To use MCP locally, start `loopin mcp` as a stdio server. From source, configure Node with the absolute path to `apps/cli/dist/cli.js` followed by `mcp`.",
    "",
    ...hostedBackup(origin, options),
    "## Chrome permission model (`activeTab`, zero install-time host permissions)",
    "",
    "loopin uses Chrome's `activeTab` permission and optional per-site grants. No host access is required at install time.",
    "",
    "- Run `loopin inventory --json` or call `browser_inventory` to see saved site grants, live domains, open tabs and recently closed shares by browser. Use `--browser <id>` for one browser.",
    "- Read `loopin://evaluation/api` or run `loopin eval --help` for the connected browsers’ evaluation APIs and examples.",
    "- **New tabs.** List browsers with `loopin browsers` (`browser_list`), then run `loopin open <url> --browser <id>` (`browser_open_tab`). No existing share is needed. For a new site, wait for the user to choose **Allow this site** in the loopin popup and confirm in Chrome, or use **Extensions → loopin** for temporary access. If the user cancels, stop.",
    "- **Same-origin navigations keep access automatically.** Clicking links, submitting forms, or running `loopin navigate` / `loopin back` / `loopin forward` within the same origin (for example across pages under `https://github.com/settings/...`) preserves `activeTab`. loopin waits for the page load to settle and returns a fresh snapshot directly — do **not** ask the user to click the extension again.",
    "- **Cross-origin navigations revoke `activeTab`.** Jumping to a different origin (including redirects through an external SSO/OAuth domain) revokes temporary access. Without a site grant the command returns a `navigated` note or `ACTIVE_TAB_REQUIRED`. Ask the user to click the loopin toolbar icon once on that tab to resume.",
    "- **Restricted pages** (`chrome://`, Chrome Web Store, etc.) cannot be scripted (`RESTRICTED_URL`).",
    "",
    "## What the user sees while you work",
    "",
    "In Chrome, the user can watch your actions and stop sharing. Loopin for Mac shares all tabs while signed in and has no per-tab Stop button.",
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
