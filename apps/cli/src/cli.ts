import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  CLI_FROM_SOURCE,
  evaluationReference,
  formatBrowserInventory,
  formatBrowsers,
  formatReportCreated,
  formatReportDetail,
  formatReportsList,
  skillGuide,
} from "@loopin/mcp-tools";
import {
  agentColor,
  BrowserOpenTabCommandSchema,
  BrowserPrefixSchema,
  formatKeyFingerprint,
  PQ_RPC_SUITE,
  ProblemReportStatusFilterSchema,
  type TabCommand,
} from "@loopin/protocol";
import pkg from "../package.json";
import { LoopinRelayClient, type ExecuteCommandOutcome } from "./client";
import { createFileConfigStore, isCliDeviceSession, type ConfigStore } from "./config";
import { formatTabsListMarkdown, runStdioMcpServer } from "./mcp-stdio";
import {
  getProblemReport,
  listProblemReports,
  submitProblemReport,
  updateProblemReport,
} from "./reports";
import { siteSkillCommand } from "./site-skill-commands";
import { agentName } from "./sessions";

const VERSION = pkg.version;

/**
 * The last line of `loopin skill`. The installed loopin-browser skill tells agents to look for it:
 * without it, the guide they read was cut short.
 */
export const SKILL_GUIDE_END = `[loopin:skill] end of guide (loopin ${VERSION})`;

export function detectProgramName(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): string {
  const scriptPath = argv[1] || "";
  if (env.npm_command === "exec" || /[/\\]_npx[/\\]/.test(scriptPath)) {
    return "npx @semistrict/loopin";
  }
  return "loopin";
}

function defaultOpenBrowser(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

const sourceHelp = `Run from source (Node 22.12+ and pnpm):
  ${CLI_FROM_SOURCE.split("\n").join("\n  ")}
  node apps/cli/dist/cli.js tabs`;

function formatHelpText(cmd: string): string {
  return `${cmd} ${VERSION} — Post-quantum end-to-end encrypted CLI & local MCP bridge
Suite: ${PQ_RPC_SUITE} (ML-KEM-1024 + P-384 + ML-DSA-87 + HKDF-SHA-384 + AES-256-GCM)

Usage:
  ${cmd} [--session <name>] <command> [options]

Chrome and Loopin for Mac default to Encrypted CLI only. Sign in with the same
account in the browser and CLI. The relay sees routing IDs, sizes and timing.
Local stdio uses the encrypted CLI. There is no automatic hosted fallback.
Only if the CLI cannot run, turn off Encrypted CLI only under End-to-end encryption
in the popup to allow hosted MCP. The service can read shared URLs, titles,
commands and results.

${sourceHelp}

Parallel agents:
  ${cmd} session create <name>          Create a session (optional before selecting a tab)
  ${cmd} sessions                       List local sessions and selected tabs
  ${cmd} session remove <name>          Forget a selection without closing its tabs

Setup & Auth:
  ${cmd} login [--origin <url>] [--name <label>] [--no-open] Sign in & certify keys via Bouncer
  ${cmd} logout                                  Revoke device session and sign out
  ${cmd} status                                  Show login, fingerprint, and connected browsers
  ${cmd} pair <lp2...> [--name <label>]          Optional manual encrypted pairing
  ${cmd} unpair <prefix | --all>                 Remove a manually paired browser locally

Agents:
  ${cmd} skill                          Print the agent guide for this version (the loopin-browser skill)

Problem reporting:
  ${cmd} report "<summary>" [-m <details>] [--command <name>] [--error-code <code>] [--error-message <msg>]
                                        Report a loopin problem (diagnostics only by default; opt-in:
                                        --include-url, --include-snapshot, --include-screenshot, --tab <id>)
  ${cmd} reports [list] [--status open|resolved|all] [--limit <n>] [--cursor <c>]
                                        List submitted problem reports (admins only)
  ${cmd} reports get <ref|id> [--screenshot-out <file>]
                                        Read one problem report (admins only)
  ${cmd} reports resolve|reopen <ref|id> [<note>]
                                        Update problem report status (admins only)

Local website skills:
  ${cmd} skills init <name> <origin>     Create an editable guide and example page actions
  ${cmd} skills list                     List local skills and actions
  ${cmd} skills inspect <name>           Show guide and scripts
  ${cmd} skills enable|disable <name>    Allow or block runs
  ${cmd} skills run <name> [action] [--tab <shareId>] [--args '<JSON object>']
  ${cmd} skills watch <name> [action]    Approve repeat runs on reload (same options as run)

Local E2EE MCP Bridge:
  ${cmd} mcp                            Run a local stdio MCP server (Playwright-MCP tools over PQ E2EE)

Browser Commands (end-to-end encrypted):
  ${cmd} inventory [--browser <id>]     List site grants, open tabs and recently closed shares
  ${cmd} browsers                       List available browsers and their IDs
  ${cmd} open <url> [--browser <id>]      Open and select a new tab, even with no shared tabs
  ${cmd} tabs                           List shared tabs across connected browsers
  ${cmd} select <index | shareId>       Select a tab and print its snapshot
  ${cmd} snapshot [--tab <id>] [--interactive] [--include <pat>...]
  ${cmd} click <ref> [--element <desc>] [--double] [--tab <id>]
  ${cmd} hover <ref> [--element <desc>] [--tab <id>]
  ${cmd} drag <startRef> <endRef> [--start-element <d>] [--end-element <d>] [--tab <id>]
  ${cmd} select-option <ref> <val...> [--element <desc>] [--tab <id>]
  ${cmd} type <ref> <text> [--element <desc>] [--submit] [--slowly] [--tab <id>]
  ${cmd} press <key> [--tab <id>]
  ${cmd} navigate <url> [--tab <id>]
  ${cmd} back [--tab <id>]
  ${cmd} forward [--tab <id>]
  ${cmd} screenshot [--ref <ref>] [--element <desc>] [--raw] [--out <file>] [--tab <id>]
  ${cmd} wait [--time <sec>] [--text <str>] [--text-gone <str>] [--tab <id>]
  ${cmd} eval <js-fn> [--ref <ref>] [--element <desc>] [--tab <id>]
  ${cmd} eval --help                     Show connected browser APIs, TypeScript signatures and examples
  ${cmd} done [<summary>] [--tab <id>]  Tell the user you have finished in this tab

Global Options:
  --session <name>                      Separate tab selection for CLI or mcp (env: LOOPIN_SESSION)
  --origin <url>                        Override relay origin (default: https://loopin.semistrict.com)
  --json                                Print raw JSON output
  -h, --help                            Show this help message
  -v, --version                         Show version`;
}

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const defaultIo: CliIo = {
  stdout: (text) => process.stdout.write(`${text}\n`),
  stderr: (text) => process.stderr.write(`${text}\n`),
};

function printCommandOutcome(
  outcome: ExecuteCommandOutcome,
  options: { json?: boolean; outFile?: string },
  io: CliIo,
): number {
  if (options.json) {
    io.stdout(JSON.stringify(outcome, null, 2));
    return outcome.ok ? 0 : 1;
  }

  if (!outcome.ok) {
    io.stderr(`Error [${outcome.error.code}]: ${outcome.error.message}`);
    return 1;
  }

  const res = outcome.result;
  switch (res.type) {
    case "snapshot":
      io.stdout(`- Tab: ${outcome.shareId}`);
      io.stdout(`- Page URL: ${res.url}`);
      io.stdout(`- Page Title: ${res.title}`);
      io.stdout("```yaml");
      io.stdout(res.yaml);
      io.stdout("```");
      if (res.note) io.stdout(`\n${res.note}`);
      return 0;

    case "screenshot":
      if (options.outFile) {
        writeFileSync(options.outFile, Buffer.from(res.base64, "base64"));
        io.stdout(`Saved ${res.mimeType} screenshot to ${options.outFile}`);
      } else {
        io.stdout(`data:${res.mimeType};base64,${res.base64}`);
      }
      if (res.note) io.stdout(`\n${res.note}`);
      return 0;

    case "evaluate":
      io.stdout(res.valueJson);
      return 0;

    case "tab_opened":
      io.stdout(`Opened tab=${res.shareId}. ${res.note}`);
      return 0;

    case "navigated":
      if (res.url) io.stdout(`Navigated to: ${res.url}`);
      io.stdout(res.note);
      return 0;

    case "done":
      io.stdout(`Marked done on tab ${outcome.shareId}`);
      return 0;
  }
}

export async function runCli(
  argv: string[],
  deps: {
    store?: ConfigStore;
    fetchImpl?: typeof fetch;
    io?: CliIo;
    programName?: string;
    openBrowser?: (url: string) => boolean | void;
  } = {},
): Promise<number> {
  const io = deps.io ?? defaultIo;
  const store = deps.store ?? createFileConfigStore();
  const cmd = deps.programName ?? "loopin";
  const openBrowser = deps.openBrowser ?? defaultOpenBrowser;

  const parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      session: { type: "string" },
      version: { type: "boolean", short: "v" },
      origin: { type: "string" },
      issuer: { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      name: { type: "string" },
      "no-open": { type: "boolean", default: false },
      all: { type: "boolean", default: false },
      tab: { type: "string" },
      args: { type: "string" },
      browser: { type: "string" },
      interactive: { type: "boolean", default: false },
      include: { type: "string", multiple: true },
      element: { type: "string" },
      double: { type: "boolean", default: false },
      "start-element": { type: "string" },
      "end-element": { type: "string" },
      submit: { type: "boolean", default: false },
      slowly: { type: "boolean", default: false },
      raw: { type: "boolean", default: false },
      out: { type: "string" },
      time: { type: "string" },
      text: { type: "string" },
      "text-gone": { type: "string" },
      ref: { type: "string" },
      details: { type: "string", short: "m" },
      message: { type: "string" },
      command: { type: "string" },
      "error-code": { type: "string" },
      "error-message": { type: "string" },
      "include-url": { type: "boolean", default: false },
      "include-snapshot": { type: "boolean", default: false },
      "include-screenshot": { type: "boolean", default: false },
      status: { type: "string" },
      limit: { type: "string" },
      cursor: { type: "string" },
      note: { type: "string" },
      "screenshot-out": { type: "string" },
    },
  });

  const originOpt = typeof parsed.values.origin === "string" ? parsed.values.origin : undefined;
  const issuerOpt = typeof parsed.values.issuer === "string" ? parsed.values.issuer : undefined;
  if (parsed.positionals[0] === "eval" && parsed.values.help) {
    // A slow relay must not prevent agents from reading the bundled reference.
    const deadline = AbortSignal.timeout(3000);
    const client = new LoopinRelayClient({
      store, origin: originOpt, issuer: issuerOpt,
      fetchImpl: (input, init) => (deps.fetchImpl ?? fetch)(input, {
        ...init, signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
      }),
    });
    io.stdout(`Usage: ${cmd} eval <js-fn> [--ref <ref>] [--element <desc>] [--tab <id>] [--json]\n\n` +
      (cmd.startsWith("npx ") ? `${sourceHelp}\n\n` : "") +
      await evaluationReference(() => client.listBrowsers()));
    return 0;
  }
  if (argv.length === 0 || parsed.values.help) {
    io.stdout(formatHelpText(cmd));
    return 0;
  }
  if (parsed.values.version) {
    io.stdout(VERSION);
    return 0;
  }

  const [command, ...pos] = parsed.positionals;

  // Needs no session, config or network: agents run it first, before anything is set up.
  if (command === "skill") {
    io.stdout(`${skillGuide("loopin-browser").trimEnd()}\n\n${SKILL_GUIDE_END}`);
    return 0;
  }

  if (parsed.values.browser !== undefined && command !== "open" && command !== "inventory") {
    io.stderr("Only open and inventory accept --browser. Use --tab <shareId> to target a shared tab.");
    return 1;
  }

  const jsonOpt = parsed.values.json === true;
  const tabOpt = typeof parsed.values.tab === "string" ? parsed.values.tab : undefined;

  try {
    const name = parsed.values.session ?? process.env.LOOPIN_SESSION;
    const agent = name === undefined ? undefined : agentName(name);
    const client = new LoopinRelayClient({
      store,
      agent,
      origin: originOpt,
      issuer: issuerOpt,
      fetchImpl: deps.fetchImpl,
    });

    switch (command) {
      case "skills":
        if (parsed.values.tab !== undefined && !tabOpt) throw new Error("Pass a share ID to --tab.");
        return await siteSkillCommand(client, pos, { json: jsonOpt, tab: tabOpt, args: parsed.values.args }, io,
          (result) => printCommandOutcome(result, { json: jsonOpt }, io));
      case "session":
      case "sessions": {
        const action = command === "sessions" ? "list" : pos[0];
        if (action === "list") {
          const sessions = store.agents.names().map((name) => ({
            name, color: agentColor(name), tab: store.agents.current(name)?.shareId ?? null,
          }));
          if (jsonOpt) io.stdout(JSON.stringify(sessions, null, 2));
          else if (!sessions.length) io.stdout("No named sessions.");
          else for (const s of sessions) io.stdout(`${s.name}  ${s.color}  ${s.tab ?? "(no tab)"}`);
          return 0;
        }
        if ((action !== "create" && action !== "remove") || pos.length !== 2) {
          throw new Error(`Usage: ${cmd} session <create|remove> <name>`);
        }
        const target = agentName(pos[1]);
        const exists = store.agents.names().includes(target);
        if (action === "create") {
          if (!exists) store.agents.set(target, null);
        } else {
          if (!exists) throw new Error(`Unknown session: ${target}`);
          store.agents.remove(target);
        }
        io.stdout(jsonOpt ? JSON.stringify({ ok: true, name: target }) :
          action === "create" ? `Session ready: ${target}` : `Removed session: ${target}`);
        return 0;
      }

      case "login": {
        const nameOpt = typeof parsed.values.name === "string" ? parsed.values.name : undefined;
        const noOpen = parsed.values["no-open"] === true;
        const session = await client.login(
          ({ userCode, verificationUriComplete, deviceFingerprint }) => {
            const opened = !noOpen && openBrowser(verificationUriComplete) !== false;
            io.stderr(
              opened
                ? `Opening browser to approve sign-in:\n  ${verificationUriComplete}`
                : `Open this URL to approve sign-in:\n  ${verificationUriComplete}`,
            );
            io.stderr(`Code:        ${userCode}`);
            io.stderr(`Fingerprint: ${deviceFingerprint}`);
            io.stderr("Confirm this fingerprint on Bouncer before clicking Approve.\nWaiting for approval...");
          },
          nameOpt,
        );
        if (jsonOpt) {
          io.stdout(
            JSON.stringify(
              {
                ok: true,
                userSub: session.user.sub,
                deviceId: session.deviceId,
                fingerprint: session.fingerprint,
              },
              null,
              2,
            ),
          );
        } else {
          io.stdout(
            `Signed in & certified on ${client.getOrigin()} (device=${session.deviceId}, fingerprint=${session.fingerprint})`,
          );
        }
        return 0;
      }

      case "logout": {
        await client.logout();
        io.stdout("Signed out.");
        return 0;
      }

      case "pair": {
        const tokenArg = pos.join(" ").trim();
        if (!tokenArg) {
          io.stderr(`Usage: ${cmd} pair <lp2.prefix.keyId.secret> [--name <label>]`);
          return 1;
        }
        const nameOpt = typeof parsed.values.name === "string" ? parsed.values.name : undefined;
        const paired = await client.pair(tokenArg, nameOpt);
        if (jsonOpt) {
          io.stdout(JSON.stringify({ ok: true, browser: paired }, null, 2));
        } else {
          io.stdout(
            `Paired with ${paired.browserName} (prefix=${paired.browserPrefix}, fingerprint=${paired.fingerprint}) using ${PQ_RPC_SUITE}`,
          );
        }
        return 0;
      }

      case "unpair": {
        const target = parsed.values.all === true ? "all" : pos[0];
        if (!target) {
          io.stderr(`Usage: ${cmd} unpair <browserPrefix | --all>`);
          return 1;
        }
        const removed = client.unpair(target);
        if (jsonOpt) {
          io.stdout(JSON.stringify({ removed }, null, 2));
        } else if (removed.length === 0) {
          io.stdout("No matching paired browsers found.");
        } else {
          io.stdout(`Unpaired browser(s): ${removed.join(", ")}`);
        }
        return 0;
      }

      case "status": {
        const cfg = store.load();
        const deviceSession = isCliDeviceSession(cfg.session) ? cfg.session : null;
        const certified = Boolean(deviceSession);
        const fp = deviceSession
          ? deviceSession.fingerprint
          : cfg.identity
            ? await formatKeyFingerprint(cfg.identity.keyId)
            : null;
        let resolvedBrowsers: Array<{
          prefix: string;
          name: string;
          fingerprint: string;
          authMode: "bouncer-cert" | "manual-pair";
          online: boolean;
        }> = [];
        let unpairedOnlinePrefixes: string[] = [];
        if (cfg.session) {
          try {
            const resolved = await client.resolveOnlineBrowsers();
            unpairedOnlinePrefixes = resolved.unpairedOnlinePrefixes;
            const seen = new Set<string>();
            for (const b of resolved.browsers.values()) {
              seen.add(b.browserPrefix);
              resolvedBrowsers.push({
                prefix: b.browserPrefix,
                name: b.browserName,
                fingerprint: b.fingerprint,
                authMode: b.authMode,
                online: true,
              });
            }
            for (const b of Object.values(cfg.pairedBrowsers)) {
              if (seen.has(b.browserPrefix)) continue;
              resolvedBrowsers.push({
                prefix: b.browserPrefix,
                name: b.browserName,
                fingerprint: b.fingerprint,
                authMode: "manual-pair",
                online: false,
              });
            }
          } catch {
            resolvedBrowsers = Object.values(cfg.pairedBrowsers).map((b) => ({
              prefix: b.browserPrefix,
              name: b.browserName,
              fingerprint: b.fingerprint,
              authMode: "manual-pair" as const,
              online: false,
            }));
          }
        }
        const info = {
          origin: client.getOrigin(),
          issuer: client.getIssuer(),
          signedIn: Boolean(cfg.session),
          deviceCertified: certified,
          deviceId: deviceSession ? deviceSession.deviceId : null,
          suite: PQ_RPC_SUITE,
          cliFingerprint: fp,
          agent,
          currentTab: client.currentTab,
          browsers: resolvedBrowsers,
          onlineUnpairedPrefixes: unpairedOnlinePrefixes,
        };
        if (jsonOpt) {
          io.stdout(JSON.stringify(info, null, 2));
        } else {
          io.stdout(`Origin: ${info.origin}`);
          io.stdout(`Signed in: ${info.signedIn ? (certified ? "yes (Bouncer device cert)" : `yes (legacy session — re-run '${cmd} login')`) : "no"}`);
          io.stdout(`PQ Suite: ${info.suite}`);
          if (fp) io.stdout(`CLI Fingerprint: ${fp}`);
          if (agent) io.stdout(`Session: ${agent}`);
          if (info.currentTab) io.stdout(`Current Tab: ${info.currentTab.shareId}`);
          if (resolvedBrowsers.length === 0) {
            io.stdout("Browsers: none connected");
          } else {
            io.stdout("Browsers:");
            for (const b of resolvedBrowsers) {
              const mode = b.authMode === "bouncer-cert" ? "Bouncer-certified" : "manually paired";
              io.stdout(
                `  - ${b.prefix}: ${b.name} (${b.fingerprint}) [${b.online ? "online" : "offline"}, ${mode}]`,
              );
            }
          }
        }
        return 0;
      }

      case "mcp": {
        await runStdioMcpServer(client);
        return 0;
      }

      case "inventory": {
        const browser = BrowserPrefixSchema.optional().safeParse(parsed.values.browser);
        if (!browser.success || pos.length || parsed.values.tab !== undefined) {
          io.stderr(`Usage: ${cmd} inventory [--browser <id>] [--json]`);
          return 1;
        }
        const report = await client.inventory(browser.data);
        io.stdout(jsonOpt ? JSON.stringify(report, null, 2) : formatBrowserInventory(report));
        return report.browsers.length && !report.browsers.some((b) => b.ok) ? 1 : 0;
      }
      case "browsers": {
        const browsers = await client.listBrowsers();
        io.stdout(jsonOpt ? JSON.stringify({ browsers }, null, 2) : formatBrowsers(browsers));
        return 0;
      }

      case "tabs": {
        const listed = await client.listTabs();
        if (jsonOpt) {
          io.stdout(JSON.stringify(listed, null, 2));
        } else {
          io.stdout(formatTabsListMarkdown(listed));
        }
        return 0;
      }

      case "select": {
        const target = pos[0];
        if (!target) {
          io.stderr(`Usage: ${cmd} select <index | shareId>`);
          return 1;
        }
        const selected = await client.selectTab(target);
        if (!selected.ok) {
          io.stderr(`Error: ${selected.message}`);
          return 1;
        }
        const snap = await client.snapshotSelected(selected.tab);
        return printCommandOutcome(snap, { json: jsonOpt }, io);
      }

      case "snapshot": {
        const includePatterns = Array.isArray(parsed.values.include)
          ? parsed.values.include.filter((v): v is string => typeof v === "string")
          : undefined;
        const cmd: TabCommand = {
          type: "browser_snapshot",
          onlyInteractive: parsed.values.interactive === true ? true : undefined,
          includePatterns: includePatterns && includePatterns.length > 0 ? includePatterns : undefined,
        };
        return printCommandOutcome(
          await client.executeCommand(cmd, { tab: tabOpt ?? pos[0] }),
          { json: jsonOpt },
          io,
        );
      }

      case "click": {
        const ref = pos[0];
        if (!ref) {
          io.stderr(`Usage: ${cmd} click <ref> [--element <desc>] [--double] [--tab <id>]`);
          return 1;
        }
        const element =
          typeof parsed.values.element === "string" ? parsed.values.element : `element ${ref}`;
        return printCommandOutcome(
          await client.executeCommand(
            {
              type: "browser_click",
              element,
              ref,
              doubleClick: parsed.values.double === true ? true : undefined,
            },
            { tab: tabOpt },
          ),
          { json: jsonOpt },
          io,
        );
      }

      case "hover": {
        const ref = pos[0];
        if (!ref) {
          io.stderr(`Usage: ${cmd} hover <ref> [--element <desc>] [--tab <id>]`);
          return 1;
        }
        const element =
          typeof parsed.values.element === "string" ? parsed.values.element : `element ${ref}`;
        return printCommandOutcome(
          await client.executeCommand({ type: "browser_hover", element, ref }, { tab: tabOpt }),
          { json: jsonOpt },
          io,
        );
      }

      case "drag": {
        const [startRef, endRef] = pos;
        if (!startRef || !endRef) {
          io.stderr(`Usage: ${cmd} drag <startRef> <endRef> [--tab <id>]`);
          return 1;
        }
        const startElement =
          typeof parsed.values["start-element"] === "string"
            ? parsed.values["start-element"]
            : `element ${startRef}`;
        const endElement =
          typeof parsed.values["end-element"] === "string"
            ? parsed.values["end-element"]
            : `element ${endRef}`;
        return printCommandOutcome(
          await client.executeCommand(
            { type: "browser_drag", startElement, startRef, endElement, endRef },
            { tab: tabOpt },
          ),
          { json: jsonOpt },
          io,
        );
      }

      case "select-option": {
        const [ref, ...values] = pos;
        if (!ref || values.length === 0) {
          io.stderr(`Usage: ${cmd} select-option <ref> <value...> [--element <desc>] [--tab <id>]`);
          return 1;
        }
        const element =
          typeof parsed.values.element === "string" ? parsed.values.element : `element ${ref}`;
        return printCommandOutcome(
          await client.executeCommand(
            { type: "browser_select_option", element, ref, values },
            { tab: tabOpt },
          ),
          { json: jsonOpt },
          io,
        );
      }

      case "type": {
        const [ref, ...textParts] = pos;
        if (!ref || textParts.length === 0) {
          io.stderr(`Usage: ${cmd} type <ref> <text> [--element <desc>] [--submit] [--slowly] [--tab <id>]`);
          return 1;
        }
        const element =
          typeof parsed.values.element === "string" ? parsed.values.element : `element ${ref}`;
        return printCommandOutcome(
          await client.executeCommand(
            {
              type: "browser_type",
              element,
              ref,
              text: textParts.join(" "),
              submit: parsed.values.submit === true ? true : undefined,
              slowly: parsed.values.slowly === true ? true : undefined,
            },
            { tab: tabOpt },
          ),
          { json: jsonOpt },
          io,
        );
      }

      case "press": {
        const key = pos[0];
        if (!key) {
          io.stderr(`Usage: ${cmd} press <key> [--tab <id>]`);
          return 1;
        }
        return printCommandOutcome(
          await client.executeCommand({ type: "browser_press_key", key }, { tab: tabOpt }),
          { json: jsonOpt },
          io,
        );
      }

      case "open": {
        const request = BrowserOpenTabCommandSchema.safeParse({ type: "browser_open_tab", url: pos[0] });
        const browser = BrowserPrefixSchema.optional().safeParse(parsed.values.browser);
        if (!request.success || !browser.success || pos.length !== 1 || parsed.values.tab !== undefined) {
          io.stderr(`Usage: ${cmd} open <http(s) URL> [--browser <id>]`);
          return 1;
        }
        return printCommandOutcome(await client.openTab(request.data, browser.data), { json: jsonOpt }, io);
      }

      case "navigate": {
        const url = pos[0];
        if (!url) {
          io.stderr(`Usage: ${cmd} navigate <url> [--tab <id>]`);
          return 1;
        }
        return printCommandOutcome(
          await client.executeCommand({ type: "browser_navigate", url }, { tab: tabOpt }),
          { json: jsonOpt },
          io,
        );
      }

      case "back":
        return printCommandOutcome(
          await client.executeCommand({ type: "browser_navigate_back" }, { tab: tabOpt }),
          { json: jsonOpt },
          io,
        );

      case "forward":
        return printCommandOutcome(
          await client.executeCommand({ type: "browser_navigate_forward" }, { tab: tabOpt }),
          { json: jsonOpt },
          io,
        );

      case "screenshot": {
        const outFile = typeof parsed.values.out === "string" ? parsed.values.out : undefined;
        return printCommandOutcome(
          await client.executeCommand(
            {
              type: "browser_take_screenshot",
              raw: parsed.values.raw === true ? true : undefined,
              ref: typeof parsed.values.ref === "string" ? parsed.values.ref : undefined,
              element: typeof parsed.values.element === "string" ? parsed.values.element : undefined,
            },
            { tab: tabOpt },
          ),
          { json: jsonOpt, outFile },
          io,
        );
      }

      case "wait": {
        const time =
          typeof parsed.values.time === "string" ? Number(parsed.values.time) : undefined;
        const text = typeof parsed.values.text === "string" ? parsed.values.text : undefined;
        const textGone =
          typeof parsed.values["text-gone"] === "string" ? parsed.values["text-gone"] : undefined;
        if (time === undefined && !text && !textGone) {
          io.stderr(`Usage: ${cmd} wait [--time <sec>] [--text <str>] [--text-gone <str>] [--tab <id>]`);
          return 1;
        }
        return printCommandOutcome(
          await client.executeCommand(
            { type: "browser_wait_for", time, text, textGone },
            { tab: tabOpt },
          ),
          { json: jsonOpt },
          io,
        );
      }

      case "eval": {
        const fn = pos.join(" ").trim();
        if (!fn) {
          io.stderr(`Usage: ${cmd} eval <js-function> [--ref <ref>] [--element <desc>] [--tab <id>]`);
          return 1;
        }
        const ref = typeof parsed.values.ref === "string" ? parsed.values.ref : undefined;
        const element =
          typeof parsed.values.element === "string" ? parsed.values.element : undefined;
        return printCommandOutcome(
          await client.executeCommand(
            { type: "browser_evaluate", function: fn, ref, element },
            { tab: tabOpt },
          ),
          { json: jsonOpt },
          io,
        );
      }

      case "done": {
        const message = pos.join(" ").trim() || undefined;
        return printCommandOutcome(
          await client.executeCommand({ type: "browser_done", message }, { tab: tabOpt }),
          { json: jsonOpt },
          io,
        );
      }

      case "report": {
        const summary = pos.join(" ").trim();
        if (!summary) {
          io.stderr(
            `Usage: ${cmd} report "<summary>" [-m <details>] [--command <name>] [--error-code <code>] [--error-message <msg>] [--include-url] [--include-snapshot] [--include-screenshot] [--tab <id>] [--json]`,
          );
          return 1;
        }
        const rawDetails =
          typeof parsed.values.details === "string"
            ? parsed.values.details
            : typeof parsed.values.message === "string"
              ? parsed.values.message
              : undefined;
        const details = rawDetails === "-" ? readFileSync(0, "utf8").trim() : rawDetails;
        const created = await submitProblemReport(
          client,
          {
            summary,
            details,
            command: typeof parsed.values.command === "string" ? parsed.values.command : undefined,
            errorCode:
              typeof parsed.values["error-code"] === "string"
                ? parsed.values["error-code"]
                : undefined,
            errorMessage:
              typeof parsed.values["error-message"] === "string"
                ? parsed.values["error-message"]
                : undefined,
            tab: tabOpt,
            includeTabUrl: parsed.values["include-url"] === true,
            includeSnapshot: parsed.values["include-snapshot"] === true,
            includeScreenshot: parsed.values["include-screenshot"] === true,
          },
          { source: "cli", cliVersion: VERSION },
        );
        io.stdout(jsonOpt ? JSON.stringify(created, null, 2) : formatReportCreated(created));
        return 0;
      }

      case "reports": {
        const action = pos[0] ?? "list";
        if (action === "list") {
          const statusRaw = typeof parsed.values.status === "string" ? parsed.values.status : "open";
          const statusParsed = ProblemReportStatusFilterSchema.safeParse(statusRaw);
          if (!statusParsed.success) {
            io.stderr("Invalid --status value. Use open, resolved, or all.");
            return 1;
          }
          const limit =
            typeof parsed.values.limit === "string" ? Number(parsed.values.limit) : undefined;
          if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
            io.stderr("Invalid --limit value. Use an integer between 1 and 100.");
            return 1;
          }
          const cursor = typeof parsed.values.cursor === "string" ? parsed.values.cursor : undefined;
          const listed = await listProblemReports(client, {
            status: statusParsed.data,
            limit,
            cursor,
          });
          io.stdout(jsonOpt ? JSON.stringify(listed, null, 2) : formatReportsList(listed));
          return 0;
        }

        if (action === "get") {
          const target = pos[1];
          if (!target) {
            io.stderr(`Usage: ${cmd} reports get <reference | id> [--screenshot-out <file>] [--json]`);
            return 1;
          }
          const screenshotOut =
            typeof parsed.values["screenshot-out"] === "string"
              ? parsed.values["screenshot-out"]
              : undefined;
          const report = await getProblemReport(client, target, {
            includeScreenshot: Boolean(screenshotOut || jsonOpt),
          });
          if (!report) {
            io.stderr(`No problem report matching "${target}".`);
            return 1;
          }
          if (screenshotOut) {
            if (!report.attachments.screenshot?.base64) {
              io.stderr(`Report ${report.reference} does not have an attached screenshot.`);
              return 1;
            }
            writeFileSync(screenshotOut, Buffer.from(report.attachments.screenshot.base64, "base64"));
          }
          if (jsonOpt) {
            io.stdout(JSON.stringify(report, null, 2));
          } else {
            io.stdout(formatReportDetail(report));
            if (screenshotOut) {
              io.stdout(`\nSaved screenshot to ${screenshotOut}`);
            }
          }
          return 0;
        }

        if (action === "resolve" || action === "reopen") {
          const target = pos[1];
          if (!target) {
            io.stderr(`Usage: ${cmd} reports ${action} <reference | id> [<note>] [--note <text>] [--json]`);
            return 1;
          }
          const noteFromPos = pos.slice(2).join(" ").trim();
          const note =
            typeof parsed.values.note === "string"
              ? parsed.values.note
              : noteFromPos || undefined;
          const status = action === "resolve" ? "resolved" : "open";
          const updated = await updateProblemReport(client, target, {
            status,
            resolutionNote: note,
          });
          if (!updated) {
            io.stderr(`No problem report matching "${target}".`);
            return 1;
          }
          if (jsonOpt) {
            io.stdout(JSON.stringify({ report: updated }, null, 2));
          } else {
            io.stdout(
              `Updated ${updated.reference} to ${updated.status}${updated.resolutionNote ? `: ${updated.resolutionNote}` : ""}.`,
            );
          }
          return 0;
        }

        io.stderr(
          `Usage: ${cmd} reports <list|get|resolve|reopen> ...`,
        );
        return 1;
      }

      default:
        io.stderr(`Unknown command: ${command}\nRun '${cmd} --help' for usage.`);
        return 1;
    }
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
