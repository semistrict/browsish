/**
 * Persisted local relay state (`local-relay.json`, mode 0600), daemon auto-start,
 * Chrome Native Messaging manifest installation, and trusted local browser auto-pairing.
 */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  DEFAULT_LOCAL_RELAY_PORT,
  NATIVE_HOST_NAME,
  derivePreferredBrowserPrefix,
  formatKeyFingerprint,
  isLoopbackOrigin,
  type LocalBridgeInitRequest,
  type LocalBridgeInitResponse,
} from "@loopin/protocol";
import { z } from "zod";
import { defaultConfigPath, type ConfigStore, type PairedBrowser } from "./config";
import { writePrivateJson } from "./sessions";

/** Published loopin Chrome extension ID (derived from manifest.json's `key`). */
export const PUBLISHED_CHROME_EXTENSION_ID = "bckkdkglbcghhkppcpdigcpgjccdggig";

export const LocalRelayStateSchema = z.object({
  pid: z.number().int().positive(),
  port: z.number().int().min(1).max(65535),
  /** The port it was started for, which is not `port` when another service held the default one. */
  requestedPort: z.number().int().min(1).max(65535).optional(),
  origin: z.string().refine(isLoopbackOrigin, "Expected loopback HTTP origin"),
  token: z.string().min(16),
  startedAt: z.number().int(),
});

export type LocalRelayState = z.infer<typeof LocalRelayStateSchema>;

export function localRelayStatePath(configDir = dirname(defaultConfigPath())): string {
  return join(configDir, "local-relay.json");
}

export function readLocalRelayState(configDir = dirname(defaultConfigPath())): LocalRelayState | null {
  const path = localRelayStatePath(configDir);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    const parsed = LocalRelayStateSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function writeLocalRelayState(state: LocalRelayState, configDir = dirname(defaultConfigPath())): void {
  writePrivateJson(localRelayStatePath(configDir), state);
}

export function removeLocalRelayState(
  expectedPid?: number,
  configDir = dirname(defaultConfigPath()),
): void {
  const path = localRelayStatePath(configDir);
  if (!existsSync(path)) return;
  if (expectedPid !== undefined) {
    const current = readLocalRelayState(configDir);
    if (current && current.pid !== expectedPid) return;
  }
  try {
    rmSync(path, { force: true });
  } catch {
    // ignore
  }
}

export interface LocalRelayHealth {
  ok: boolean;
  port: number;
  origin: string;
  peers: number;
}

export async function probeLocalRelay(
  state: LocalRelayState,
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
  timeoutMs = 1_200,
): Promise<LocalRelayHealth | null> {
  try {
    const res = await fetchImpl(`${state.origin}/health`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      ok?: unknown;
      service?: unknown;
      port?: unknown;
      origin?: unknown;
      peers?: unknown;
    };
    if (body.ok !== true || body.service !== "loopin-local-relay") return null;
    return {
      ok: true,
      port: typeof body.port === "number" ? body.port : state.port,
      origin: typeof body.origin === "string" ? body.origin : state.origin,
      peers: typeof body.peers === "number" ? body.peers : 0,
    };
  } catch {
    return null;
  }
}

/**
 * Resolves how to re-invoke this CLI executable (works for both `node dist/cli.js` and a Node SEA
 * standalone executable such as `Loopin.app/Contents/Helpers/loopin`).
 */
export function resolveSelfSpawnSpec(
  argv: readonly string[] = process.argv,
  execPath: string = process.execPath,
): { command: string; prefixArgs: string[] } {
  const script = argv[1];
  // In a Node SEA binary, argv[1] is either undefined, matches execPath, or is a CLI subcommand
  // rather than an existing .js/.mjs/.cjs/.ts file on disk.
  if (script && /\.(?:m?js|cjs|ts)$/i.test(script) && existsSync(script)) {
    return { command: execPath, prefixArgs: [resolve(script)] };
  }
  return { command: execPath, prefixArgs: [] };
}

/**
 * Returns the running relay that serves `options.port`, starting one if there is none. Without a
 * port, any running relay will do.
 */
export async function ensureLocalRelayDaemon(options: {
  configDir?: string;
  port?: number;
  fetchImpl?: typeof fetch;
  spawnDaemon?: (port: number, configDir: string) => void;
  timeoutMs?: number;
} = {}): Promise<LocalRelayState> {
  const configDir = options.configDir ?? dirname(defaultConfigPath());
  const requestedPort = options.port ?? DEFAULT_LOCAL_RELAY_PORT;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);

  const findRunning = async (timeoutMs?: number): Promise<LocalRelayState | null> => {
    const state = readLocalRelayState(configDir);
    if (!state) return null;
    const serves =
      options.port === undefined || state.port === requestedPort || state.requestedPort === requestedPort;
    return serves && (await probeLocalRelay(state, fetchImpl, timeoutMs)) ? state : null;
  };

  const existing = await findRunning();
  if (existing) return existing;

  if (options.spawnDaemon) {
    options.spawnDaemon(requestedPort, configDir);
  } else {
    const { command, prefixArgs } = resolveSelfSpawnSpec();
    const args = [...prefixArgs, "local", "relay", "--daemon", "--port", String(requestedPort)];
    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, LOOPIN_CONFIG_DIR: configDir },
    });
    child.on("error", () => {});
    child.unref();
  }

  const deadline = Date.now() + (options.timeoutMs ?? 5_000);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    const started = await findRunning(500);
    if (started) return started;
  }

  throw new Error(
    `Timed out waiting for the local loopin relay to start on 127.0.0.1:${requestedPort}. Run 'loopin local relay' to inspect errors.`,
  );
}

export async function stopLocalRelayDaemon(
  configDir = dirname(defaultConfigPath()),
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<boolean> {
  const state = readLocalRelayState(configDir);
  if (!state) return false;
  const health = await probeLocalRelay(state, fetchImpl);
  if (!health) {
    removeLocalRelayState(state.pid, configDir);
    return false;
  }
  try {
    process.kill(state.pid, "SIGTERM");
  } catch {
    removeLocalRelayState(state.pid, configDir);
    return false;
  }
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 80));
    if (!(await probeLocalRelay(state, fetchImpl, 300))) {
      removeLocalRelayState(state.pid, configDir);
      return true;
    }
  }
  removeLocalRelayState(state.pid, configDir);
  return true;
}

/**
 * Trusted local bridge initialization (used by Loopin.app and Chrome Native Messaging):
 * ensures the local relay is running, ensures the local CLI has a PQ identity, records the
 * browser's public keys in `pairedBrowsers`, and returns the relay origin, WS token, and CLI
 * public signing key so full post-quantum E2EE works with zero manual pairing.
 */
export async function registerTrustedLocalBrowser(
  store: ConfigStore,
  request: LocalBridgeInitRequest,
  options: {
    configDir?: string;
    ensureDaemon?: (port?: number) => Promise<LocalRelayState>;
  } = {},
): Promise<LocalBridgeInitResponse> {
  const relayState = options.ensureDaemon
    ? await options.ensureDaemon(request.port)
    : await ensureLocalRelayDaemon({ configDir: options.configDir, port: request.port });

  const identity = await store.getOrCreateIdentity();
  const browserPrefix = request.preferredPrefix ?? derivePreferredBrowserPrefix(request.browserId);
  const browserFingerprint = await formatKeyFingerprint(request.browserKeyId);
  const cliFingerprint = await formatKeyFingerprint(identity.keyId);

  const paired: PairedBrowser = {
    browserPrefix,
    browserName: request.browserName,
    browserKeyId: request.browserKeyId,
    browserKemPublicKey: request.browserKemPublicKey,
    browserSignPublicKey: request.browserSignPublicKey,
    fingerprint: browserFingerprint,
    pairedAt: Date.now(),
  };

  const cfg = store.load();
  cfg.pairedBrowsers[browserPrefix] = paired;
  store.save(cfg);

  return {
    origin: relayState.origin,
    wsToken: relayState.token,
    cliClient: {
      keyId: identity.keyId,
      signPublicKey: identity.signPublicKey,
      name: (hostname() || "loopin-cli").slice(0, 128),
      fingerprint: cliFingerprint,
    },
  };
}

/** Directories where Chromium-based browsers look for Native Messaging host manifests. */
export function nativeMessagingManifestDirs(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string[] {
  if (platform === "darwin") {
    const appSupport = join(home, "Library", "Application Support");
    const candidates = [
      join(appSupport, "Google", "Chrome", "NativeMessagingHosts"),
      join(appSupport, "Google", "Chrome Beta", "NativeMessagingHosts"),
      join(appSupport, "Google", "Chrome Canary", "NativeMessagingHosts"),
      join(appSupport, "Chromium", "NativeMessagingHosts"),
      join(appSupport, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts"),
      join(appSupport, "Microsoft Edge", "NativeMessagingHosts"),
      join(appSupport, "Arc", "User Data", "NativeMessagingHosts"),
    ];
    // Always include standard Chrome dir, plus any other installed Chromium browser dirs.
    return candidates.filter((dir, idx) => idx === 0 || existsSync(dirname(dir)));
  }
  if (platform === "linux") {
    const config = process.env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
    const candidates = [
      join(config, "google-chrome", "NativeMessagingHosts"),
      join(config, "chromium", "NativeMessagingHosts"),
      join(config, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts"),
    ];
    return candidates.filter((dir, idx) => idx === 0 || existsSync(dirname(dir)));
  }
  return [];
}

/**
 * Installs Chrome Native Messaging host manifest(s) (`com.semistrict.loopin.json`) pointing to a
 * small launcher script that invokes `loopin local native-host`, allowing Chrome to auto-start
 * the local relay whenever local mode is enabled.
 */
export function installNativeMessagingHost(options: {
  configDir?: string;
  extensionIds?: readonly string[];
  platform?: NodeJS.Platform;
  home?: string;
} = {}): { launcherPath: string; manifestPaths: string[] } {
  const configDir = options.configDir ?? dirname(defaultConfigPath());
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const extensionIds = options.extensionIds?.length
    ? [...options.extensionIds]
    : [PUBLISHED_CHROME_EXTENSION_ID];

  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const launcherPath = join(configDir, "native-host.sh");
  const { command, prefixArgs } = resolveSelfSpawnSpec();
  const quoteSh = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  const execLine = [command, ...prefixArgs, "local", "native-host"].map(quoteSh).join(" ");
  const script = `#!/bin/sh\nexport LOOPIN_CONFIG_DIR=${quoteSh(configDir)}\nexec ${execLine}\n`;
  writeFileSync(launcherPath, script, { mode: 0o700 });
  chmodSync(launcherPath, 0o700);

  const manifest = {
    name: NATIVE_HOST_NAME,
    description: "loopin local relay host (same-machine browser automation without Cloudflare)",
    path: launcherPath,
    type: "stdio",
    allowed_origins: extensionIds.map((id) => `chrome-extension://${id}/`),
  };
  const manifestBody = `${JSON.stringify(manifest, null, 2)}\n`;

  const dirs = nativeMessagingManifestDirs(platform, home);
  const manifestPaths: string[] = [];
  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${NATIVE_HOST_NAME}.json`);
    writeFileSync(file, manifestBody, "utf8");
    manifestPaths.push(file);
  }

  return { launcherPath, manifestPaths };
}
