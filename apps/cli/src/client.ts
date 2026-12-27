import { hostname } from "node:os";
import {
  BouncerDeviceClient,
  BouncerError,
  deviceKeysFingerprint,
  mlDsaDeviceProofSigner,
  type BouncerAuthResult,
} from "@bouncer/client/device";
import { BouncerTokenClient } from "@bouncer/client/token";
import {
  ACCESS_WAIT_DEFAULT_SEC,
  ACCESS_WAIT_SLICE_MS,
  DEFAULT_BROWSISH_URL,
  EncryptedRpcResponseSchema,
  RelayPeersResponseSchema,
  RelaySendResponseSchema,
  base64UrlDecode,
  buildCliDeviceKeys,
  explainInvalidCommand,
  delegationResourcesFor,
  formatTabShareId,
  hasDelegatedResource,
  invalidTabCommand,
  isOnHosts,
  selectBrowser,
  siteHostsFor,
  collectBrowserInventory,
  sharedOnlyInventory,
  type TabCommandResult,
  type TabGrant,
  type TabOpenedResult,
  type BrowserActionCommand,
  type BrowserOpenTabCommand,
  type BrowserRevokeSiteCommand,
  type BrowserStopSiteCommand,
  type ConnectedBrowser,
  extractCertifiedBrowserPeer,
  formatKeyFingerprint,
  localRelayPortFromUrl,
  openPairAckEnvelope,
  openRpcResponseEnvelope,
  outdatedAgentError,
  parsePairingToken,
  parseTabShareId,
  sealPairHelloEnvelope,
  sealRpcRequestEnvelope,
  type CommandError,
  type EncryptedEnvelope,
  type EncryptedRpcRequest,
  type EncryptedRpcResponse,
  type EncryptedTabInfo,
  type RelayPeerInfo,
  type RelaySendResponse,
  type TabCommand,
} from "@loopin/protocol";
import type { CommandOutcome } from "@loopin/mcp-tools";
import {
  BROWSISH_SHARES_ALL,
  BrowsishBrowserBridge,
  pickBrowsishPrefix,
  type BrowsishMcpToolResult,
} from "./browsish-browser";
import {
  isCliDeviceSession,
  resolveConfiguredLocalUrl,
  type CliDeviceSession,
  type CliSession,
  type ConfigStore,
  type PairedBrowser,
} from "./config";
import {
  ensureLocalRelayDaemon,
  probeLocalRelay,
  readLocalRelayState,
} from "./local-state";
import { agentName, type CurrentTabRef } from "./sessions";

/** The browsers a command can go to. An embedded Browsish agent that is also on the relay counts once. */
function browserCandidates(
  relayBrowsers: ReadonlyMap<string, ResolvedBrowserPeer>,
  browsish: { browser: ConnectedBrowser } | null,
): ConnectedBrowser[] {
  return [
    ...Array.from(relayBrowsers.values())
      .filter((b) => !browsish || b.browserName !== "Browsish")
      .map(({ browserPrefix, browserName, evaluationApi }) => ({ browserPrefix, browserName, evaluationApi })),
    ...(browsish ? [browsish.browser] : []),
  ];
}

function browserCommandError(command: BrowserActionCommand, response: EncryptedRpcResponse): CommandError {
  if (response.type === "browser:command:error") return response.error;
  // Agents that predate a browser command decode it as an invalid tab command.
  if (response.type === "tab:command:error") return explainInvalidCommand(command, response.error);
  return { code: "EXECUTION_FAILED", message: `Unexpected response to ${command.type}.` };
}

const SESSION_REFRESH_MARGIN_MS = 60_000;
const CERT_REFRESH_MARGIN_MS = 60 * 60_000;
const ACCESS_FALLBACK_POLL_MS = 750;
const ACCESS_OFFLINE_RETRY_LIMIT = 5;

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export const NO_ENCRYPTED_BROWSER =
  "No certified or paired browser is connected. Sign in to the Chrome extension or Loopin Browser and run 'loopin login' with the same account.";

export const NO_LOCAL_BROWSER =
  "No local browser is connected on 127.0.0.1 (local mode only works for agents on the same computer as the browser). If you are on a different computer, ask the user to open the loopin popup and click 'Another computer' (to sign in with Bouncer — their shared tabs stay shared), then run 'loopin login' here and use the new link. Otherwise open the loopin popup, choose 'Use locally (same machine)', and paste the shared tab link.";

export interface ListedTab extends EncryptedTabInfo {
  browserSessionId?: string;
  browserKeyId: string;
  index: number;
  browserPrefix: string;
  browserName: string;
}

export interface ResolvedBrowserPeer extends ConnectedBrowser {
  authMode: "bouncer-cert" | "manual-pair";
  browserKeyId: string;
  browserKemPublicKey: string;
  browserSignPublicKey: string;
  fingerprint: string;
  browserDeviceId?: string;
  certExp?: number;
}

export interface TabsListOutcome {
  onlinePeers: RelayPeerInfo[];
  onlinePairedBrowsers: number;
  unpairedOnlinePrefixes: string[];
  currentShareId: string | null;
  tabs: ListedTab[];
}

export type ExecuteCommandOutcome =
  | {
      ok: true;
      browserPrefix: string;
      tabId: number;
      shareId: string;
      result: TabCommandResult | TabOpenedResult;
    }
  | {
      ok: false;
      error: CommandError;
    };

export interface LoopinRelayClientOptions {
  store: ConfigStore;
  agent?: string;
  origin?: string;
  issuer?: string;
  browsishUrl?: string;
  /** Force local (same-machine) mode (`true`) or cloud mode (`false`). */
  local?: boolean;
  /** Explicit local relay bearer token (primarily for in-memory tests). */
  localToken?: string;
  /** Custom local relay starter (defaults to spawning/probing the local daemon). */
  ensureLocalRelay?: (port?: number) => Promise<{ origin: string; token: string }>;
  fetchImpl?: typeof fetch;
}

function authResultToCliDeviceSession(
  result: BouncerAuthResult,
  delegatedResources?: readonly string[],
): CliDeviceSession {
  if (!result.deviceCert || !result.device || !result.refreshToken) {
    throw new Error("Bouncer response missing device certificate or refresh token");
  }
  return {
    kind: "device",
    user: result.user,
    accessToken: result.accessToken,
    refreshToken: result.refreshToken,
    expiresAt: Date.now() + result.expiresIn * 1000,
    deviceCert: result.deviceCert,
    deviceId: result.device.deviceId,
    deviceCertExp: result.device.exp,
    fingerprint: result.device.fingerprint,
    ...(delegatedResources && delegatedResources.length > 0
      ? { delegatedResources: [...delegatedResources] }
      : {}),
  };
}

/** What `LOOPIN_LOCAL` asks for, or undefined when it leaves the choice to the saved mode. */
export function localModeFromEnv(env: Record<string, string | undefined>): boolean | undefined {
  const value = env.LOOPIN_LOCAL?.trim().toLowerCase();
  if (value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  return undefined;
}

export class LoopinRelayClient {
  private readonly store: ConfigStore;
  readonly agent?: string;
  private readonly originOverride?: string;
  private readonly issuerOverride?: string;
  private readonly browsishUrlOverride?: string;
  private readonly localOverride?: boolean;
  private readonly localTokenOverride?: string;
  private readonly ensureLocalRelayOverride?: (port?: number) => Promise<{ origin: string; token: string }>;
  private readonly fetchImpl: typeof fetch;
  private cachedDeviceBouncer: BouncerDeviceClient | null = null;
  private cachedDeviceBouncerKey = "";
  private resolvedLocal: { origin: string; token: string } | null = null;
  private readonly cachedBrowsishTokens = new Map<string, { accessToken: string; expiresAt: number }>();
  private cachedBrowsishBridge: BrowsishBrowserBridge | null = null;
  private cachedOnlineBrowsers: {
    expiresAt: number;
    value: {
      onlinePeers: RelayPeerInfo[];
      browsers: Map<string, ResolvedBrowserPeer>;
      unpairedOnlinePrefixes: string[];
    };
  } | null = null;

  constructor(options: LoopinRelayClientOptions) {
    this.store = options.store;
    this.agent = options.agent === undefined ? undefined : agentName(options.agent);
    this.originOverride = options.origin?.replace(/\/+$/, "");
    this.issuerOverride = options.issuer?.replace(/\/+$/, "");
    this.browsishUrlOverride = options.browsishUrl?.replace(/\/+$/, "");
    this.localOverride = options.local;
    this.localTokenOverride = options.localToken;
    this.ensureLocalRelayOverride = options.ensureLocalRelay;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  isLocalMode(): boolean {
    if (this.localOverride !== undefined) return this.localOverride;
    return localModeFromEnv(process.env) ?? this.store.load().mode === "local";
  }

  getLocalRelayUrl(): string {
    return resolveConfiguredLocalUrl(this.store.load(), this.originOverride);
  }

  getOrigin(): string {
    if (this.resolvedLocal) return this.resolvedLocal.origin;
    if (this.isLocalMode()) return this.getLocalRelayUrl();
    return this.originOverride ?? this.store.load().origin;
  }

  /** Where the account lives, which local mode does not change: signing in there is for the cloud. */
  private getAccountOrigin(): string {
    return this.originOverride ?? this.store.load().origin;
  }

  getIssuer(): string {
    return this.issuerOverride ?? this.store.load().issuer;
  }

  getBrowsishOrigin(): string {
    return (
      this.browsishUrlOverride ??
      this.store.load().browsishUrl ??
      process.env.BROWSISH_URL ??
      DEFAULT_BROWSISH_URL
    ).replace(/\/+$/, "");
  }

  hasBrowsishAccess(): boolean {
    if (this.isLocalMode() || this.resolvedLocal) return false;
    const session = this.store.load().session;
    return isCliDeviceSession(session) && hasDelegatedResource(session.delegatedResources, this.getBrowsishOrigin());
  }

  async getBrowsishAccessToken(
    options: { resource?: string; forceRefresh?: boolean } = {},
  ): Promise<string | null> {
    const origin = this.getBrowsishOrigin();
    const resource = (options.resource ?? origin).replace(/\/+$/, "");
    const cached = this.cachedBrowsishTokens.get(resource);
    if (!options.forceRefresh && cached && cached.expiresAt - Date.now() > SESSION_REFRESH_MARGIN_MS) {
      return cached.accessToken;
    }
    const session = await this.ensureValidSession(false);
    if (!isCliDeviceSession(session) || !hasDelegatedResource(session.delegatedResources, origin)) {
      this.cachedBrowsishTokens.delete(resource);
      return null;
    }
    try {
      const exchanged = await this.deviceBouncer().exchangeForApp({
        refreshToken: session.refreshToken,
        resource,
      });
      this.cachedBrowsishTokens.set(resource, {
        accessToken: exchanged.accessToken,
        expiresAt: Date.now() + exchanged.expiresIn * 1000,
      });
      return exchanged.accessToken;
    } catch (err) {
      this.cachedBrowsishTokens.delete(resource);
      if (err instanceof BouncerError && err.status !== undefined && err.status < 500) {
        return null;
      }
      throw err;
    }
  }

  async browsishFetch(
    path: string,
    init: RequestInit & { resource?: string } = {},
  ): Promise<Response> {
    const { resource, ...fetchInit } = init;
    const targetResource = resource ?? this.getBrowsishOrigin();
    const token = await this.getBrowsishAccessToken({ resource: targetResource });
    if (!token) {
      throw new Error(
        "Browsish access is not authorized on this login. Run 'loopin login' to enable single sign-on with Browsish.",
      );
    }
    const run = (bearer: string) => {
      const headers = new Headers(fetchInit.headers);
      headers.set("Authorization", `Bearer ${bearer}`);
      return this.fetchImpl(`${this.getBrowsishOrigin()}${path}`, {
        ...fetchInit,
        headers,
      });
    };
    const first = await run(token);
    if (first.status !== 401) return first;
    const refreshed = await this.getBrowsishAccessToken({
      resource: targetResource,
      forceRefresh: true,
    });
    if (!refreshed) return first;
    return run(refreshed);
  }

  private browsishBridge(): BrowsishBrowserBridge {
    if (!this.cachedBrowsishBridge) {
      this.cachedBrowsishBridge = new BrowsishBrowserBridge((body) =>
        this.browsishFetch("/mcp", {
          method: "POST",
          resource: `${this.getBrowsishOrigin()}/mcp`,
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body,
        }),
      );
    }
    return this.cachedBrowsishBridge;
  }

  callBrowsishMcpTool(name: string, args: Record<string, unknown> = {}): Promise<BrowsishMcpToolResult> {
    return this.browsishBridge().callTool(name, args);
  }

  private async resolveBrowsishEntry(
    relayBrowsers: ReadonlyMap<string, ResolvedBrowserPeer>,
  ): Promise<{ prefix: string; browser: ConnectedBrowser; instanceId: string } | null> {
    if (!this.hasBrowsishAccess()) return null;
    const prefix = pickBrowsishPrefix(new Set(relayBrowsers.keys()));
    try {
      const { browser, status } = await this.browsishBridge().describeConnectedBrowser(prefix);
      return { prefix, browser, instanceId: status.browser.instanceId };
    } catch {
      return null;
    }
  }

  isAdmin(): boolean {
    if (this.isLocalMode()) return false;
    return Boolean(this.store.load().session?.user?.isAdmin);
  }

  getAuthMode(): "bouncer-cert" | "session-token" | "local" | "none" {
    if (this.isLocalMode() || this.resolvedLocal) return "local";
    const session = this.store.load().session;
    if (!session) return "none";
    return isCliDeviceSession(session) ? "bouncer-cert" : "session-token";
  }

  private async resolveLocalEndpoint(): Promise<{ origin: string; token: string }> {
    if (this.localTokenOverride && this.originOverride) {
      this.resolvedLocal = { origin: this.originOverride, token: this.localTokenOverride };
      return this.resolvedLocal;
    }
    const desiredUrl = this.getLocalRelayUrl();
    const desiredPort = localRelayPortFromUrl(desiredUrl);
    if (this.ensureLocalRelayOverride) {
      this.resolvedLocal = await this.ensureLocalRelayOverride(desiredPort);
      return this.resolvedLocal;
    }
    if (!this.store.configDir) {
      throw new Error("Local relay requires a file-backed config directory or explicit localToken.");
    }
    const state = await ensureLocalRelayDaemon({
      configDir: this.store.configDir,
      port: desiredPort,
      fetchImpl: this.fetchImpl,
    });
    this.resolvedLocal = { origin: state.origin, token: state.token };
    return this.resolvedLocal;
  }

  /**
   * Resolves the active relay transport (local loopback or cloud Bouncer).
   * If neither cloud nor local mode is explicitly forced and the user is not signed in to cloud,
   * automatically detects a running local relay daemon on this machine.
   */
  private async resolveRelayTransport(): Promise<
    { kind: "local"; origin: string; bearer: string } | { kind: "cloud"; origin: string; bearer: string; session: CliSession }
  > {
    if (this.isLocalMode()) {
      const local = await this.resolveLocalEndpoint();
      return { kind: "local", origin: local.origin, bearer: local.token };
    }

    const cfg = this.store.load();
    if (
      this.localOverride !== false &&
      !this.originOverride &&
      cfg.mode !== "cloud" &&
      !cfg.session &&
      this.store.configDir
    ) {
      const existing = readLocalRelayState(this.store.configDir);
      if (existing && (await probeLocalRelay(existing, this.fetchImpl))) {
        this.resolvedLocal = { origin: existing.origin, token: existing.token };
        return { kind: "local", origin: existing.origin, bearer: existing.token };
      }
    }

    const session = await this.ensureValidSession();
    return { kind: "cloud", origin: this.getOrigin(), bearer: this.bearerFor(session), session };
  }

  private noBrowserMessage(): string {
    return this.isLocalMode() || this.resolvedLocal ? NO_LOCAL_BROWSER : NO_ENCRYPTED_BROWSER;
  }

  getManifestCache() {
    return this.store.manifest;
  }

  publicFetch(path: string, init: RequestInit = {}): Promise<Response> {
    return this.fetchImpl(`${this.getOrigin()}${path}`, init);
  }

  async authorizedFetch(path: string, init: RequestInit = {}): Promise<Response> {
    const session = await this.ensureValidSession();
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.bearerFor(session)}`);
    return this.fetchImpl(`${this.getOrigin()}${path}`, {
      ...init,
      headers,
    });
  }

  private deviceBouncer(): BouncerDeviceClient {
    const key = `${this.getAccountOrigin()}|${this.getIssuer()}`;
    if (!this.cachedDeviceBouncer || this.cachedDeviceBouncerKey !== key) {
      this.cachedDeviceBouncer = new BouncerDeviceClient({
        clientId: this.getAccountOrigin(),
        issuer: this.getIssuer(),
        fetch: this.fetchImpl,
      });
      this.cachedDeviceBouncerKey = key;
    }
    return this.cachedDeviceBouncer;
  }

  private legacyTokenBouncer(): BouncerTokenClient {
    return new BouncerTokenClient({
      appOrigin: this.getAccountOrigin(),
      fetch: this.fetchImpl,
    });
  }

  async login(
    onDeviceCode: (info: {
      userCode: string;
      verificationUriComplete: string;
      deviceFingerprint: string;
    }) => void,
    cliName?: string,
  ): Promise<CliDeviceSession> {
    const identity = await this.store.getOrCreateIdentity();
    const deviceKeys = buildCliDeviceKeys(identity);
    const label = (cliName?.trim() || hostname() || "loopin-cli").slice(0, 128);
    const bouncer = this.deviceBouncer();

    const additionalResources = delegationResourcesFor(this.getAccountOrigin(), this.getBrowsishOrigin());
    const start = await bouncer.startDeviceLogin({
      deviceName: label,
      deviceKeys,
      signDeviceProof: mlDsaDeviceProofSigner("ML-DSA-87", base64UrlDecode(identity.signSecretKey)),
      ...(additionalResources.length > 0 ? { additionalResources } : {}),
    });
    const deviceFingerprint = start.device_fingerprint ?? (await deviceKeysFingerprint(deviceKeys));

    onDeviceCode({
      userCode: start.user_code,
      verificationUriComplete: start.verification_uri_complete,
      deviceFingerprint,
    });

    const auth = await bouncer.pollDeviceLogin({
      deviceCode: start.device_code,
      intervalSec: start.interval,
      deviceKeys,
    });
    const session = authResultToCliDeviceSession(auth, additionalResources);
    const cfg = this.store.load();
    this.store.save({
      ...cfg,
      mode: "cloud",
      origin: this.originOverride ?? cfg.origin,
      issuer: this.getIssuer(),
      browsishUrl: this.getBrowsishOrigin(),
      session,
    });
    this.cachedBrowsishTokens.clear();
    return session;
  }

  async logout(): Promise<void> {
    const cfg = this.store.load();
    if (cfg.session) {
      try {
        if (isCliDeviceSession(cfg.session)) {
          await this.deviceBouncer().revoke(cfg.session.refreshToken);
        } else {
          await this.legacyTokenBouncer().logout(cfg.session.token);
        }
      } catch {
        // Best-effort remote revocation
      }
    }
    this.cachedBrowsishTokens.clear();
    this.store.save({ ...cfg, session: null });
  }

  async ensureValidSession(forceRefresh = false): Promise<CliSession> {
    const cfg = this.store.load();
    const session = cfg.session;
    if (!session) {
      throw new Error("Not signed in. Run 'loopin login' first.");
    }

    if (isCliDeviceSession(session)) {
      const accessFresh = session.expiresAt - Date.now() > SESSION_REFRESH_MARGIN_MS;
      const certFresh = session.deviceCertExp * 1000 - Date.now() > CERT_REFRESH_MARGIN_MS;
      if (!forceRefresh && accessFresh && certFresh) {
        return session;
      }

      try {
        const identity = await this.store.getOrCreateIdentity();
        const deviceKeys = buildCliDeviceKeys(identity);
        const refreshed = await this.deviceBouncer().refresh({
          refreshToken: session.refreshToken,
          deviceKeys,
        });
        const nextSession = authResultToCliDeviceSession(refreshed, session.delegatedResources);
        this.store.save({ ...cfg, session: nextSession });
        return nextSession;
      } catch (err) {
        if (err instanceof BouncerError && err.status !== undefined && err.status < 500) {
          this.cachedBrowsishTokens.clear();
    this.store.save({ ...cfg, session: null });
          throw new Error("Your loopin device session expired or was revoked. Run 'loopin login' again.");
        }
        throw err;
      }
    }

    // Legacy pre-0.6.0 TokenSession
    if (!forceRefresh && session.refreshAt * 1000 - Date.now() > SESSION_REFRESH_MARGIN_MS) {
      return session;
    }
    try {
      const refreshed = await this.legacyTokenBouncer().refresh(session.token);
      this.store.save({ ...cfg, session: refreshed });
      return refreshed;
    } catch (err) {
      if (err instanceof BouncerError && err.status !== undefined && err.status < 500) {
        this.cachedBrowsishTokens.clear();
    this.store.save({ ...cfg, session: null });
        throw new Error("Your loopin session expired. Run 'loopin login' again.");
      }
      throw err;
    }
  }

  private bearerFor(session: CliSession): string {
    return isCliDeviceSession(session) ? session.accessToken : session.token;
  }

  async listOnlinePeers(): Promise<RelayPeerInfo[]> {
    const transport = await this.resolveRelayTransport();
    const fetchPeers = async (forceRefresh: boolean) => {
      if (transport.kind === "local") {
        return this.fetchImpl(`${transport.origin}/relay/peers`, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${transport.bearer}`,
          },
        });
      }
      const session = forceRefresh ? await this.ensureValidSession(true) : transport.session;
      return this.fetchImpl(`${transport.origin}/relay/peers`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.bearerFor(session)}`,
        },
      });
    };
    let res = await fetchPeers(false);
    if (res.status === 401 && transport.kind === "cloud") {
      res = await fetchPeers(true);
    }
    if (res.status === 401) {
      throw new Error(
        transport.kind === "local"
          ? "Local relay rejected auth token. Try 'loopin local stop' and retry."
          : "Session rejected by relay. Run 'loopin login' again.",
      );
    }
    if (!res.ok) {
      throw new Error(`Relay /relay/peers failed with HTTP ${res.status}`);
    }
    const parsed = RelayPeersResponseSchema.parse(await res.json());
    return parsed.peers;
  }

  /**
   * Resolves all online browsers usable by this CLI:
   * 1. Zero-pairing Bouncer-certified browsers (cloud mode only, verifying `peer.deviceCert`),
   * 2. Manually or locally paired browsers (PQ E2EE keys).
   */
  async resolveOnlineBrowsers(options: { useCache?: boolean } = {}): Promise<{
    onlinePeers: RelayPeerInfo[];
    browsers: Map<string, ResolvedBrowserPeer>;
    unpairedOnlinePrefixes: string[];
  }> {
    if (options.useCache && this.cachedOnlineBrowsers && Date.now() < this.cachedOnlineBrowsers.expiresAt) {
      return this.cachedOnlineBrowsers.value;
    }
    const transport = await this.resolveRelayTransport();
    const cfg = this.store.load();
    const onlinePeers = await this.listOnlinePeers();
    const browsers = new Map<string, ResolvedBrowserPeer>();
    const unpairedOnlinePrefixes: string[] = [];

    for (const peer of onlinePeers) {
      if (transport.kind === "cloud" && peer.deviceCert && isCliDeviceSession(transport.session)) {
        try {
          const verified = await this.deviceBouncer().verifyDeviceCert(peer.deviceCert, {
            expectedSub: transport.session.user.sub,
          });
          const certified = await extractCertifiedBrowserPeer(verified);
          browsers.set(peer.browserPrefix, {
            authMode: "bouncer-cert",
            browserPrefix: peer.browserPrefix,
            browserName: certified.deviceName,
            evaluationApi: peer.evaluationApi,
            browserKeyId: certified.keyId,
            browserKemPublicKey: certified.kemPublicKey,
            browserSignPublicKey: certified.signPublicKey,
            fingerprint: certified.fingerprint,
            browserDeviceId: certified.deviceId,
            certExp: certified.exp,
          });
          continue;
        } catch {
          // Fall through to manual pairing if cert verification failed
        }
      }

      const manual = cfg.pairedBrowsers[peer.browserPrefix];
      if (manual) {
        browsers.set(peer.browserPrefix, {
          authMode: "manual-pair",
          browserPrefix: manual.browserPrefix,
          browserName: manual.browserName,
          evaluationApi: peer.evaluationApi,
          browserKeyId: manual.browserKeyId,
          browserKemPublicKey: manual.browserKemPublicKey,
          browserSignPublicKey: manual.browserSignPublicKey,
          fingerprint: manual.fingerprint,
        });
        continue;
      }

      unpairedOnlinePrefixes.push(peer.browserPrefix);
    }

    const value = { onlinePeers, browsers, unpairedOnlinePrefixes };
    this.cachedOnlineBrowsers = { expiresAt: Date.now() + 15_000, value };
    return value;
  }

  private async sendRelayEnvelope(
    browserPrefix: string,
    envelope: EncryptedEnvelope,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<RelaySendResponse> {
    const transport = await this.resolveRelayTransport();
    const send = async (forceRefresh: boolean) => {
      if (transport.kind === "local") {
        return this.fetchImpl(`${transport.origin}/relay/send`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${transport.bearer}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ browserPrefix, envelope, timeoutMs }),
          ...(signal ? { signal } : {}),
        });
      }
      const session = forceRefresh ? await this.ensureValidSession(true) : transport.session;
      return this.fetchImpl(`${transport.origin}/relay/send`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.bearerFor(session)}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ browserPrefix, envelope, timeoutMs }),
        ...(signal ? { signal } : {}),
      });
    };
    let res = await send(false);
    if (res.status === 401 && transport.kind === "cloud") {
      res = await send(true);
    }
    if (res.status === 401) {
      throw new Error(
        transport.kind === "local"
          ? "Local relay rejected auth token. Try 'loopin local stop' and retry."
          : "Session rejected by relay. Run 'loopin login' again.",
      );
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Relay /relay/send failed with HTTP ${res.status}${text ? `: ${text}` : ""}`);
    }
    return RelaySendResponseSchema.parse(await res.json());
  }

  private async waitForLocalPeer(browserPrefix: string, waitMs = 8_000): Promise<void> {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const peers = await this.listOnlinePeers();
      if (peers.some((p) => p.browserPrefix === browserPrefix)) return;
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  async pair(tokenInput: string, cliName?: string): Promise<PairedBrowser> {
    const cleanedToken = tokenInput.trim().replace(/^#?pair=/i, "");
    const parsed = parsePairingToken(cleanedToken);
    if (!parsed) {
      throw new Error(
        "Invalid pairing token. Copy the 'loopin pair lp2....' command from the loopin browser popup.",
      );
    }

    // In local mode, ensure the local relay is up and give the browser a brief window to connect.
    const transport = await this.resolveRelayTransport();
    if (transport.kind === "local") {
      await this.waitForLocalPeer(parsed.browserPrefix);
    }

    const identity = await this.store.getOrCreateIdentity();
    const label = (cliName?.trim() || hostname() || "loopin-cli").slice(0, 128);

    const { envelope, responseKey } = await sealPairHelloEnvelope({
      cliIdentity: identity,
      browserKeyId: parsed.browserKeyId,
      pairingSecret: parsed.pairingSecret,
      cliName: label,
    });

    const relayRes = await this.sendRelayEnvelope(parsed.browserPrefix, envelope, 20_000);
    if (!relayRes.ok) {
      throw new Error(`Pairing failed [${relayRes.error.code}]: ${relayRes.error.message}`);
    }

    const ack = await openPairAckEnvelope({
      envelope: relayRes.envelope,
      expectedEnvelopeId: envelope.envelopeId,
      expectedBrowserKeyId: parsed.browserKeyId,
      expectedBrowserPrefix: parsed.browserPrefix,
      cliKeyId: identity.keyId,
      responseKey,
    });

    const fingerprint = await formatKeyFingerprint(ack.browserKeyId);
    const paired: PairedBrowser = {
      browserPrefix: ack.browserPrefix,
      browserName: ack.browserName,
      browserKeyId: ack.browserKeyId,
      browserKemPublicKey: ack.browserKemPublicKey,
      browserSignPublicKey: ack.browserSignPublicKey,
      fingerprint,
      pairedAt: Date.now(),
    };

    const cfg = this.store.load();
    cfg.pairedBrowsers[paired.browserPrefix] = paired;
    if (transport.kind === "local") {
      cfg.mode = "local";
      cfg.localRelayUrl = transport.origin;
    }
    this.store.save(cfg);
    this.cachedOnlineBrowsers = null;
    return paired;
  }

  unpair(target: string | "all"): string[] {
    this.cachedOnlineBrowsers = null;
    const cfg = this.store.load();
    if (target === "all") {
      const removed = Object.keys(cfg.pairedBrowsers);
      cfg.pairedBrowsers = {};
      cfg.currentTab = null;
      this.store.save(cfg);
      return removed;
    }
    const prefix = target.trim().toLowerCase();
    if (!cfg.pairedBrowsers[prefix]) return [];
    delete cfg.pairedBrowsers[prefix];
    if (cfg.currentTab?.browserPrefix === prefix) {
      cfg.currentTab = null;
    }
    this.store.save(cfg);
    return [prefix];
  }

  private async sendEncryptedRpc(
    browser: ResolvedBrowserPeer,
    payload: EncryptedRpcRequest,
    timeoutMs?: number,
    allowCertRetry = true,
    signal?: AbortSignal,
  ): Promise<EncryptedRpcResponse> {
    // Re-check peer cert expiry before encrypting new data (Bouncer security requirement #2).
    let activeBrowser = browser;
    if (
      activeBrowser.authMode === "bouncer-cert" &&
      activeBrowser.certExp !== undefined &&
      activeBrowser.certExp * 1000 <= Date.now()
    ) {
      const refreshed = await this.resolveOnlineBrowsers();
      const updated = refreshed.browsers.get(activeBrowser.browserPrefix);
      if (!updated) {
        return {
          type: "tab:command:error",
          error: {
            code: "EXTENSION_OFFLINE",
            message: `Browser '${activeBrowser.browserPrefix}' certificate expired and no fresh certificate is online.`,
          },
        };
      }
      activeBrowser = updated;
    }

    const transport = await this.resolveRelayTransport();
    const identity = await this.store.getOrCreateIdentity();

    const deviceSession =
      transport.kind === "cloud" &&
      activeBrowser.authMode === "bouncer-cert" &&
      isCliDeviceSession(transport.session)
        ? transport.session
        : null;
    const useBouncerCert = deviceSession !== null;
    const senderDeviceId = deviceSession?.deviceId;
    const recipientDeviceId = deviceSession ? activeBrowser.browserDeviceId : undefined;
    const senderCert = deviceSession?.deviceCert;

    const { envelope, responseKey, kemCiphertextHashB64u } = await sealRpcRequestEnvelope({
      cliIdentity: identity,
      browserKeyId: activeBrowser.browserKeyId,
      browserKemPublicKey: activeBrowser.browserKemPublicKey,
      senderDeviceId,
      recipientDeviceId,
      senderCert,
      payload,
    });

    const relayRes = await this.sendRelayEnvelope(activeBrowser.browserPrefix, envelope, timeoutMs, signal);
    if (!relayRes.ok) {
      if (relayRes.error.code === "CERT_EXPIRED" && useBouncerCert && allowCertRetry) {
        await this.ensureValidSession(true);
        return this.sendEncryptedRpc(activeBrowser, payload, timeoutMs, false, signal);
      }
      if (relayRes.error.code === "PEER_OFFLINE") {
        return {
          type: "tab:command:error",
          error: {
            code: "EXTENSION_OFFLINE",
            message: relayRes.error.message,
          },
        };
      }
      if (relayRes.error.code === "PEER_DISCONNECTED") {
        return {
          type: "tab:command:error",
          error: {
            code: "EXTENSION_DISCONNECTED",
            message: relayRes.error.message,
          },
        };
      }
      if (relayRes.error.code === "RELAY_TIMEOUT") {
        return {
          type: "tab:command:error",
          error: {
            code: "COMMAND_TIMEOUT",
            message: relayRes.error.message,
          },
        };
      }
      return {
        type: "tab:command:error",
        error: {
          code: "EXECUTION_FAILED",
          message: `[${relayRes.error.code}] ${relayRes.error.message}`,
        },
      };
    }

    const opened = await openRpcResponseEnvelope<unknown>({
      envelope: relayRes.envelope,
      expectedEnvelopeId: envelope.envelopeId,
      expectedBrowserKeyId: activeBrowser.browserKeyId,
      browserSignPublicKey: activeBrowser.browserSignPublicKey,
      cliKeyId: identity.keyId,
      expectedSenderDeviceId: recipientDeviceId,
      expectedRecipientDeviceId: senderDeviceId,
      kemCiphertextHashB64u,
      responseKey,
    });

    return EncryptedRpcResponseSchema.parse(opened.payload);
  }

  get currentTab(): CurrentTabRef | null {
    return this.agent ? this.store.agents.current(this.agent) : this.store.load().currentTab;
  }

  private select(tab: CurrentTabRef): void {
    const { browserPrefix, tabId, shareId, browserKeyId, browserSessionId } = tab;
    const ref = { browserPrefix, tabId, shareId, browserKeyId, browserSessionId };
    if (this.agent) {
      this.store.agents.set(this.agent, ref);
    } else {
      this.store.save({ ...this.store.load(), currentTab: ref });
    }
  }

  async listBrowsers(): Promise<ConnectedBrowser[]> {
    const { browsers } = await this.resolveOnlineBrowsers();
    return browserCandidates(browsers, await this.resolveBrowsishEntry(browsers));
  }

  async inventory(prefix?: string) {
    const { browsers } = await this.resolveOnlineBrowsers();
    const browsish = await this.resolveBrowsishEntry(browsers);
    return collectBrowserInventory(browserCandidates(browsers, browsish), prefix, async (candidate) => {
      if (browsish && candidate.browserPrefix === browsish.prefix) {
        return this.browsishBridge().inventory(browsish.prefix);
      }
      const peer = browsers.get(candidate.browserPrefix);
      if (!peer) {
        throw new Error(`Browser '${candidate.browserPrefix}' is offline.`);
      }
      const response = await this.sendEncryptedRpc(peer, {
        type: "browser:command", command: { type: "browser_inventory" },
      });
      if (response.type === "browser_inventory") return response;
      if (response.type === "tab:command:error" && response.error.code === "INVALID_COMMAND") {
        const fallback = await this.sendEncryptedRpc(peer, { type: "tabs:list" });
        if (fallback.type === "tabs:list") return sharedOnlyInventory(fallback.tabs);
      }
      throw new Error("error" in response ? response.error.message : "Unexpected browser inventory response.");
    });
  }

  /** The online browsers an agent can choose from, and how to reach each. */
  private async chooseBrowser(prefix?: string) {
    const { browsers } = await this.resolveOnlineBrowsers();
    const browsish = await this.resolveBrowsishEntry(browsers);
    const candidates = browserCandidates(browsers, browsish);
    const selected = selectBrowser(candidates, prefix);
    if (!selected.ok) return selected;
    const { browserPrefix } = selected.browser;
    if (browsish && browserPrefix === browsish.prefix) return { ok: true as const, browsish };
    const peer = browsers.get(browserPrefix);
    if (peer) return { ok: true as const, peer };
    const error: CommandError = { code: "EXTENSION_OFFLINE", message: `Browser '${browserPrefix}' is offline.` };
    return { ok: false as const, error };
  }

  runBrowserCommand(command: BrowserActionCommand, browserPrefix?: string): Promise<CommandOutcome> {
    if (command.type === "browser_open_tab") return this.openTab(command, browserPrefix);
    if (command.type === "browser_stop_site") return this.stopSite(command, browserPrefix);
    return this.revokeSite(command, browserPrefix);
  }

  /** Stops interacting with every shared tab on a site (clears overlays & badges; keeps saved site access). */
  async stopSite(command: BrowserStopSiteCommand, browserPrefix?: string): Promise<CommandOutcome> {
    const chosen = await this.chooseBrowser(browserPrefix);
    if (!chosen.ok) return chosen;
    if (!chosen.peer) return this.browsishBridge().stopSite(chosen.browsish.prefix, command.site);
    const response = await this.sendEncryptedRpc(chosen.peer, { type: "browser:command", command, agent: this.agent });
    if (response.type === "stopped") return { ok: true, result: response };
    // Older Chrome extensions (<= 0.16.1) do not recognize `browser_stop_site`; fall back to
    // unsharing every currently shared tab on the site so the badge and overlay still go away.
    if (response.type === "tab:command:error" && response.error.code === "INVALID_COMMAND") {
      const parsed = siteHostsFor(command.site);
      if (!parsed) {
        return {
          ok: false,
          error: {
            code: "EXECUTION_FAILED",
            message: `"${command.site}" is not a single website. Name one like app.example.com or https://app.example.com.`,
          },
        };
      }
      const listed = await this.sendEncryptedRpc(chosen.peer, { type: "tabs:list" });
      if (listed.type !== "tabs:list") {
        return { ok: false, error: browserCommandError(command, response) };
      }
      const matching = listed.tabs.filter((t) => isOnHosts(t.url, parsed.hosts));
      const stoppedTabs: string[] = [];
      for (const tab of matching) {
        const res = await this.sendEncryptedRpc(chosen.peer, {
          type: "tab:command",
          tabId: tab.tabId,
          agent: this.agent,
          browserSessionId: listed.browserSessionId,
          command: { type: "browser_unshare_tab" },
        });
        if (res.type === "tab:command:result" && res.result.type === "access_revoked") {
          stoppedTabs.push(...res.result.unsharedTabs);
        } else if (res.type === "tab:command:error" && res.error.code !== "TAB_NOT_FOUND") {
          return { ok: false, error: explainInvalidCommand({ type: "browser_unshare_tab" }, res.error) };
        }
      }
      return {
        ok: true,
        result: { type: "stopped", site: parsed.host, stoppedTabs, unsharedTabs: stoppedTabs },
      };
    }
    return { ok: false, error: browserCommandError(command, response) };
  }

  /** Removes a site's saved grant and stops sharing its tabs, in one browser. */
  async revokeSite(command: BrowserRevokeSiteCommand, browserPrefix?: string): Promise<CommandOutcome> {
    const chosen = await this.chooseBrowser(browserPrefix);
    if (!chosen.ok) return chosen;
    if (!chosen.peer) return { ok: false, error: { code: "EXECUTION_FAILED", message: BROWSISH_SHARES_ALL } };
    const response = await this.sendEncryptedRpc(chosen.peer, { type: "browser:command", command, agent: this.agent });
    if (response.type === "access_revoked") return { ok: true, result: response };
    return { ok: false, error: browserCommandError(command, response) };
  }

  async openTab(command: BrowserOpenTabCommand, browserPrefix?: string): Promise<ExecuteCommandOutcome> {
    const chosen = await this.chooseBrowser(browserPrefix);
    if (!chosen.ok) return chosen;

    const { browsish, peer } = chosen;
    if (!peer) {
      const outcome = await this.browsishBridge().openTab(browsish.prefix, command.url);
      if (outcome.ok) {
        this.select({
          browserPrefix: outcome.browserPrefix,
          tabId: outcome.tabId,
          shareId: outcome.shareId,
          browserKeyId: `browsish:${browsish.instanceId}`,
          browserSessionId: browsish.instanceId,
        });
      }
      return outcome;
    }

    // Browser commands never enumerate tabs or retry against a different browser.
    const response = await this.sendEncryptedRpc(peer, { type: "browser:command", command, agent: this.agent });
    if (response.type === "tab_opened") {
      return this.selectResult(peer, response);
    }
    return { ok: false, error: browserCommandError(command, response) };
  }

  private selectResult(
    { browserPrefix, browserKeyId }: ResolvedBrowserPeer,
    response: Extract<EncryptedRpcResponse, { type: "tab_opened" | "tab:command:result" }>,
    preserveSelection = false,
  ): ExecuteCommandOutcome {
    const { tabId, shareId } = response;
    const result = response.type === "tab_opened" ? response : response.result;
    if (!preserveSelection) this.select({ browserPrefix, tabId, shareId, browserKeyId, browserSessionId: response.browserSessionId });
    return { ok: true, browserPrefix, tabId, shareId, result };
  }

  async listTabs(): Promise<TabsListOutcome> {
    const current = this.currentTab;
    const { onlinePeers, browsers, unpairedOnlinePrefixes } = await this.resolveOnlineBrowsers();
    const browsish = await this.resolveBrowsishEntry(browsers);
    const onlineBrowsers = Array.from(browsers.values()).filter(
      (b) => !browsish || b.browserName !== "Browsish",
    );

    const results = await Promise.all(
      onlineBrowsers.map(async (browser) => {
        const res = await this.sendEncryptedRpc(browser, { type: "tabs:list" });
        return { browser, res };
      }),
    );

    const tabs: ListedTab[] = [];
    for (const { res, browser } of results) {
      if (res.type !== "tabs:list") continue;
      for (const tab of res.tabs) {
        tabs.push({
          ...tab,
          index: tabs.length,
          browserPrefix: res.browserPrefix,
          browserName: res.browserName,
          browserSessionId: res.browserSessionId,
          browserKeyId: browser.browserKeyId,
        });
      }
    }

    if (browsish) {
      try {
        const browsishTabs = await this.browsishBridge().listTabs(browsish.prefix, tabs.length);
        tabs.push(...browsishTabs.tabs);
      } catch {
        // Non-fatal: keep relay tabs if Browsish status failed.
      }
    }

    let currentShareId = tabs.find((t) =>
      t.shareId === current?.shareId &&
      (!current.browserKeyId || current.browserKeyId === t.browserKeyId) &&
      (!current.browserSessionId || current.browserSessionId === t.browserSessionId)
    )?.shareId ?? null;
    if (!this.agent && !current && tabs.length > 0) {
      const fallback = tabs.find((t) => t.activeTabGranted) ?? tabs[0]!;
      currentShareId = fallback.shareId;
    }

    return {
      onlinePeers,
      onlinePairedBrowsers: onlineBrowsers.length + (browsish ? 1 : 0),
      unpairedOnlinePrefixes,
      currentShareId,
      tabs,
    };
  }

  async selectTab(target: number | string): Promise<
    | {
        ok: true;
        tab: ListedTab;
        tabsOutcome: TabsListOutcome;
      }
    | {
        ok: false;
        message: string;
      }
  > {
    const listed = await this.listTabs();
    let chosen: ListedTab | undefined;

    if (typeof target === "number") {
      chosen = listed.tabs[target];
    } else {
      const trimmed = target.trim();
      const asNum = /^\d+$/.test(trimmed) ? Number(trimmed) : null;
      if (asNum !== null && listed.tabs[asNum]) {
        chosen = listed.tabs[asNum];
      } else {
        const parsedShare = parseTabShareId(trimmed);
        if (parsedShare) {
          chosen = listed.tabs.find(
            (t) => t.browserPrefix === parsedShare.browserPrefix && t.tabId === parsedShare.tabId,
          );
        } else {
          chosen = listed.tabs.find((t) => t.url === trimmed);
        }
      }
    }

    if (!chosen) {
      return {
        ok: false,
        message:
          listed.tabs.length === 0
            ? listed.onlinePairedBrowsers === 0
              ? this.noBrowserMessage()
              : "No shared tabs available."
            : `Tab ${JSON.stringify(target)} not found among ${listed.tabs.length} shared tab(s).`,
      };
    }

    this.select(chosen);

    return {
      ok: true,
      tab: chosen,
      tabsOutcome: { ...listed, currentShareId: chosen.shareId },
    };
  }

  snapshotSelected(tab: ListedTab): Promise<ExecuteCommandOutcome> {
    return this.executeCommand({ type: "browser_snapshot" }, { selection: tab });
  }

  /**
   * Waits until the user grants temporary or saved access to a paused tab in Chrome, then returns
   * a fresh page snapshot (or granted-access status if a snapshot cannot be taken). Uses
   * event-driven long-poll slices on updated extensions and falls back to `tabs:list` polling on
   * extensions <= 0.16.1.
   */
  async waitForAccess(
    options: {
      tab?: string;
      timeoutSec?: number;
      signal?: AbortSignal;
      sliceMs?: number;
      pollIntervalMs?: number;
      preserveSelection?: boolean;
    } = {},
  ): Promise<ExecuteCommandOutcome> {
    const cancelledError = (): ExecuteCommandOutcome => ({
      ok: false,
      error: { code: "EXECUTION_FAILED", message: "Cancelled while waiting for tab access." },
    });
    if (options.signal?.aborted) return cancelledError();

    const timeoutSec = options.timeoutSec ?? ACCESS_WAIT_DEFAULT_SEC;
    const sliceMs = options.sliceMs ?? ACCESS_WAIT_SLICE_MS;
    const pollIntervalMs = options.pollIntervalMs ?? ACCESS_FALLBACK_POLL_MS;
    const current = this.currentTab;
    if (this.agent && !options.tab && !current) {
      return {
        ok: false,
        error: {
          code: "TAB_NOT_FOUND",
          message: `Session ${this.agent} has no tab. Use select, open or --tab first.`,
        },
      };
    }

    const { browsers } = await this.resolveOnlineBrowsers({ useCache: true });
    const browsish = await this.resolveBrowsishEntry(browsers);

    let targetBrowser: ResolvedBrowserPeer | undefined;
    let targetIsBrowsish = false;
    let targetTabId: number | undefined;
    let browserSessionId: string | undefined;
    let shareIdHint: string | undefined;

    if (options.tab) {
      const trimmed = options.tab.trim();
      const shareRef = parseTabShareId(trimmed);
      if (shareRef) {
        shareIdHint = formatTabShareId(shareRef.browserPrefix, shareRef.tabId);
        if (browsish && shareRef.browserPrefix === browsish.prefix) {
          targetIsBrowsish = true;
          targetTabId = shareRef.tabId;
        } else {
          targetBrowser = browsers.get(shareRef.browserPrefix);
          if (!targetBrowser) {
            return {
              ok: false,
              error: {
                code: "EXTENSION_OFFLINE",
                message: `Browser '${shareRef.browserPrefix}' is not online with a verified Bouncer device certificate or manual pairing.`,
              },
            };
          }
          targetTabId = shareRef.tabId;
        }
      } else {
        const listed = await this.listTabs();
        const asIndex = /^\d+$/.test(trimmed) ? Number(trimmed) : null;
        const matched =
          (asIndex !== null ? listed.tabs[asIndex] : undefined) ??
          listed.tabs.find((t) => t.url === trimmed);
        if (!matched) {
          return {
            ok: false,
            error: {
              code: "TAB_NOT_FOUND",
              message: `Tab ${JSON.stringify(trimmed)} is not shared in any online browser.`,
            },
          };
        }
        shareIdHint = matched.shareId;
        if (browsish && matched.browserPrefix === browsish.prefix) {
          targetIsBrowsish = true;
        } else {
          targetBrowser = browsers.get(matched.browserPrefix);
        }
        targetTabId = matched.tabId;
        browserSessionId = matched.browserSessionId;
      }
    } else if (current) {
      shareIdHint = current.shareId;
      if (browsish && (current.browserPrefix === browsish.prefix || current.browserKeyId?.startsWith("browsish:"))) {
        targetIsBrowsish = true;
        targetTabId = current.tabId;
        browserSessionId = current.browserSessionId;
      } else {
        targetBrowser = browsers.get(current.browserPrefix);
        if (current.browserKeyId && current.browserKeyId !== targetBrowser?.browserKeyId) {
          return {
            ok: false,
            error: {
              code: "EXTENSION_OFFLINE",
              message: "The selected browser is unavailable. Reconnect it or explicitly select another tab.",
            },
          };
        }
        targetTabId = current.tabId;
        browserSessionId = current.browserSessionId;
      }
    } else {
      const listed = await this.listTabs();
      if (listed.tabs.length === 0) {
        return {
          ok: false,
          error:
            listed.onlinePairedBrowsers === 0
              ? { code: "EXTENSION_OFFLINE", message: this.noBrowserMessage() }
              : {
                  code: "TAB_NOT_FOUND",
                  message: "No browser tab is shared. Use 'loopin open <url>' or share an existing tab.",
                },
        };
      }
      // Prefer a paused tab when waiting for access without an explicit target.
      const chosen = listed.tabs.find((t) => !t.activeTabGranted) ?? listed.tabs[0]!;
      shareIdHint = chosen.shareId;
      if (browsish && chosen.browserPrefix === browsish.prefix) {
        targetIsBrowsish = true;
      } else {
        targetBrowser = browsers.get(chosen.browserPrefix);
      }
      targetTabId = chosen.tabId;
      browserSessionId = chosen.browserSessionId;
    }

    if (targetIsBrowsish && browsish) {
      const snap = await this.browsishBridge().executeTabCommand(browsish.prefix, targetTabId, {
        type: "browser_snapshot",
      });
      if (!snap.ok) return snap;
      if (!options.preserveSelection) {
        this.select({
          browserPrefix: snap.browserPrefix,
          tabId: snap.tabId,
          shareId: snap.shareId,
          browserKeyId: `browsish:${browsish.instanceId}`,
          browserSessionId: browsish.instanceId,
        });
      }
      if (snap.result.type === "snapshot" && !snap.result.note) {
        return { ...snap, result: { ...snap.result, grant: "permanent", note: "Access ready." } };
      }
      return snap;
    }

    if (!targetBrowser) {
      return {
        ok: false,
        error: { code: "EXTENSION_OFFLINE", message: this.noBrowserMessage() },
      };
    }

    const deadline = Date.now() + timeoutSec * 1_000;
    let useFallbackPolling = false;
    let consecutiveOffline = 0;

    const finalizeGranted = async (info: {
      peer: ResolvedBrowserPeer;
      tabId: number;
      shareId: string;
      sessionId?: string;
      url?: string;
      title?: string;
      grant?: TabGrant;
    }): Promise<ExecuteCommandOutcome | "retry"> => {
      const snapRes = await this.sendEncryptedRpc(
        info.peer,
        {
          type: "tab:command",
          tabId: info.tabId,
          agent: this.agent,
          browserSessionId: info.sessionId ?? browserSessionId,
          command: { type: "browser_snapshot" },
        },
        undefined,
        true,
        options.signal,
      );
      if (options.signal?.aborted) return cancelledError();
      if (snapRes.type === "tab:command:result") {
        const result =
          snapRes.result.type === "snapshot" && !snapRes.result.note
            ? { ...snapRes.result, note: "Access granted." }
            : snapRes.result;
        return this.selectResult(info.peer, { ...snapRes, result }, options.preserveSelection);
      }
      if (snapRes.type === "tab:command:error") {
        if (snapRes.error.code === "ACTIVE_TAB_REQUIRED" && Date.now() < deadline) {
          await abortableSleep(Math.min(250, Math.max(0, deadline - Date.now())), options.signal);
          return "retry";
        }
        if (snapRes.error.code === "TAB_NOT_FOUND" || snapRes.error.code === "RESTRICTED_URL") {
          return { ok: false, error: snapRes.error };
        }
        if (!options.preserveSelection) {
          this.select({
            browserPrefix: info.peer.browserPrefix,
            tabId: info.tabId,
            shareId: info.shareId,
            browserKeyId: info.peer.browserKeyId,
            browserSessionId: info.sessionId ?? browserSessionId,
          });
        }
        return {
          ok: true,
          browserPrefix: info.peer.browserPrefix,
          tabId: info.tabId,
          shareId: info.shareId,
          result: {
            type: "access_granted",
            shareId: info.shareId,
            ...(info.url ? { url: info.url } : {}),
            ...(info.title ? { title: info.title } : {}),
            ...(info.grant ? { grant: info.grant } : {}),
            note: `Access granted, but capturing a snapshot failed: ${snapRes.error.message}`,
          },
        };
      }
      if (!options.preserveSelection) {
        this.select({
          browserPrefix: info.peer.browserPrefix,
          tabId: info.tabId,
          shareId: info.shareId,
          browserKeyId: info.peer.browserKeyId,
          browserSessionId: info.sessionId ?? browserSessionId,
        });
      }
      return {
        ok: true,
        browserPrefix: info.peer.browserPrefix,
        tabId: info.tabId,
        shareId: info.shareId,
        result: {
          type: "access_granted",
          shareId: info.shareId,
          ...(info.url ? { url: info.url } : {}),
          ...(info.title ? { title: info.title } : {}),
          ...(info.grant ? { grant: info.grant } : {}),
        },
      };
    };

    const handleOffline = async (error: CommandError): Promise<ExecuteCommandOutcome | "retry"> => {
      consecutiveOffline += 1;
      if (consecutiveOffline >= ACCESS_OFFLINE_RETRY_LIMIT || Date.now() >= deadline) {
        return { ok: false, error };
      }
      this.cachedOnlineBrowsers = null;
      await abortableSleep(Math.min(1_000, Math.max(0, deadline - Date.now())), options.signal);
      if (options.signal?.aborted) return cancelledError();
      try {
        const refreshed = await this.resolveOnlineBrowsers();
        const updated = refreshed.browsers.get(targetBrowser!.browserPrefix);
        if (updated) targetBrowser = updated;
      } catch {
        // Keep trying until retry limit or deadline.
      }
      return "retry";
    };

    for (;;) {
      if (options.signal?.aborted) return cancelledError();
      const remainingMs = Math.max(0, deadline - Date.now());

      if (!useFallbackPolling) {
        const currentSliceMs = Math.min(remainingMs, sliceMs);
        let rpcRes: EncryptedRpcResponse;
        try {
          rpcRes = await this.sendEncryptedRpc(
            targetBrowser,
            {
              type: "tab:wait_access",
              tabId: targetTabId,
              agent: this.agent,
              browserSessionId,
              timeoutMs: currentSliceMs,
            },
            Math.min(60_000, Math.max(15_000, currentSliceMs + 10_000)),
            true,
            options.signal,
          );
        } catch (err) {
          if (options.signal?.aborted) return cancelledError();
          throw err;
        }
        if (options.signal?.aborted) return cancelledError();

        if (rpcRes.type === "tab:wait_access:result") {
          consecutiveOffline = 0;
          targetTabId = rpcRes.tabId;
          shareIdHint = rpcRes.shareId;
          if (rpcRes.browserSessionId) browserSessionId = rpcRes.browserSessionId;
          if (rpcRes.granted) {
            const finalized = await finalizeGranted({
              peer: targetBrowser,
              tabId: rpcRes.tabId,
              shareId: rpcRes.shareId,
              sessionId: rpcRes.browserSessionId,
              url: rpcRes.url,
              title: rpcRes.title,
              grant: rpcRes.grant,
            });
            if (finalized !== "retry") return finalized;
            continue;
          }
          if (Date.now() >= deadline) break;
          continue;
        }

        if (rpcRes.type === "tab:command:error") {
          if (rpcRes.error.code === "INVALID_COMMAND" || rpcRes.error.code === "UPGRADE_REQUIRED") {
            useFallbackPolling = true;
            continue;
          }
          if (rpcRes.error.code === "COMMAND_TIMEOUT") {
            if (Date.now() >= deadline) break;
            continue;
          }
          if (rpcRes.error.code === "EXTENSION_OFFLINE" || rpcRes.error.code === "EXTENSION_DISCONNECTED") {
            const next = await handleOffline(rpcRes.error);
            if (next !== "retry") return next;
            continue;
          }
          return { ok: false, error: rpcRes.error };
        }

        useFallbackPolling = true;
        continue;
      }

      // Fallback polling mode for Chrome extensions <= 0.16.1 that predate `tab:wait_access`.
      let listed: EncryptedRpcResponse;
      try {
        listed = await this.sendEncryptedRpc(targetBrowser, { type: "tabs:list" }, undefined, true, options.signal);
      } catch (err) {
        if (options.signal?.aborted) return cancelledError();
        throw err;
      }
      if (options.signal?.aborted) return cancelledError();

      if (listed.type === "tab:command:error") {
        if (listed.error.code === "EXTENSION_OFFLINE" || listed.error.code === "EXTENSION_DISCONNECTED") {
          const next = await handleOffline(listed.error);
          if (next !== "retry") return next;
          continue;
        }
        return { ok: false, error: listed.error };
      }

      if (listed.type !== "tabs:list") {
        return {
          ok: false,
          error: { code: "EXECUTION_FAILED", message: "Unexpected response while waiting for tab access." },
        };
      }

      consecutiveOffline = 0;
      if (browserSessionId && listed.browserSessionId && listed.browserSessionId !== browserSessionId) {
        return {
          ok: false,
          error: { code: "TAB_NOT_FOUND", message: "Browser restarted. Explicitly select a tab again." },
        };
      }

      const matched: EncryptedTabInfo | undefined =
        targetTabId !== undefined
          ? listed.tabs.find((t) => t.tabId === targetTabId)
          : listed.tabs.find((t) => !t.activeTabGranted) ?? listed.tabs[0];

      if (!matched) {
        return {
          ok: false,
          error: {
            code: "TAB_NOT_FOUND",
            message: `Tab ${shareIdHint ?? targetTabId ?? ""} was closed or sharing was cancelled while waiting for access.`.trim(),
          },
        };
      }

      targetTabId = matched.tabId;
      shareIdHint = matched.shareId;
      if (listed.browserSessionId) browserSessionId = listed.browserSessionId;

      if (matched.activeTabGranted) {
        const finalized = await finalizeGranted({
          peer: targetBrowser,
          tabId: matched.tabId,
          shareId: matched.shareId,
          sessionId: listed.browserSessionId,
          url: matched.url,
          title: matched.title,
          grant: matched.grant,
        });
        if (finalized !== "retry") return finalized;
        continue;
      }

      if (Date.now() >= deadline) break;
      await abortableSleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())), options.signal);
    }

    return {
      ok: false,
      error: {
        code: "COMMAND_TIMEOUT",
        message:
          `Timed out after ${timeoutSec}s waiting for the user to grant access to tab ${shareIdHint ?? "selected tab"}. ` +
          "Ask the user to choose Allow this site in the loopin popup (or click Extensions → loopin for temporary access) and retry `loopin wait --access`.",
      },
    };
  }

  async executeCommand(
    command: TabCommand | { type: string; [key: string]: unknown },
    options: {
      tab?: string;
      timeoutMs?: number;
      selection?: ListedTab;
      preserveSelection?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<ExecuteCommandOutcome> {
    const invalid = invalidTabCommand(command);
    if (invalid) return { ok: false, error: invalid };
    if (command.type === "browser_wait_for" && (command as { access?: boolean }).access === true) {
      return this.waitForAccess({
        tab: options.tab,
        timeoutSec: (command as { time?: number }).time,
        signal: options.signal,
        preserveSelection: options.preserveSelection,
      });
    }
    const current = options.selection ?? this.currentTab;
    if (this.agent && !options.tab && !current) {
      return {
        ok: false,
        error: {
          code: "TAB_NOT_FOUND",
          message: `Session ${this.agent} has no tab. Use select, open or --tab first.`,
        },
      };
    }
    const { browsers } = await this.resolveOnlineBrowsers({ useCache: true });
    const browsish = await this.resolveBrowsishEntry(browsers);

    let targetBrowser: ResolvedBrowserPeer | undefined;
    let targetIsBrowsish = false;
    let targetTabId: number | undefined;
    let browserSessionId: string | undefined;

    if (options.tab) {
      const trimmed = options.tab.trim();
      const shareRef = parseTabShareId(trimmed);
      if (shareRef) {
        if (browsish && shareRef.browserPrefix === browsish.prefix) {
          targetIsBrowsish = true;
          targetTabId = shareRef.tabId;
        } else {
          targetBrowser = browsers.get(shareRef.browserPrefix);
          if (!targetBrowser) {
            return {
              ok: false,
              error: {
                code: "EXTENSION_OFFLINE",
                message: `Browser '${shareRef.browserPrefix}' is not online with a verified Bouncer device certificate or manual pairing.`,
              },
            };
          }
          targetTabId = shareRef.tabId;
        }
      } else {
        const listed = await this.listTabs();
        const asIndex = /^\d+$/.test(trimmed) ? Number(trimmed) : null;
        const matched =
          (asIndex !== null ? listed.tabs[asIndex] : undefined) ??
          listed.tabs.find((t) => t.url === trimmed);
        if (!matched) {
          return {
            ok: false,
            error: {
              code: "TAB_NOT_FOUND",
              message: `Tab ${JSON.stringify(trimmed)} is not shared in any online browser.`,
            },
          };
        }
        if (browsish && matched.browserPrefix === browsish.prefix) {
          targetIsBrowsish = true;
        } else {
          targetBrowser = browsers.get(matched.browserPrefix);
        }
        targetTabId = matched.tabId;
        browserSessionId = matched.browserSessionId;
      }
    } else if (current) {
      if (browsish && (current.browserPrefix === browsish.prefix || current.browserKeyId?.startsWith("browsish:"))) {
        targetIsBrowsish = true;
        targetTabId = current.tabId;
        browserSessionId = current.browserSessionId;
      } else {
        targetBrowser = browsers.get(current.browserPrefix);
        if (current.browserKeyId && current.browserKeyId !== targetBrowser?.browserKeyId) {
          return {
            ok: false,
            error: {
              code: "EXTENSION_OFFLINE",
              message: "The selected browser is unavailable. Reconnect it or explicitly select another tab.",
            },
          };
        }
        targetTabId = current.tabId;
        browserSessionId = current.browserSessionId;
      }
    } else {
      const listed = await this.listTabs();
      if (listed.tabs.length === 0) {
        return {
          ok: false,
          error:
            listed.onlinePairedBrowsers === 0
              ? {
                  code: "EXTENSION_OFFLINE",
                  message: this.noBrowserMessage(),
                }
              : {
                  code: "TAB_NOT_FOUND",
                  message:
                    "No browser tab is shared. Use 'loopin open <url>' or share an existing tab.",
                },
        };
      }
      const chosen = listed.tabs.find((t) => t.activeTabGranted) ?? listed.tabs[0]!;
      if (browsish && chosen.browserPrefix === browsish.prefix) {
        targetIsBrowsish = true;
      } else {
        targetBrowser = browsers.get(chosen.browserPrefix);
      }
      targetTabId = chosen.tabId;
      browserSessionId = chosen.browserSessionId;
    }

    if (targetIsBrowsish && browsish) {
      const outcome = await this.browsishBridge().executeTabCommand(browsish.prefix, targetTabId, command);
      if (outcome.ok && !options.preserveSelection) {
        this.select({
          browserPrefix: outcome.browserPrefix,
          tabId: outcome.tabId,
          shareId: outcome.shareId,
          browserKeyId: `browsish:${browsish.instanceId}`,
          browserSessionId: browsish.instanceId,
        });
      }
      return outcome;
    }

    if (!targetBrowser) {
      return {
        ok: false,
        error: {
          code: "EXTENSION_OFFLINE",
          message: this.noBrowserMessage(),
        },
      };
    }

    const rpcRes = await this.sendEncryptedRpc(
      targetBrowser,
      {
        type: "tab:command",
        tabId: targetTabId,
        agent: this.agent,
        browserSessionId,
        shareEpoch: options.selection?.shareEpoch,
        command: command as TabCommand,
      },
      options.timeoutMs,
      true,
      options.signal,
    );

    if (rpcRes.type === "tab:command:result") {
      // The relay is blind, so no one checked the browser's release before sending.
      const outdated = outdatedAgentError(command as TabCommand, rpcRes.result, rpcRes.shareId);
      if (outdated) return { ok: false, error: outdated };
      // A closed, unshared, or stopped tab is never selected. If it was, it stays so: the next
      // command then fails instead of reaching another tab.
      const gone =
        rpcRes.result.type === "tab_closed" ||
        rpcRes.result.type === "access_revoked" ||
        rpcRes.result.type === "stopped";
      return this.selectResult(targetBrowser, rpcRes, options.preserveSelection || gone);
    }

    if (rpcRes.type === "tab:command:error") {
      // Older Chrome extensions (<= 0.16.1) do not recognize `browser_stop_tab`; fall back to
      // `browser_unshare_tab`, which clears the overlay and toolbar badge in Chrome.
      if (command.type === "browser_stop_tab" && rpcRes.error.code === "INVALID_COMMAND") {
        const fallback = await this.sendEncryptedRpc(
          targetBrowser,
          {
            type: "tab:command",
            tabId: targetTabId,
            agent: this.agent,
            browserSessionId,
            shareEpoch: options.selection?.shareEpoch,
            command: { type: "browser_unshare_tab" },
          },
          options.timeoutMs,
          true,
          options.signal,
        );
        if (fallback.type === "tab:command:result" && fallback.result.type === "access_revoked") {
          const stopped = {
            type: "stopped" as const,
            stoppedTabs: fallback.result.unsharedTabs,
            unsharedTabs: fallback.result.unsharedTabs,
          };
          return this.selectResult(targetBrowser, { ...fallback, result: stopped }, true);
        }
        if (fallback.type === "tab:command:error") {
          return { ok: false, error: explainInvalidCommand({ type: "browser_unshare_tab" }, fallback.error) };
        }
      }
      if (rpcRes.error.code === "EXTENSION_OFFLINE") {
        this.cachedOnlineBrowsers = null;
      }
      return { ok: false, error: explainInvalidCommand(command as TabCommand, rpcRes.error) };
    }

    return {
      ok: false,
      error: {
        code: "EXECUTION_FAILED",
        message: "Unexpected response type from browser extension",
      },
    };
  }
}
