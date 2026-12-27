import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  BUILTIN_MANIFEST,
  CLI_FROM_SOURCE,
  evaluationReference,
  executeManifestEntry,
  formatAccessGranted,
  formatAccessRevoked,
  formatBrowserInventory,
  formatBrowsers,
  formatCliCommandHelp,
  formatCliUsageLine,
  formatPageHeader,
  formatReportCreated,
  formatStopped,
  parseCliArgsForEntry,
  loopinGuide,
  type UnifiedExecutionResult,
} from "@loopin/mcp-tools";
import {
  DEFAULT_LOCAL_RELAY_PORT,
  LocalBridgeInitRequestSchema,
  agentColor,
  formatKeyFingerprint,
  localRelayPortFromUrl,
  normalizeLocalRelayUrl,
  PQ_RPC_SUITE,
  SCRIPT_DESCRIPTION_MAX_LENGTH,
  ScriptDescriptionSchema,
  type CommandManifestEntry,
} from "@loopin/protocol";
import pkg from "../package.json";
import { formatBrowserHelp, runBrowserCommand } from "./browser-command";
import { runBrowsishCommand } from "./browsish-commands";
import {
  localModeFromEnv,
  LoopinRelayClient,
  type ExecuteCommandOutcome,
  type LoopinRelayClientOptions,
} from "./client";
import {
  createFileConfigStore,
  isCliDeviceSession,
  resolveConfiguredLocalUrl,
  type ConfigStore,
} from "./config";
import { createLocalRelayServer } from "./local-relay";
import {
  ensureLocalRelayDaemon,
  installNativeMessagingHost,
  probeLocalRelay,
  readLocalRelayState,
  registerTrustedLocalBrowser,
  removeLocalRelayState,
  stopLocalRelayDaemon,
  writeLocalRelayState,
} from "./local-state";
import { getCachedRemoteCommands, resolveManifestCommand } from "./manifest-cache";
import { formatTabsListMarkdown, runStdioMcpServer } from "./mcp-stdio";
import { runNativeMessagingHost } from "./native-host";
import { createCliManifestRuntime, LOCAL_ONLY_CLI_COMMANDS } from "./runtime";
import { siteSkillCommand } from "./site-skill-commands";
import { agentName } from "./sessions";

const VERSION = pkg.version;

/**
 * The last line of `loopin skill`: without it, the guide an agent read was cut short. Installed
 * copies of the skill from when it was named loopin-browser and held no guide tell agents to look for it.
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

function formatManifestLines(cmd: string, entries: readonly CommandManifestEntry[]): string[] {
  return entries.map((entry) => {
    const usage = formatCliUsageLine(cmd, entry);
    return usage.length <= 36 ? `  ${usage.padEnd(38)} ${entry.title}` : `  ${usage}`;
  });
}

function formatHelpText(cmd: string, cachedRemoteCommands: readonly CommandManifestEntry[] = []): string {
  const browserEntries = BUILTIN_MANIFEST.commands.filter((c) => c.category === "browser");
  const reportEntries = BUILTIN_MANIFEST.commands.filter((c) => c.category === "reporting");
  const remoteSection =
    cachedRemoteCommands.length > 0
      ? `\n\nServer Commands (downloaded manifest):\n${formatManifestLines(cmd, cachedRemoteCommands).join("\n")}`
      : "";

  return `${cmd} ${VERSION} — Post-quantum end-to-end encrypted CLI & local MCP bridge
Suite: ${PQ_RPC_SUITE} (ML-KEM-1024 + P-384 + ML-DSA-87 + HKDF-SHA-384 + AES-256-GCM)

Usage:
  ${cmd} [--session <name>] <command> [options]

Chrome and Loopin Browser default to Encrypted CLI only. Sign in with the same
account in the browser and CLI. The relay sees routing IDs, sizes and timing.
Local stdio uses the encrypted CLI. There is no automatic hosted fallback.
Only if the CLI cannot run, turn off Encrypted CLI only under End-to-end encryption
in the popup to allow hosted MCP. The service can read shared URLs, titles,
commands and results.

${sourceHelp}

Desktop Browser (cross-platform native webview, persistent profile):
  ${cmd} browser [url...] [--profile <name>] Launch the standalone Loopin browser window

Parallel agents:
  ${cmd} session create <name>          Create a session (optional before selecting a tab)
  ${cmd} sessions                       List local sessions and selected tabs
  ${cmd} session remove <name>          Forget a selection without closing its tabs

Setup & Auth:
  ${cmd} login [--origin <url>] [--name <label>] [--no-open] Sign in & certify keys via Bouncer
  ${cmd} logout                                  Revoke device session and sign out
  ${cmd} status                                  Show login, mode, fingerprint, and connected browsers
  ${cmd} pair <lp2...> [--name <label>]          Optional manual encrypted pairing
  ${cmd} unpair <prefix | --all>                 Remove a manually paired browser locally

Local Mode (same machine only — no Cloudflare proxy, no account):
  ${cmd} local enable [--port <port>]            Use local loopback relay by default & start it
  ${cmd} local disable                           Switch back to cloud mode (for remote agents)
  ${cmd} local status                            Show local relay status and connected browsers
  ${cmd} local relay [--port <port>]             Run the local loopback relay in the foreground
  ${cmd} local stop                              Stop the background local relay daemon
  ${cmd} local install                           Register Chrome native messaging host for auto-start

Agents:
  ${cmd} skill                          Print the agent guide for this version (the loopin skill)

Problem reporting:
${formatManifestLines(cmd, reportEntries).join("\n")}

Local website skills:
  ${cmd} skills init <name> <origin>     Create an editable guide and example page actions
  ${cmd} skills list                     List local skills and actions
  ${cmd} skills inspect <name>           Show guide and scripts
  ${cmd} skills enable|disable <name>    Allow or block runs
  ${cmd} skills run <name> [action] [--description <text>] [--tab <shareId>] [--args '<JSON object>']
  ${cmd} skills watch <name> [action]    Approve repeat runs on reload (same options as run)

Local E2EE MCP Bridge:
  ${cmd} mcp                            Run a local stdio MCP server (Playwright-MCP tools over PQ E2EE)

Browsish Cloud Browser (same Bouncer login):
  ${cmd} browsish <status|wake|sleep|snapshot|reset|record|tailscale|tool>

Browser Commands (end-to-end encrypted + Browsish):
  ${cmd} browsers                       List available browsers and their IDs
  ${cmd} tabs                           List shared tabs across connected browsers
  ${cmd} select <index | shareId>       Select a tab and print its snapshot
${formatManifestLines(cmd, browserEntries).join("\n")}
  ${cmd} eval --help                    Show connected browser APIs, TypeScript signatures and examples${remoteSection}

Global Options:
  --session <name>                      Separate tab selection for CLI or mcp (env: LOOPIN_SESSION)
  --local                               Use local same-machine relay (env: LOOPIN_LOCAL=1)
  --cloud                               Force cloud relay (overrides local mode)
  --origin <url>                        Override relay origin (default: https://loopin.semistrict.com)
  --json                                Print raw JSON output
  -h, --help                            Show this help message (or \`${cmd} <command> --help\`)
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
      for (const line of formatPageHeader(res)) io.stdout(line);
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

    case "tab_closed":
      io.stdout(`Closed tab=${res.shareId}.`);
      return 0;

    case "access_revoked":
      io.stdout(formatAccessRevoked(res));
      return 0;

    case "stopped":
      io.stdout(formatStopped(res));
      return 0;

    case "access_granted":
      io.stdout(formatAccessGranted(res));
      return 0;

    case "done":
      io.stdout(`Marked done on tab ${outcome.shareId}`);
      return 0;
  }
}

function printUnifiedOutcome(
  result: UnifiedExecutionResult,
  options: { json?: boolean; outFile?: string },
  io: CliIo,
): number {
  switch (result.kind) {
    case "command": {
      const outcome: ExecuteCommandOutcome = result.outcome.ok
        ? {
            ok: true,
            browserPrefix: "",
            tabId: 0,
            shareId: result.shareId ?? "",
            result: result.outcome.result as Exclude<typeof result.outcome.result, { type: "browser_inventory" }>,
          }
        : { ok: false, error: result.outcome.error };
      return printCommandOutcome(outcome, options, io);
    }
    case "inventory":
      io.stdout(
        options.json
          ? JSON.stringify(result.report, null, 2)
          : formatBrowserInventory(result.report),
      );
      return result.report.browsers.length && !result.report.browsers.some((b) => b.ok) ? 1 : 0;
    case "report_created":
      io.stdout(
        options.json
          ? JSON.stringify(result.report, null, 2)
          : formatReportCreated(result.report),
      );
      return 0;
    case "http_json":
      io.stdout(options.json ? JSON.stringify(result.data, null, 2) : result.text);
      return 0;
    case "mcp_result":
      io.stdout(JSON.stringify(result.result, null, 2));
      return result.result.isError ? 1 : 0;
  }
}

interface GlobalCliFlags {
  session?: string;
  origin?: string;
  issuer?: string;
  local?: boolean;
  json: boolean;
  help: boolean;
  version: boolean;
  command?: string;
  commandArgv: string[];
}

/**
 * Extracts global options (`--session`, `--origin`, `--issuer`, `--json`, `-h`/`--help`, `-v`/`--version`)
 * while leaving all command-specific flags untouched so dynamically downloaded manifest commands can
 * define arbitrary flags unknown at CLI build time.
 */
function extractGlobalFlags(argv: readonly string[]): GlobalCliFlags {
  const out: GlobalCliFlags = {
    json: false,
    help: false,
    version: false,
    commandArgv: [],
  };
  const rest: string[] = [];
  let endOfFlags = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!endOfFlags && token === "--") {
      endOfFlags = true;
      rest.push(token);
      continue;
    }
    if (!endOfFlags) {
      if (token === "--local") {
        out.local = true;
        continue;
      }
      if (token === "--cloud") {
        out.local = false;
        continue;
      }
      if (token === "--json") {
        out.json = true;
        continue;
      }
      if (token === "-h" || token === "--help") {
        out.help = true;
        continue;
      }
      if (token === "-v" || token === "--version") {
        out.version = true;
        continue;
      }
      let matchedGlobal = false;
      for (const flag of ["session", "origin", "issuer"] as const) {
        if (token === `--${flag}`) {
          out[flag] = argv[++i];
          matchedGlobal = true;
          break;
        }
        if (token.startsWith(`--${flag}=`)) {
          out[flag] = token.slice(`--${flag}=`.length);
          matchedGlobal = true;
          break;
        }
      }
      if (matchedGlobal) continue;
    }
    rest.push(token);
  }

  if (rest.length > 0 && !rest[0]!.startsWith("-")) {
    out.command = rest[0];
    out.commandArgv = rest.slice(1);
  } else {
    out.commandArgv = rest;
  }
  return out;
}

function parseScriptDescription(value: string | boolean | undefined): string | undefined {
  if (value === undefined) return undefined;
  const parsed = ScriptDescriptionSchema.safeParse(value);
  if (!parsed.success) throw new Error(`Pass 1–${SCRIPT_DESCRIPTION_MAX_LENGTH} characters to --description.`);
  return parsed.data;
}

export async function runCli(
  argv: string[],
  deps: {
    store?: ConfigStore;
    fetchImpl?: typeof fetch;
    io?: CliIo;
    programName?: string;
    openBrowser?: (url: string) => boolean | void;
    env?: Record<string, string | undefined>;
    /** The folder that relative output paths start from. */
    cwd?: string;
    getClient?: (opts: LoopinRelayClientOptions) => LoopinRelayClient;
    /** Optional cancellation signal (tests can pass one; SIGINT/SIGTERM abort by default). */
    signal?: AbortSignal;
  } = {},
): Promise<number> {
  const io = deps.io ?? defaultIo;
  const store = deps.store ?? createFileConfigStore();
  const cmd = deps.programName ?? "loopin";
  const openBrowser = deps.openBrowser ?? defaultOpenBrowser;
  const env = deps.env ?? process.env;
  const createClient = deps.getClient ?? ((opts: LoopinRelayClientOptions) => new LoopinRelayClient(opts));

  const globals = extractGlobalFlags(argv);
  const originOpt = globals.origin ?? env.LOOPIN_ORIGIN;
  const issuerOpt = globals.issuer ?? env.BOUNCER_ISSUER;
  const browsishOpt = env.BROWSISH_URL;
  const localOpt = globals.local ?? localModeFromEnv(env);

  if (globals.version && !globals.command) {
    io.stdout(VERSION);
    return 0;
  }

  const baseClient = () =>
    createClient({
      store,
      origin: originOpt,
      issuer: issuerOpt,
      browsishUrl: browsishOpt,
      local: localOpt,
      fetchImpl: deps.fetchImpl,
    });

  if (argv.length === 0 || (globals.help && !globals.command)) {
    io.stdout(formatHelpText(cmd, getCachedRemoteCommands(baseClient(), LOCAL_ONLY_CLI_COMMANDS)));
    return 0;
  }

  const command = globals.command;
  if (!command) {
    io.stdout(formatHelpText(cmd, getCachedRemoteCommands(baseClient(), LOCAL_ONLY_CLI_COMMANDS)));
    return 0;
  }

  // Needs no session, config or network: agents run it first, before anything is set up.
  if (command === "skill") {
    io.stdout(`${loopinGuide().trimEnd()}\n\n${SKILL_GUIDE_END}`);
    return 0;
  }

  if (command === "browser") {
    if (globals.help) {
      io.stdout(formatBrowserHelp(cmd));
      return 0;
    }
    try {
      return await runBrowserCommand({
        argv: globals.commandArgv,
        cmd,
        origin: originOpt,
        issuer: issuerOpt,
        local: globals.local,
        store,
        io,
      });
    } catch (err) {
      io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  if (globals.help && LOCAL_ONLY_CLI_COMMANDS.has(command)) {
    io.stdout(formatHelpText(cmd, getCachedRemoteCommands(baseClient(), LOCAL_ONLY_CLI_COMMANDS)));
    return 0;
  }

  try {
    const name = globals.session ?? env.LOOPIN_SESSION;
    const agent = name === undefined ? undefined : agentName(name);
    const client = createClient({
      store,
      agent,
      origin: originOpt,
      issuer: issuerOpt,
      browsishUrl: browsishOpt,
      local: localOpt,
      fetchImpl: deps.fetchImpl,
    });

    // Local-only CLI commands (auth, pairing, sessions, local skills, stdio MCP, tab discovery).
    if (LOCAL_ONLY_CLI_COMMANDS.has(command)) {
      const localParsed = parseArgs({
        args: globals.commandArgv,
        allowPositionals: true,
        strict: false,
        options: {
          name: { type: "string" },
          "no-open": { type: "boolean", default: false },
          all: { type: "boolean", default: false },
          tab: { type: "string" },
          args: { type: "string" },
          description: { type: "string" },
          browser: { type: "string" },
          port: { type: "string" },
          daemon: { type: "boolean", default: false },
          "extension-id": { type: "string" },
        },
      });
      if (localParsed.values.browser !== undefined) {
        io.stderr(
          "Only open, inventory, stop-site and revoke accept --browser. Use --tab <shareId> to target a shared tab.",
        );
        return 1;
      }
      const pos = localParsed.positionals;
      const tabOpt = typeof localParsed.values.tab === "string" ? localParsed.values.tab : undefined;

      switch (command) {
        case "local": {
          const action = pos[0] ?? "status";
          const portRaw = typeof localParsed.values.port === "string" ? localParsed.values.port : undefined;
          const parsedPort =
            portRaw !== undefined
              ? (() => {
                  const n = Number(portRaw);
                  if (!Number.isInteger(n) || n < 1 || n > 65535) {
                    throw new Error(`Invalid port: ${portRaw}`);
                  }
                  return n;
                })()
              : undefined;

          if (action === "enable") {
            const cfg = store.load();
            const url = normalizeLocalRelayUrl(
              parsedPort ? `http://127.0.0.1:${parsedPort}` : resolveConfiguredLocalUrl(cfg),
            );
            const port = localRelayPortFromUrl(url);
            store.save({ ...cfg, mode: "local", localRelayUrl: url });
            const relayState = await ensureLocalRelayDaemon({
              configDir: store.configDir,
              port,
              fetchImpl: deps.fetchImpl,
            });
            if (globals.json) {
              io.stdout(JSON.stringify({ ok: true, mode: "local", origin: relayState.origin, port: relayState.port }, null, 2));
            } else {
              io.stdout(`Local mode enabled (same machine only — no Cloudflare relay): ${relayState.origin}`);
              io.stdout("In Chrome or Loopin Browser, open the loopin popup and choose 'Use locally (same machine)'.");
            }
            return 0;
          }

          if (action === "disable") {
            const cfg = store.load();
            store.save({ ...cfg, mode: "cloud" });
            if (globals.json) {
              io.stdout(JSON.stringify({ ok: true, mode: "cloud" }, null, 2));
            } else {
              io.stdout("Switched back to cloud mode (for remote agents or Bouncer sign-in).");
            }
            return 0;
          }

          if (action === "stop") {
            const stopped = await stopLocalRelayDaemon(store.configDir, deps.fetchImpl);
            if (globals.json) {
              io.stdout(JSON.stringify({ ok: true, stopped }, null, 2));
            } else {
              io.stdout(stopped ? "Stopped local loopin relay." : "Local loopin relay is not running.");
            }
            return 0;
          }

          if (action === "install") {
            const extId =
              typeof localParsed.values["extension-id"] === "string"
                ? localParsed.values["extension-id"].trim()
                : undefined;
            const installed = installNativeMessagingHost({
              configDir: store.configDir,
              ...(extId ? { extensionIds: [extId] } : {}),
            });
            if (globals.json) {
              io.stdout(JSON.stringify({ ok: true, ...installed }, null, 2));
            } else {
              io.stdout(`Installed Chrome native messaging host launcher: ${installed.launcherPath}`);
              for (const p of installed.manifestPaths) {
                io.stdout(`  - ${p}`);
              }
              io.stdout("Chrome can now auto-start the local relay when local mode is enabled.");
            }
            return 0;
          }

          if (action === "native-host") {
            await runNativeMessagingHost(store, { configDir: store.configDir });
            return 0;
          }

          if (action === "bridge-init") {
            const rawInput = readFileSync(0, "utf8");
            const parsedReq = LocalBridgeInitRequestSchema.parse(JSON.parse(rawInput));
            const res = await registerTrustedLocalBrowser(store, parsedReq, { configDir: store.configDir });
            io.stdout(JSON.stringify(res));
            return 0;
          }

          if (action === "relay") {
            const isDaemon = localParsed.values.daemon === true;
            const cfg = store.load();
            const desiredPort = parsedPort ?? localRelayPortFromUrl(resolveConfiguredLocalUrl(cfg));
            let relay: Awaited<ReturnType<typeof createLocalRelayServer>>;
            try {
              relay = await createLocalRelayServer({
                port: desiredPort,
                idleTimeoutMs: isDaemon ? 10 * 60_000 : undefined,
                onIdleShutdown: () => {
                  removeLocalRelayState(process.pid, store.configDir);
                  process.exit(0);
                },
              });
            } catch (err) {
              // In daemon mode, if the default port is busy with another service, fall back to an ephemeral port.
              if (isDaemon && desiredPort === DEFAULT_LOCAL_RELAY_PORT) {
                relay = await createLocalRelayServer({
                  port: 0,
                  idleTimeoutMs: 10 * 60_000,
                  onIdleShutdown: () => {
                    removeLocalRelayState(process.pid, store.configDir);
                    process.exit(0);
                  },
                });
              } else {
                throw err;
              }
            }

            writeLocalRelayState(
              {
                pid: process.pid,
                port: relay.port,
                requestedPort: desiredPort,
                origin: relay.origin,
                token: relay.token,
                startedAt: Date.now(),
              },
              store.configDir,
            );

            if (!isDaemon) {
              io.stdout(`loopin local relay listening on ${relay.origin} (same machine only — Ctrl+C to stop)`);
            }

            await new Promise<void>((resolve) => {
              const shutdown = () => {
                removeLocalRelayState(process.pid, store.configDir);
                void relay.close().finally(resolve);
              };
              process.once("SIGINT", shutdown);
              process.once("SIGTERM", shutdown);
            });
            return 0;
          }

          if (action === "status") {
            const cfg = store.load();
            const state = readLocalRelayState(store.configDir);
            const health = state ? await probeLocalRelay(state, deps.fetchImpl) : null;
            const info = {
              mode: cfg.mode ?? "cloud",
              configuredLocalUrl: resolveConfiguredLocalUrl(cfg),
              relayRunning: Boolean(health),
              origin: health?.origin ?? null,
              port: health?.port ?? null,
              pid: health && state ? state.pid : null,
              connectedPeers: health?.peers ?? 0,
            };
            if (globals.json) {
              io.stdout(JSON.stringify(info, null, 2));
            } else {
              io.stdout(`CLI mode: ${info.mode} (local mode is for agents on the same machine)`);
              io.stdout(
                info.relayRunning
                  ? `Local relay: running on ${info.origin} (pid=${info.pid}, connected browsers=${info.connectedPeers})`
                  : `Local relay: stopped (configured URL: ${info.configuredLocalUrl})`,
              );
            }
            return 0;
          }

          throw new Error(`Usage: ${cmd} local <enable|disable|status|relay|stop|install>`);
        }

        case "skills":
          if (localParsed.values.tab !== undefined && !tabOpt) throw new Error("Pass a share ID to --tab.");
          if (localParsed.values.description !== undefined && pos[0] !== "run" && pos[0] !== "watch") {
            throw new Error("Use --description with skills run or skills watch.");
          }
          return await siteSkillCommand(
            client,
            pos,
            {
              json: globals.json,
              tab: tabOpt,
              args: typeof localParsed.values.args === "string" ? localParsed.values.args : undefined,
              description: parseScriptDescription(localParsed.values.description),
            },
            io,
            (result) => printCommandOutcome(result, { json: globals.json }, io),
          );

        case "session":
        case "sessions": {
          const action = command === "sessions" ? "list" : pos[0];
          if (action === "list") {
            const sessions = store.agents.names().map((n) => ({
              name: n,
              color: agentColor(n),
              tab: store.agents.current(n)?.shareId ?? null,
            }));
            if (globals.json) io.stdout(JSON.stringify(sessions, null, 2));
            else if (!sessions.length) io.stdout("No named sessions.");
            else for (const s of sessions) io.stdout(`${s.name}  ${s.color}  ${s.tab ?? "(no tab)"}`);
            return 0;
          }
          if ((action !== "create" && action !== "remove") || pos.length !== 2) {
            throw new Error(`Usage: ${cmd} session <create|remove> <name>`);
          }
          const target = agentName(pos[1]!);
          const exists = store.agents.names().includes(target);
          if (action === "create") {
            if (!exists) store.agents.set(target, null);
          } else {
            if (!exists) throw new Error(`Unknown session: ${target}`);
            store.agents.remove(target);
          }
          io.stdout(
            globals.json
              ? JSON.stringify({ ok: true, name: target })
              : action === "create"
                ? `Session ready: ${target}`
                : `Removed session: ${target}`,
          );
          return 0;
        }

        case "login": {
          const nameOpt = typeof localParsed.values.name === "string" ? localParsed.values.name : undefined;
          const noOpen = localParsed.values["no-open"] === true;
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
          if (globals.json) {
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

        case "logout":
          await client.logout();
          io.stdout("Signed out.");
          return 0;

        case "pair": {
          const tokenArg = pos.join(" ").trim();
          if (!tokenArg) {
            io.stderr(`Usage: ${cmd} pair <lp2.prefix.keyId.secret> [--name <label>]`);
            return 1;
          }
          const nameOpt = typeof localParsed.values.name === "string" ? localParsed.values.name : undefined;
          const paired = await client.pair(tokenArg, nameOpt);
          if (globals.json) {
            io.stdout(JSON.stringify({ ok: true, browser: paired }, null, 2));
          } else {
            io.stdout(
              `Paired with ${paired.browserName} (prefix=${paired.browserPrefix}, fingerprint=${paired.fingerprint}) using ${PQ_RPC_SUITE}`,
            );
          }
          return 0;
        }

        case "unpair": {
          const target = localParsed.values.all === true ? "all" : pos[0];
          if (!target) {
            io.stderr(`Usage: ${cmd} unpair <browserPrefix | --all>`);
            return 1;
          }
          const removed = client.unpair(target);
          if (globals.json) {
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
          const localRelayState = store.configDir ? readLocalRelayState(store.configDir) : null;
          const localRelayHealth = localRelayState
            ? await probeLocalRelay(localRelayState, deps.fetchImpl)
            : null;
          const usingLocal =
            client.isLocalMode() ||
            (globals.local !== false && !globals.origin && cfg.mode !== "cloud" && !cfg.session && Boolean(localRelayHealth));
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
          if (usingLocal || cfg.session) {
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
            mode: usingLocal ? ("local" as const) : ("cloud" as const),
            origin: usingLocal ? (localRelayHealth?.origin ?? client.getLocalRelayUrl()) : client.getOrigin(),
            issuer: client.getIssuer(),
            signedIn: Boolean(cfg.session),
            localRelayRunning: Boolean(localRelayHealth),
            deviceCertified: certified,
            deviceId: deviceSession ? deviceSession.deviceId : null,
            suite: PQ_RPC_SUITE,
            cliFingerprint: fp,
            agent,
            currentTab: client.currentTab,
            browsers: resolvedBrowsers,
            onlineUnpairedPrefixes: unpairedOnlinePrefixes,
          };
          if (globals.json) {
            io.stdout(JSON.stringify(info, null, 2));
          } else {
            io.stdout(
              usingLocal
                ? "Mode: local (same machine only — no Cloudflare relay)"
                : "Mode: cloud (Bouncer + encrypted relay)",
            );
            io.stdout(`Origin: ${info.origin}`);
            if (!usingLocal) {
              io.stdout(
                `Signed in: ${info.signedIn ? (certified ? "yes (Bouncer device cert)" : `yes (legacy session — re-run '${cmd} login')`) : "no"}`,
              );
            } else {
              io.stdout(`Local relay: ${info.localRelayRunning ? "running" : "stopped"}`);
            }
            io.stdout(`PQ Suite: ${info.suite}`);
            if (fp) io.stdout(`CLI Fingerprint: ${fp}`);
            if (agent) io.stdout(`Session: ${agent}`);
            if (info.currentTab) io.stdout(`Current Tab: ${info.currentTab.shareId}`);
            if (resolvedBrowsers.length === 0) {
              io.stdout("Browsers: none connected");
            } else {
              io.stdout("Browsers:");
              for (const b of resolvedBrowsers) {
                const mode =
                  b.authMode === "bouncer-cert"
                    ? "Bouncer-certified"
                    : usingLocal
                      ? "local paired"
                      : "manually paired";
                io.stdout(
                  `  - ${b.prefix}: ${b.name} (${b.fingerprint}) [${b.online ? "online" : "offline"}, ${mode}]`,
                );
              }
            }
          }
          return 0;
        }

        case "mcp":
          await runStdioMcpServer(client);
          return 0;

        case "browsish":
          return await runBrowsishCommand(client, globals.commandArgv, { cmd, json: globals.json, io });

        case "browsers": {
          const browsers = await client.listBrowsers();
          io.stdout(globals.json ? JSON.stringify({ browsers }, null, 2) : formatBrowsers(browsers));
          return 0;
        }

        case "tabs": {
          const listed = await client.listTabs();
          io.stdout(
            globals.json
              ? JSON.stringify(listed, null, 2)
              : formatTabsListMarkdown(listed, client.getAuthMode() === "local"),
          );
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
          return printCommandOutcome(snap, { json: globals.json }, io);
        }
      }
    }

    // Unified manifest commands: check built-in manifest first; on unknown command, download
    // `/cli/manifest.json` from the server and execute declaratively.
    const resolved = await resolveManifestCommand(client, command, LOCAL_ONLY_CLI_COMMANDS);
    if (!resolved) {
      io.stderr(`Unknown command: ${command}\nRun '${cmd} --help' for usage.`);
      return 1;
    }

    const { entry } = resolved;

    if (globals.help) {
      if (entry.cliExtras?.helpKind === "evaluation_api") {
        // A slow relay must not prevent agents from reading the bundled reference.
        const deadline = AbortSignal.timeout(3000);
        const evalClient = new LoopinRelayClient({
          store,
          origin: globals.origin,
          issuer: globals.issuer,
          local: localOpt,
          fetchImpl: (input, init) =>
            (deps.fetchImpl ?? fetch)(input, {
              ...init,
              signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
            }),
        });
        io.stdout(
          `Usage: ${cmd} eval <js-fn> [--description <text>] [--ref <ref>] [--element <desc>] [--tab <id>] [--json]\n\n` +
            (cmd.startsWith("npx ") ? `${sourceHelp}\n\n` : "") +
            (await evaluationReference(() => evalClient.listBrowsers())),
        );
        return 0;
      }
      io.stdout(formatCliCommandHelp(cmd, entry));
      return 0;
    }

    const parsed = parseCliArgsForEntry(entry, globals.commandArgv, {
      readStdin: () => readFileSync(0, "utf8"),
    });
    if (!parsed.ok) {
      io.stderr(`${parsed.message}\nUsage: ${formatCliUsageLine(cmd, entry)}`);
      return 1;
    }

    const runtime = createCliManifestRuntime(client, {
      source: "cli",
      cliVersion: VERSION,
    });
    const controller = new AbortController();
    const onSignal = () => controller.abort();
    const onExternalAbort = () => controller.abort();
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    if (deps.signal) {
      if (deps.signal.aborted) controller.abort();
      else deps.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    let outcome: UnifiedExecutionResult;
    try {
      outcome = await executeManifestEntry(
        entry,
        { params: parsed.value.params, tab: parsed.value.tab, signal: controller.signal },
        runtime,
      );
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      deps.signal?.removeEventListener("abort", onExternalAbort);
    }
    if (controller.signal.aborted) {
      if (globals.json) {
        io.stdout(JSON.stringify({ ok: false, cancelled: true, error: { code: "EXECUTION_FAILED", message: "Cancelled." } }, null, 2));
      } else {
        io.stderr("Cancelled.");
      }
      return 130;
    }
    const { outFile } = parsed.value;
    return printUnifiedOutcome(
      outcome,
      { json: globals.json, outFile: outFile && resolve(deps.cwd ?? process.cwd(), outFile) },
      io,
    );
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
