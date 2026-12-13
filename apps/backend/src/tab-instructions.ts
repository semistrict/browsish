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

export function renderTabInstructionsMarkdown(
  origin: string,
  shareId: string,
  options: TabInstructionsOptions = {},
): string {
  const base = origin.replace(/\/+$/, "");

  if (options.e2eeOnly) {
    const skillUrl = `${base}/skill.md?e2ee=1`;
    return [
      "# loopin shared browser tab",
      "",
      `The user shared an end-to-end encrypted browser tab with you via loopin (tab ID: \`${shareId}\`).`,
      "",
      "## Quick start",
      "",
      "Use the open-source post-quantum end-to-end encrypted `@semistrict/loopin` (Cloudflare acts strictly as a blind ciphertext relay; use `loopin` instead of `npx -y @semistrict/loopin` if installed globally or via Loopin.app):",
      "",
      `- **Inspect & select this tab:** \`npx -y @semistrict/loopin snapshot --tab ${shareId}\``,
      `- **Not signed in yet?** Run \`npx -y @semistrict/loopin login\` (confirm the displayed code and device fingerprint on Bouncer), then run \`npx -y @semistrict/loopin snapshot --tab ${shareId}\`.`,
      "",
      "## Extension behavior & full guide",
      "",
      `- **Read once per session**: [${skillUrl}](${skillUrl}) — covers \`@semistrict/loopin\` commands, post-quantum end-to-end encryption, same-origin permission persistence, on-page visual cursor & top bar (with user Stop button), and toolbar activity badges.`,
      "- Quick reminders: same-origin navigations keep access automatically (only switching origins returns `ACTIVE_TAB_REQUIRED`); pass clear `--element` descriptions because they appear live on the user's screen.",
      "",
    ].join("\n");
  }

  const mcpUrl = `${base}/mcp`;
  const skillUrl = `${base}/skill.md`;

  return [
    "# loopin shared browser tab",
    "",
    `The user shared a browser tab with you via loopin (tab ID: \`${shareId}\`).`,
    "",
    "## Quick start",
    "",
    "Use whichever connection is already set up — otherwise ask the user whether they prefer the open-source end-to-end encrypted `@semistrict/loopin` or hosted MCP:",
    "",
    "- **Already have `loopin` MCP connected?** Call `browser_snapshot` with `{ \"tab\": \"" +
      shareId +
      "\" }`.",
    `- **Already authenticated with \`mcporter\`?** \`npx -y mcporter call '${mcpUrl}.browser_snapshot' tab=${shareId}\``,
    `- **Using the open-source E2EE CLI?** \`npx -y @semistrict/loopin snapshot --tab ${shareId}\` (or \`loopin snapshot --tab ${shareId}\` if installed)`,
    `- **Not set up yet?** Offer the user the choice between the open-source **\`npx -y @semistrict/loopin\`** (sign in with \`npx -y @semistrict/loopin login\`, or run local \`npx -y @semistrict/loopin mcp\` stdio server) for post-quantum end-to-end encryption where Cloudflare is a blind relay, or hosted MCP (\`${mcpUrl}\` / \`npx -y mcporter auth ${mcpUrl}\`).`,
    "",
    "## Extension behavior & full guide",
    "",
    `- **Read once per session**: [${skillUrl}](${skillUrl}) — covers choosing CLI vs. MCP, post-quantum E2EE pairing, same-origin permission persistence, on-page visual cursor & top bar (with user Stop button), toolbar activity badges, and tool usage.`,
    "- Quick reminders: same-origin navigations keep access automatically (only switching origins returns `ACTIVE_TAB_REQUIRED`); pass clear `element` descriptions because they appear live on the user's screen.",
    "",
  ].join("\n");
}

export function renderLoopinSkillMarkdown(
  origin: string,
  options: TabInstructionsOptions = {},
): string {
  const base = origin.replace(/\/+$/, "");

  if (options.e2eeOnly) {
    return [
      "---",
      "name: loopin",
      "description: Control a user-shared browser tab via the post-quantum end-to-end encrypted loopin CLI with activeTab permissions and live visual feedback.",
      "---",
      "",
      "# loopin Agent Guide",
      "",
      "loopin lets an AI agent inspect and drive browser tabs the user explicitly shares via the loopin Chrome extension using the open-source post-quantum end-to-end encrypted `loopin` CLI. All commands, URLs, titles, snapshots, and screenshots are encrypted end-to-end (`ML-KEM-1024 + P-384`, `ML-DSA-87`, `HKDF-SHA-384`, `AES-256-GCM`) so Cloudflare acts strictly as a blind ciphertext relay.",
      "",
      "## Setup & CLI commands",
      "",
      "Run via `npx -y @semistrict/loopin` (no install needed, Node 22+), or `loopin` if installed globally (`npm i -g @semistrict/loopin`) or via Loopin.app:",
      "",
      "- **One-time setup (zero manual pairing via Bouncer Device Certificates):**",
      "  - Sign in: `npx -y @semistrict/loopin login` (opens your browser to confirm the displayed code and device fingerprint on Bouncer). Bouncer certifies your CLI's post-quantum keys automatically; no `pair` step is needed once both your browser and CLI are signed in.",
      "  - Optional offline fallback: run `npx -y @semistrict/loopin pair lp2....` using a pairing token from the extension popup. Manage or revoke devices anytime under **Your devices** on Bouncer.",
      "- **Commands:**",
      "  - List shared tabs: `npx -y @semistrict/loopin tabs`",
      "  - Snapshot & select a tab: `npx -y @semistrict/loopin snapshot --tab <shareId>` (supports `--interactive` and `--include <pattern>`)",
      "  - Interact: `npx -y @semistrict/loopin click <ref> --element \"<label>\"`, `npx -y @semistrict/loopin type <ref> \"<text>\" --element \"<label>\"`, `npx -y @semistrict/loopin hover <ref> --element \"<label>\"`, `npx -y @semistrict/loopin select-option <ref> <values...> --element \"<label>\"`, `npx -y @semistrict/loopin drag <startRef> <endRef>`, `npx -y @semistrict/loopin press <key>`, `npx -y @semistrict/loopin navigate <url>`, `npx -y @semistrict/loopin back`, `npx -y @semistrict/loopin forward`, `npx -y @semistrict/loopin screenshot [--ref <ref>] --out <file>`, `npx -y @semistrict/loopin wait`, `npx -y @semistrict/loopin eval \"<fn>\"`",
      "  - Finish: `npx -y @semistrict/loopin done \"<short summary>\"` when you have completed the user's request in the tab",
      "",
      "## Permission model (`activeTab`, zero install-time host permissions)",
      "",
      "loopin uses Chrome's `activeTab` permission and optional per-site grants. No host access is required at install time.",
      "",
      "- Run `loopin inventory --json` to see saved site grants, live domains, open tabs and recently closed shares by browser. Use `--browser <id>` for one browser.",
      "- Run `loopin eval --help` for the connected browsers’ evaluation APIs and examples.",
      "- **New tabs.** List browsers with `loopin browsers`, then run `loopin open <url> --browser <id>`. No existing share is needed. For a new site, wait for the user to choose **Allow this site** in the loopin popup and confirm in Chrome, or use **Extensions → loopin** for temporary access. If the user cancels, stop.",
      "- **Same-origin navigations keep access automatically.** Clicking links, submitting forms, or running `loopin navigate` / `loopin back` / `loopin forward` within the same origin (for example across pages under `https://github.com/settings/...`) preserves `activeTab`. loopin waits for the page load to settle and returns a fresh snapshot directly — do **not** ask the user to click the extension again.",
      "- **Cross-origin navigations revoke `activeTab`.** Jumping to a different origin (including redirects through an external SSO/OAuth domain) revokes temporary access. Without a site grant the command returns a `navigated` note or `ACTIVE_TAB_REQUIRED`. Ask the user to click the loopin toolbar icon once on that tab to resume.",
      "- **Restricted pages** (`chrome://`, Chrome Web Store, etc.) cannot be scripted (`RESTRICTED_URL`).",
      "",
      "## What the user sees while you work",
      "",
      "Every command you run produces visible feedback on the user's browser so they stay in the loop:",
      "",
      "- **On-page autonomous cursor & glow:** A colored cursor glides across the page to targeted elements, highlights the element, plays click ripples, and shows a subtle viewport edge glow while a command executes (blue for read-only commands, violet for commands that interact with the page).",
      "- **Clear `--element` labels matter:** The `--element` description you pass to `loopin click`, `loopin type`, `loopin hover`, `loopin select-option`, `loopin drag`, and `loopin eval` is displayed directly next to the cursor and in the floating top pill. Keep it short and human-readable (e.g. `Generate token`, `Expiration dropdown`).",
      "- **Floating top status bar & Stop button:** A compact pill at the top of the page shows your live or recent activity (for 3 minutes after a query or mutation) alongside a **Stop** button. If the user clicks **Stop**, the tab detaches immediately and subsequent commands fail with `TAB_NOT_FOUND` — respect that and do not ask to reconnect unless they want to continue.",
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

  const mcpUrl = `${base}/mcp`;

  return [
    "---",
    "name: loopin",
    "description: Control a user-shared browser tab via loopin (hosted MCP or post-quantum end-to-end encrypted CLI) with activeTab permissions and live visual feedback.",
    "---",
    "",
    "# loopin Agent Guide",
    "",
    `loopin lets an AI agent inspect and drive browser tabs the user explicitly shares via the loopin Chrome extension — either through hosted MCP (\`${mcpUrl}\`) or through the open-source post-quantum end-to-end encrypted \`loopin\` CLI.`,
    "",
    "## Choosing how to connect (CLI vs. MCP)",
    "",
    "- **Stick with what is already set up:** If a `loopin` MCP server is already configured in your client, `mcporter` is already authenticated for `" +
      mcpUrl +
      "`, or the `loopin` CLI is already paired, keep using it.",
    "- **If nothing is set up yet, give the user the choice:**",
    "  - **Open-source `loopin` CLI (for end-to-end encryption):** Uses post-quantum `ML-KEM-1024 + P-384`, `ML-DSA-87`, `HKDF-SHA-384`, and `AES-256-GCM` with out-of-band pairing so Cloudflare acts strictly as a blind ciphertext relay and cannot see URLs, titles, snapshots, screenshots, or commands. Supports direct CLI commands as well as a local stdio MCP server (`loopin mcp`).",
    `  - **Hosted MCP (\`${mcpUrl}\`):** Zero-install Streamable HTTP MCP with OAuth 2.1 auto-discovery (RFC 9728), usable in native MCP clients or via \`mcporter\`.`,
    "- **If hosted MCP returns `E2EE_REQUIRED`:** The user enabled **Encrypted CLI only** in the extension popup; use the paired `loopin` CLI (or local `loopin mcp`) instead of hosted `/mcp`.",
    "",
    "### Option A: Open-source `@semistrict/loopin` (post-quantum E2EE)",
    "",
    "Run via `npx -y @semistrict/loopin` (no install needed, Node 22+), or `loopin` if installed globally (`npm i -g @semistrict/loopin`) or via Loopin.app:",
    "",
    "- One-time setup (zero manual pairing via Bouncer Device Certificates):",
    "  - Sign in: `npx -y @semistrict/loopin login` (opens your browser to confirm the displayed code and device fingerprint on Bouncer). Bouncer certifies your CLI's post-quantum keys automatically; no `pair` step is needed once both your browser and CLI are signed in.",
    "  - Optional: toggle **Encrypted CLI only** in the extension popup to block hosted `/mcp` and keep all tab metadata off Cloudflare, or use `npx -y @semistrict/loopin pair lp2....` for manual offline pairing. Manage or revoke devices anytime under **Your devices** on Bouncer.",
    "- Direct commands:",
    "  - List shared tabs: `npx -y @semistrict/loopin tabs`",
    "  - Snapshot & select a tab: `npx -y @semistrict/loopin snapshot --tab <shareId>` (supports `--interactive` and `--include <pattern>`)",
    "  - Interact: `npx -y @semistrict/loopin click <ref> --element \"<label>\"`, `npx -y @semistrict/loopin type <ref> \"<text>\" --element \"<label>\"`, `hover`, `select-option`, `drag`, `press`, `navigate`, `back`, `forward`, `screenshot [--ref <ref>] --out <file>`, `wait`, `eval \"<fn>\"`",
    "  - Finish: `npx -y @semistrict/loopin done \"<short summary>\"` when you have completed the user's request in the tab",
    "- Local stdio MCP bridge (full PQ E2EE for Claude Code, Codex, Cursor, etc.):",
    "  - Run `npx -y @semistrict/loopin mcp` (e.g. `claude mcp add loopin -- npx -y @semistrict/loopin mcp`).",
    "",
    "### Option B: Hosted MCP",
    "",
    "- Native MCP clients (Claude Code, Codex, Cursor, etc.):",
    `  - Streamable HTTP URL: \`${mcpUrl}\` (OAuth 2.1 auto-discovered via RFC 9728).`,
    "  - Call `browser_snapshot` with `{ \"tab\": \"<shareId>\" }` to select and inspect the tab.",
    "- `mcporter`:",
    `  - Authenticate once: \`npx -y mcporter auth ${mcpUrl}\``,
    `  - Snapshot & select a shared tab: \`npx -y mcporter call '${mcpUrl}.browser_snapshot' tab=<shareId>\``,
    `  - List tools & schemas: \`npx -y mcporter list ${mcpUrl} --schema\``,
    `  - List shared tabs: \`npx -y mcporter call '${mcpUrl}.browser_tabs' action=list\``,
    "",
    "## Permission model (`activeTab`, zero install-time host permissions)",
    "",
    "loopin uses Chrome's `activeTab` permission and optional per-site grants. No host access is required at install time.",
    "",
    "- Call `browser_inventory` or run `loopin inventory --json` to see saved site grants, live domains, open tabs and recently closed shares. Omit the browser ID for all connected browsers.",
    "- Read the MCP resource `loopin://evaluation/api` or run `loopin eval --help` for the connected browsers’ evaluation APIs and examples.",
    "- **New tabs.** Call `browser_list`, then `browser_open_tab` with `url` and the chosen `browser` ID. No existing share is needed. For a new site, wait for the user to choose **Allow this site** in the loopin popup and confirm in Chrome, or use **Extensions → loopin** for temporary access. If the user cancels, stop.",
    "- **Same-origin navigations keep access automatically.** Clicking links, submitting forms, or calling `browser_navigate` / `browser_navigate_back` / `browser_navigate_forward` within the same origin (for example across pages under `https://github.com/settings/...`) preserves `activeTab`. loopin waits for the page load to settle and returns a fresh snapshot directly — do **not** ask the user to click the extension again.",
    "- **Cross-origin navigations revoke `activeTab`.** Jumping to a different origin (including redirects through an external SSO/OAuth domain) revokes temporary access. Without a site grant the tool returns a `navigated` note or `ACTIVE_TAB_REQUIRED`. Ask the user to click the loopin toolbar icon once on that tab to resume.",
    "- **Restricted pages** (`chrome://`, Chrome Web Store, etc.) cannot be scripted (`RESTRICTED_URL`).",
    "",
    "## What the user sees while you work",
    "",
    "Every command you run produces visible feedback on the user's browser so they stay in the loop:",
    "",
    "- **On-page autonomous cursor & glow:** A colored cursor glides across the page to targeted elements, highlights the element, plays click ripples, and shows a subtle viewport edge glow while a command executes (blue for read-only commands, violet for commands that interact with the page).",
    "- **Clear `element` labels matter:** The `element` description you pass to `browser_click`, `browser_type`, `browser_hover`, `browser_select_option`, `browser_drag`, and `browser_evaluate` is displayed directly next to the cursor and in the floating top pill. Keep it short and human-readable (e.g. `Generate token`, `Expiration dropdown`).",
    "- **Floating top status bar & Stop button:** A compact pill at the top of the page shows your live or recent activity (for 3 minutes after a query or mutation) alongside a **Stop** button. If the user clicks **Stop**, the tab detaches immediately and subsequent commands fail with `TAB_NOT_FOUND` — respect that and do not ask to reconnect unless they want to continue.",
    "- **Chrome toolbar badge:** The loopin toolbar icon reflects live and recent activity (last 3 minutes): blue `QRY` for queries (`browser_snapshot`, `browser_take_screenshot`, `browser_wait_for`, `browser_hover`), violet `ACT` for actions that interact with the page (`browser_click`, `browser_type`, `browser_select_option`, `browser_drag`, `browser_press_key`, `browser_navigate`, `browser_evaluate`), green `DONE` after you call `browser_done`, green `ON` when idle, and amber `!` when paused after a cross-origin navigation.",
    "- **Done:** When you have finished what the user asked for in a tab, call `browser_done` once (optionally with a short `message` such as `Token created`). The page shows a green ✓ with your summary so the user knows they can take over; your next command in that tab clears it.",
    "",
    "## Best practices",
    "",
    "- Prefer `browser_snapshot` (optionally with `onlyInteractive: true` or `includePatterns`) over `browser_take_screenshot` for reading state and locating `ref`s.",
    "- `browser_take_screenshot` temporarily hides the loopin overlay during capture so screenshots stay clean. Pass `ref` (and `element`) to capture just that element.",
    "- Avoid unnecessary mutations when a read-only command suffices — mutations flip both the on-page bar and toolbar badge to violet for 3 minutes.",
    "- Call `browser_done` when you are finished with a tab so the user is not left wondering whether you are still working.",
    "- Never ask the user to bypass passkeys, 2FA, or sudo prompts automatically; pause and let the user complete sensitive confirmations themselves.",
    "",
  ].join("\n");
}
