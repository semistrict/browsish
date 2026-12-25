import { parseArgs } from "node:util";
import { launchDesktopBrowser, type LaunchDesktopBrowserOptions } from "@loopin/desktop";
import type { CliIo } from "./cli";
import { resolveConfiguredLocalUrl, type ConfigStore } from "./config";
import { registerTrustedLocalBrowser } from "./local-state";

export interface BrowserCommandOptions {
  argv: string[];
  cmd: string;
  origin?: string;
  issuer?: string;
  local?: boolean;
  store?: ConfigStore;
  io: CliIo;
  launchImpl?: typeof launchDesktopBrowser;
}

export function formatBrowserHelp(cmd: string): string {
  return `Usage:
  ${cmd} browser [url...] [options]

Launch the standalone cross-platform Loopin browser with its own persistent
profile (cookies, logins, web storage, and restored tabs) connected to Loopin.

Options:
  --profile <name>         Named persistent browser profile (default: "default")
  --profile-dir <path>     Explicit persistent profile directory
  --no-restore             Do not restore tabs from the previous session
  --local                  Start in local mode (same-machine 127.0.0.1 relay, no Bouncer)
  --origin <url>           Override relay origin
  --issuer <url>           Override Bouncer issuer
  -h, --help               Show this help message`;
}

export async function runBrowserCommand({
  argv,
  cmd,
  origin,
  issuer,
  local,
  store,
  io,
  launchImpl = launchDesktopBrowser,
}: BrowserCommandOptions): Promise<number> {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      profile: { type: "string" },
      "profile-dir": { type: "string" },
      "no-restore": { type: "boolean", default: false },
      local: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (parsed.values.help === true) {
    io.stdout(formatBrowserHelp(cmd));
    return 0;
  }

  const profile = typeof parsed.values.profile === "string" ? parsed.values.profile : undefined;
  const profileDir =
    typeof parsed.values["profile-dir"] === "string" ? parsed.values["profile-dir"] : undefined;
  const noRestore = parsed.values["no-restore"] === true;
  const localMode = local === true || parsed.values.local === true;

  const opts: LaunchDesktopBrowserOptions = {
    urls: parsed.positionals,
    profile,
    profileDir,
    noRestore,
    backendUrl: origin,
    bouncerIssuer: issuer,
    localMode,
    ...(store
      ? {
          // The browser and the CLI's own commands must meet on the same relay.
          localRelayUrl: resolveConfiguredLocalUrl(store.load(), origin),
          localRelay: {
            ensureReady: (request) =>
              registerTrustedLocalBrowser(store, request, { configDir: store.configDir }),
          },
        }
      : {}),
    resolveFromDir: import.meta.dirname,
    onDeviceLoginStarted(pending) {
      io.stderr(`Signing in to Loopin in your browser: ${pending.verificationUriComplete}`);
      io.stderr(
        `Code: ${pending.userCode}${pending.deviceFingerprint ? ` · Fingerprint: ${pending.deviceFingerprint}` : ""}`,
      );
    },
  };

  const running = await launchImpl(opts);
  io.stderr(`Loopin browser running (profile: ${running.profileDir})`);

  let closing = false;
  const onSignal = () => {
    if (closing) return;
    closing = true;
    void running.close();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    const code = await running.closed;
    return code ?? 0;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}
