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
  DEFAULT_BROWSISH_URL,
  EncryptedRpcResponseSchema,
  RelayPeersResponseSchema,
  RelaySendResponseSchema,
  base64UrlDecode,
  buildCliDeviceKeys,
  commandRequirement,
  delegationResourcesFor,
  hasDelegatedResource,
  selectBrowser,
  upgradeRequiredError,
  collectBrowserInventory,
  sharedOnlyInventory,
  type TabCommandResult,
  type TabOpenedResult,
  type BrowserOpenTabCommand,
  type ConnectedBrowser,
  extractCertifiedBrowserPeer,
  formatKeyFingerprint,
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
import {
  BrowsishBrowserBridge,
  pickBrowsishPrefix,
  type BrowsishMcpToolResult,
} from "./browsish-browser";
import {
  isCliDeviceSession,
  type CliDeviceSession,
  type CliSession,
  type ConfigStore,
  type PairedBrowser,
} from "./config";
import { agentName, type CurrentTabRef } from "./sessions";

const SESSION_REFRESH_MARGIN_MS = 60_000;
const CERT_REFRESH_MARGIN_MS = 60 * 60_000;

export const NO_ENCRYPTED_BROWSER =
  "No certified or paired browser is connected. Sign in to the Chrome extension or Loopin for Mac and run 'loopin login' with the same account.";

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

export class LoopinRelayClient {
  private readonly store: ConfigStore;
  readonly agent?: string;
  private readonly originOverride?: string;
  private readonly issuerOverride?: string;
  private readonly browsishUrlOverride?: string;
  private readonly fetchImpl: typeof fetch;
  private cachedDeviceBouncer: BouncerDeviceClient | null = null;
  private cachedDeviceBouncerKey = "";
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
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  getOrigin(): string {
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
    return Boolean(this.store.load().session?.user?.isAdmin);
  }

  getAuthMode(): "bouncer-cert" | "session-token" | "none" {
    const session = this.store.load().session;
    if (!session) return "none";
    return isCliDeviceSession(session) ? "bouncer-cert" : "session-token";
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
    const key = `${this.getOrigin()}|${this.getIssuer()}`;
    if (!this.cachedDeviceBouncer || this.cachedDeviceBouncerKey !== key) {
      this.cachedDeviceBouncer = new BouncerDeviceClient({
        clientId: this.getOrigin(),
        issuer: this.getIssuer(),
        fetch: this.fetchImpl,
      });
      this.cachedDeviceBouncerKey = key;
    }
    return this.cachedDeviceBouncer;
  }

  private legacyTokenBouncer(): BouncerTokenClient {
    return new BouncerTokenClient({
      appOrigin: this.getOrigin(),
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

    const additionalResources = delegationResourcesFor(this.getOrigin(), this.getBrowsishOrigin());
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
      origin: this.getOrigin(),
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
    const fetchPeers = async (forceRefresh: boolean) => {
      const session = await this.ensureValidSession(forceRefresh);
      return this.fetchImpl(`${this.getOrigin()}/relay/peers`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.bearerFor(session)}`,
        },
      });
    };
    let res = await fetchPeers(false);
    if (res.status === 401) {
      res = await fetchPeers(true);
    }
    if (res.status === 401) {
      throw new Error("Session rejected by relay. Run 'loopin login' again.");
    }
    if (!res.ok) {
      throw new Error(`Relay /relay/peers failed with HTTP ${res.status}`);
    }
    const parsed = RelayPeersResponseSchema.parse(await res.json());
    return parsed.peers;
  }

  /**
   * Resolves all online browsers usable by this CLI:
   * 1. Zero-pairing Bouncer-certified browsers (verifying `peer.deviceCert` offline with `expectedSub`),
   * 2. Manually paired browsers (`lp2` out-of-band pairing fallback).
   */
  async resolveOnlineBrowsers(options: { useCache?: boolean } = {}): Promise<{
    onlinePeers: RelayPeerInfo[];
    browsers: Map<string, ResolvedBrowserPeer>;
    unpairedOnlinePrefixes: string[];
  }> {
    if (options.useCache && this.cachedOnlineBrowsers && Date.now() < this.cachedOnlineBrowsers.expiresAt) {
      return this.cachedOnlineBrowsers.value;
    }
    const session = await this.ensureValidSession();
    const cfg = this.store.load();
    const onlinePeers = await this.listOnlinePeers();
    const browsers = new Map<string, ResolvedBrowserPeer>();
    const unpairedOnlinePrefixes: string[] = [];

    for (const peer of onlinePeers) {
      if (peer.deviceCert && isCliDeviceSession(session)) {
        try {
          const verified = await this.deviceBouncer().verifyDeviceCert(peer.deviceCert, {
            expectedSub: session.user.sub,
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
  ): Promise<RelaySendResponse> {
    const send = async (forceRefresh: boolean) => {
      const session = await this.ensureValidSession(forceRefresh);
      return this.fetchImpl(`${this.getOrigin()}/relay/send`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.bearerFor(session)}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ browserPrefix, envelope, timeoutMs }),
      });
    };
    let res = await send(false);
    if (res.status === 401) {
      res = await send(true);
    }
    if (res.status === 401) {
      throw new Error("Session rejected by relay. Run 'loopin login' again.");
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Relay /relay/send failed with HTTP ${res.status}${text ? `: ${text}` : ""}`);
    }
    return RelaySendResponseSchema.parse(await res.json());
  }

  async pair(tokenInput: string, cliName?: string): Promise<PairedBrowser> {
    const parsed = parsePairingToken(tokenInput);
    if (!parsed) {
      throw new Error(
        "Invalid pairing token. Copy the 'loopin pair lp2....' command from the loopin browser popup.",
      );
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

    const session = await this.ensureValidSession();
    const identity = await this.store.getOrCreateIdentity();

    const useBouncerCert = activeBrowser.authMode === "bouncer-cert" && isCliDeviceSession(session);
    const senderDeviceId = useBouncerCert ? session.deviceId : undefined;
    const recipientDeviceId = useBouncerCert ? activeBrowser.browserDeviceId : undefined;
    const senderCert = useBouncerCert ? session.deviceCert : undefined;

    const { envelope, responseKey, kemCiphertextHashB64u } = await sealRpcRequestEnvelope({
      cliIdentity: identity,
      browserKeyId: activeBrowser.browserKeyId,
      browserKemPublicKey: activeBrowser.browserKemPublicKey,
      senderDeviceId,
      recipientDeviceId,
      senderCert,
      payload,
    });

    const relayRes = await this.sendRelayEnvelope(activeBrowser.browserPrefix, envelope, timeoutMs);
    if (!relayRes.ok) {
      if (relayRes.error.code === "CERT_EXPIRED" && useBouncerCert && allowCertRetry) {
        await this.ensureValidSession(true);
        return this.sendEncryptedRpc(activeBrowser, payload, timeoutMs, false);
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
    const relayList = Array.from(browsers.values(), ({ browserPrefix, browserName, evaluationApi }) => ({
      browserPrefix,
      browserName,
      evaluationApi,
    }));
    const browsish = await this.resolveBrowsishEntry(browsers);
    if (!browsish) return relayList;
    // Deduplicate if the embedded Browsish agent is also connected over the relay.
    const filtered = relayList.filter((b) => b.browserName !== "Browsish");
    return [...filtered, browsish.browser];
  }

  async inventory(prefix?: string) {
    const { browsers } = await this.resolveOnlineBrowsers();
    const browsish = await this.resolveBrowsishEntry(browsers);
    const candidates: ConnectedBrowser[] = [
      ...Array.from(browsers.values())
        .filter((b) => !browsish || b.browserName !== "Browsish")
        .map(({ browserPrefix, browserName, evaluationApi }) => ({ browserPrefix, browserName, evaluationApi })),
      ...(browsish ? [browsish.browser] : []),
    ];
    return collectBrowserInventory(candidates, prefix, async (candidate) => {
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

  async openTab(command: BrowserOpenTabCommand, browserPrefix?: string): Promise<ExecuteCommandOutcome> {
    const { browsers } = await this.resolveOnlineBrowsers();
    const browsish = await this.resolveBrowsishEntry(browsers);
    const candidates: ConnectedBrowser[] = [
      ...Array.from(browsers.values())
        .filter((b) => !browsish || b.browserName !== "Browsish")
        .map(({ browserPrefix: p, browserName, evaluationApi }) => ({ browserPrefix: p, browserName, evaluationApi })),
      ...(browsish ? [browsish.browser] : []),
    ];
    const selected = selectBrowser(candidates, browserPrefix);
    if (!selected.ok) return selected;

    if (browsish && selected.browser.browserPrefix === browsish.prefix) {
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

    const peer = browsers.get(selected.browser.browserPrefix);
    if (!peer) {
      return {
        ok: false,
        error: { code: "EXTENSION_OFFLINE", message: `Browser '${selected.browser.browserPrefix}' is offline.` },
      };
    }

    // Browser commands never enumerate tabs or retry against a different browser.
    const response = await this.sendEncryptedRpc(peer, { type: "browser:command", command, agent: this.agent });
    if (response.type === "tab_opened") {
      return this.selectResult(peer, response);
    }
    if (response.type === "tab:command:error" || response.type === "browser:command:error") {
      // Pre-0.11 agents decode unknown encrypted RPCs as an invalid tab command.
      const requirement = commandRequirement(command);
      if (response.type === "tab:command:error" && response.error.code === "INVALID_COMMAND" && requirement) {
        return { ok: false, error: upgradeRequiredError(requirement) };
      }
      return { ok: false, error: response.error };
    }
    return { ok: false, error: { code: "EXECUTION_FAILED", message: "Unexpected response to open tab." } };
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
              ? NO_ENCRYPTED_BROWSER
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

  async executeCommand(
    command: TabCommand | { type: string; [key: string]: unknown },
    options: { tab?: string; timeoutMs?: number; selection?: ListedTab; preserveSelection?: boolean } = {},
  ): Promise<ExecuteCommandOutcome> {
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
                  message: NO_ENCRYPTED_BROWSER,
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
          message: NO_ENCRYPTED_BROWSER,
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
    );

    if (rpcRes.type === "tab:command:result") {
      // The relay is blind, so no one checked the browser's release before sending.
      const outdated = outdatedAgentError(command as TabCommand, rpcRes.result);
      if (outdated) return { ok: false, error: outdated };
      return this.selectResult(targetBrowser, rpcRes, options.preserveSelection);
    }

    if (rpcRes.type === "tab:command:error") {
      if (rpcRes.error.code === "EXTENSION_OFFLINE") {
        this.cachedOnlineBrowsers = null;
      }
      return { ok: false, error: rpcRes.error };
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
