import {
  DEFAULT_LOCAL_RELAY_PORT,
  DEFAULT_LOOPIN_ORIGIN,
  formatTabShareId,
  parseTabShareId,
} from "@loopin/protocol";
import { CLI_FROM_SOURCE } from "./cli-setup";
import { loopinSkill } from "./skills";

export interface TabInstructionsOptions {
  e2eeOnly?: boolean;
  /** Render local-only (same-machine) instructions instead of cloud/Bouncer instructions. */
  local?: boolean;
  /** Optional custom loopback port when rendering local instructions from a remote doc URL. */
  localPort?: number;
  /** For a tab in Browsish, whose built-in Loopin has no encryption: its ID in the CLI's own Browsish access. */
  browsishShareId?: string;
}

/** The CLI's ID for the tab in a link copied in Browsish (`?browsish=b19`). */
export function browsishShareIdQuery(searchParams: URLSearchParams): string | undefined {
  const ref = parseTabShareId(searchParams.get("browsish") ?? "");
  return ref ? formatTabShareId(ref.browserPrefix, ref.tabId) : undefined;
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
  "Sign in to the same account in the browser and CLI. Run `loopin login` if needed and confirm the code and device fingerprint on Bouncer. Use the browser the user already has loopin in. If there is none, suggest the Chrome extension and offer the standalone Loopin Browser (`loopin browser`) as the other choice.",
  "",
  "With Node 22+, you can use `npx -y @semistrict/loopin login`. To run from source with Node 22.12+ and pnpm, use this checkout instead.",
  "",
  "```sh",
  CLI_FROM_SOURCE,
  "```",
  "",
  "In these examples, replace `loopin` with `npx -y @semistrict/loopin` or `node apps/cli/dist/cli.js` from the checkout root.",
];

/** The option that points a command at the local relay on `localOrigin`. */
function localOriginFlag(localOrigin: string): string {
  return localOrigin === `http://127.0.0.1:${DEFAULT_LOCAL_RELAY_PORT}` ? "--local" : `--origin ${localOrigin}`;
}

function localCliSetup(localOrigin: string): string[] {
  const originFlag = localOriginFlag(localOrigin);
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

function browsishTabInstructions(origin: string, shareId: string, cliShareId: string): string {
  const base = origin.replace(/\/+$/, "");
  return [
    "# loopin shared browser tab (Browsish)",
    "",
    "This tab is in Browsish, the user's cloud browser. The user turned loopin on there, so agents on their account may use every tab in it. This connection is not end-to-end encrypted.",
    "",
    "Use whichever you have. The two give the tab different IDs:",
    "",
    `- **loopin's hosted MCP server** (\`${base}/mcp\`, Streamable HTTP, sign in with the user's account): call \`browser_snapshot\` with \`{"tab":"${shareId}"}\`.`,
    `- **The \`loopin\` CLI or its local stdio MCP (\`loopin mcp\`)**, which reach Browsish directly: \`loopin snapshot --tab ${cliShareId}\`. With Node 22+, \`npx -y @semistrict/loopin\` runs it. Sign in once with \`loopin login\`. If that ID is not found, \`loopin tabs\` lists the current ones.`,
    "",
    `Read the [full guide](${base}/skill.md) once per session. Use clear \`--element\` labels.`,
    "",
  ].join("\n");
}

export function renderTabInstructionsMarkdown(
  origin: string,
  shareId: string,
  options: TabInstructionsOptions = {},
): string {
  if (options.local) {
    const localOrigin = resolveLocalOrigin(origin, options.localPort);
    const localFlag = localOriginFlag(localOrigin);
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

  if (options.browsishShareId) return browsishTabInstructions(origin, shareId, options.browsishShareId);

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

const SKILL_TITLE = "# loopin guide\n";
const HOSTED_BACKUP_SECTION = /\n## Hosted MCP backup\n[\s\S]*?(?=\n## |$)/;

/**
 * The loopin skill for a reader who came from a link of `origin`: the installed SKILL.md,
 * without hosted access where the link rules it out, and saying so when the link is a local one.
 */
export function renderLoopinSkillMarkdown(
  origin: string,
  options: TabInstructionsOptions = {},
): string {
  const skill = loopinSkill().replaceAll(DEFAULT_LOOPIN_ORIGIN, origin.replace(/\/+$/, ""));
  if (!options.local) return options.e2eeOnly ? skill.replace(HOSTED_BACKUP_SECTION, "") : skill;

  const localOrigin = resolveLocalOrigin(origin, options.localPort);
  const note = [
    `**This link is for local mode (same machine only).** The browser shares at \`${localOrigin}\`, and nothing goes through Cloudflare.`,
    `Skip signing in, and add \`${localOriginFlag(localOrigin)}\` to every command.`,
    "See [Local mode](#local-mode), also if you run on a different computer.",
  ].join("\n");
  return skill
    .replace(HOSTED_BACKUP_SECTION, "")
    .replace(SKILL_TITLE, () => `${SKILL_TITLE}\n${note}\n`);
}
