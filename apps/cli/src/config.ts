import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { BouncerUser } from "@bouncer/client/device";
import type { TokenSession } from "@bouncer/client/token";
import {
  CliIdentitySchema,
  DEFAULT_BROWSISH_URL,
  DEFAULT_LOCAL_RELAY_URL,
  generateCliIdentity,
  isLoopbackOrigin,
  type CliIdentity,
} from "@loopin/protocol";
import { z } from "zod";
import {
  fileManifestCache,
  memoryManifestCache,
  type ManifestCacheStore,
} from "./manifest-cache";
import { CurrentTabRefSchema, fileSessions, memorySessions, writePrivateJson, type AgentSessions, type CurrentTabRef } from "./sessions";
export { CurrentTabRefSchema, type CurrentTabRef } from "./sessions";

export const DEFAULT_ORIGIN = "https://loopin.semistrict.com";
export const DEFAULT_BOUNCER_ISSUER = "https://bouncer.semistrict.com";
export { DEFAULT_BROWSISH_URL };

export interface CliDeviceSession {
  kind: "device";
  user: BouncerUser;
  accessToken: string;
  refreshToken: string;
  /** Access token expiry in epoch milliseconds. */
  expiresAt: number;
  /** Bouncer ML-DSA-65 signed device certificate (`bouncer-device-cert+jwt`). */
  deviceCert: string;
  /** Bouncer-derived stable `dev_...` ID for this CLI+keys. */
  deviceId: string;
  /** Certificate expiry in Unix seconds. */
  deviceCertExp: number;
  /** 80-bit JCS fingerprint matching Bouncer's approval & "Your devices" pages. */
  fingerprint: string;
  /** Additional Bouncer target app origins approved for RFC 8693 token exchange (e.g. Browsish). */
  delegatedResources?: string[];
}

export type CliSession = CliDeviceSession | TokenSession;

export function isCliDeviceSession(session: CliSession | null | undefined): session is CliDeviceSession {
  return Boolean(session && "kind" in session && session.kind === "device");
}

export const PairedBrowserSchema = z.object({
  browserPrefix: z.string().length(1),
  browserName: z.string().min(1),
  browserKeyId: z.string().min(40).max(64),
  browserKemPublicKey: z.string().min(100),
  browserSignPublicKey: z.string().min(100),
  fingerprint: z.string().min(1),
  pairedAt: z.number().int(),
});

export type PairedBrowser = z.infer<typeof PairedBrowserSchema>;

export type CliConnectionMode = "cloud" | "local";

export interface LoopinCliConfig {
  /** Explicit connection mode; when omitted, cloud is default (auto-detecting a running local relay if signed out). */
  mode?: CliConnectionMode;
  /** Loopback URL used in local mode (default `http://127.0.0.1:47821`). */
  localRelayUrl?: string;
  origin: string;
  issuer: string;
  browsishUrl?: string;
  session: CliSession | null;
  identity: CliIdentity | null;
  pairedBrowsers: Record<string, PairedBrowser>;
  currentTab: CurrentTabRef | null;
}

export interface ConfigStore {
  /** On-disk config directory (undefined for in-memory test stores). */
  readonly configDir?: string;
  agents: AgentSessions;
  manifest: ManifestCacheStore;
  load(): LoopinCliConfig;
  save(config: LoopinCliConfig): void;
  getOrCreateIdentity(): Promise<CliIdentity>;
}

export function defaultConfigPath(): string {
  if (process.env.LOOPIN_CONFIG_DIR) {
    return join(process.env.LOOPIN_CONFIG_DIR, "config.json");
  }
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && xdg.trim() ? xdg : join(homedir(), ".config");
  return join(base, "loopin", "config.json");
}

function emptyConfig(origin?: string, issuer?: string, browsishUrl?: string): LoopinCliConfig {
  return {
    origin: (origin || process.env.LOOPIN_ORIGIN || DEFAULT_ORIGIN).replace(/\/+$/, ""),
    issuer: (issuer || process.env.BOUNCER_ISSUER || DEFAULT_BOUNCER_ISSUER).replace(/\/+$/, ""),
    browsishUrl: (browsishUrl || process.env.BROWSISH_URL || DEFAULT_BROWSISH_URL).replace(/\/+$/, ""),
    session: null,
    identity: null,
    pairedBrowsers: {},
    currentTab: null,
  };
}

export function createFileConfigStore(configPath = defaultConfigPath()): ConfigStore {
  const load = (): LoopinCliConfig => {
    if (!existsSync(configPath)) {
      return emptyConfig();
    }
    try {
      const raw = JSON.parse(readFileSync(configPath, "utf8")) as Partial<LoopinCliConfig>;
      const parsedIdentity = CliIdentitySchema.safeParse(raw.identity);
      const pairedBrowsers: Record<string, PairedBrowser> = {};
      if (raw.pairedBrowsers && typeof raw.pairedBrowsers === "object") {
        for (const [prefix, val] of Object.entries(raw.pairedBrowsers)) {
          const parsed = PairedBrowserSchema.safeParse(val);
          if (parsed.success) {
            pairedBrowsers[prefix] = parsed.data;
          }
        }
      }
      const parsedCurrentTab = CurrentTabRefSchema.safeParse(raw.currentTab);
      const mode: CliConnectionMode | undefined =
        raw.mode === "local" || raw.mode === "cloud" ? raw.mode : undefined;
      const localRelayUrl =
        typeof raw.localRelayUrl === "string" && isLoopbackOrigin(raw.localRelayUrl.replace(/\/+$/, ""))
          ? raw.localRelayUrl.replace(/\/+$/, "")
          : undefined;
      return {
        ...(mode ? { mode } : {}),
        ...(localRelayUrl ? { localRelayUrl } : {}),
        origin: (
          typeof raw.origin === "string" && raw.origin.trim()
            ? raw.origin
            : process.env.LOOPIN_ORIGIN || DEFAULT_ORIGIN
        ).replace(/\/+$/, ""),
        issuer: (
          typeof raw.issuer === "string" && raw.issuer.trim()
            ? raw.issuer
            : process.env.BOUNCER_ISSUER || DEFAULT_BOUNCER_ISSUER
        ).replace(/\/+$/, ""),
        browsishUrl: (
          typeof raw.browsishUrl === "string" && raw.browsishUrl.trim()
            ? raw.browsishUrl
            : process.env.BROWSISH_URL || DEFAULT_BROWSISH_URL
        ).replace(/\/+$/, ""),
        session: raw.session ?? null,
        identity: parsedIdentity.success ? parsedIdentity.data : null,
        pairedBrowsers,
        currentTab: parsedCurrentTab.success ? parsedCurrentTab.data : null,
      };
    } catch {
      return emptyConfig();
    }
  };

  const save = (config: LoopinCliConfig): void => {
    writePrivateJson(configPath, config);
  };

  const getOrCreateIdentity = async (): Promise<CliIdentity> => {
    const cfg = load();
    if (cfg.identity) return cfg.identity;
    const identity = await generateCliIdentity();
    save({ ...cfg, identity });
    return identity;
  };

  const configDir = dirname(configPath);
  return {
    configDir,
    load,
    save,
    getOrCreateIdentity,
    agents: fileSessions(join(configDir, "sessions")),
    manifest: fileManifestCache(join(configDir, "manifest.json")),
  };
}

/** The local relay this CLI uses: a loopback `--origin`, or else the one `loopin local enable` chose. */
export function resolveConfiguredLocalUrl(cfg: LoopinCliConfig, originOverride?: string): string {
  if (originOverride && isLoopbackOrigin(originOverride)) return originOverride;
  return (cfg.localRelayUrl || DEFAULT_LOCAL_RELAY_URL).replace(/\/+$/, "");
}

export function createMemoryConfigStore(initial?: Partial<LoopinCliConfig>): ConfigStore {
  let state: LoopinCliConfig = {
    ...emptyConfig(initial?.origin, initial?.issuer, initial?.browsishUrl),
    ...initial,
    pairedBrowsers: { ...(initial?.pairedBrowsers ?? {}) },
  };
  return {
    agents: memorySessions(),
    manifest: memoryManifestCache(),
    load: () => ({
      ...state,
      pairedBrowsers: { ...state.pairedBrowsers },
      currentTab: state.currentTab ? { ...state.currentTab } : null,
    }),
    save: (next) => {
      state = {
        ...next,
        pairedBrowsers: { ...next.pairedBrowsers },
        currentTab: next.currentTab ? { ...next.currentTab } : null,
      };
    },
    getOrCreateIdentity: async () => {
      if (state.identity) return state.identity;
      const identity = await generateCliIdentity();
      state = { ...state, identity };
      return identity;
    },
  };
}
