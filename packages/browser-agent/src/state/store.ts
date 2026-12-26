import type { BouncerUser } from "@bouncer/client/device";
import type { TokenSession } from "@bouncer/client/token";
import {
  BrowserIdentitySchema,
  type ClosedTab,
  DEFAULT_LOCAL_RELAY_URL,
  RECENT_TAB_LIMIT,
  generateBrowserIdentity,
  isLoopbackOrigin,
  type BrowserIdentity,
} from "@loopin/protocol";
import type { KeyValueStorage } from "../platform";
import type { TabActivity } from "./activity";

/** What the popup knows about a tab when the user shares it. */
export interface TabDescriptor {
  tabId: number;
  windowId?: number;
  url?: string;
  title?: string;
  /** Local-only; captured while loopin can access the tab, never sent to the server. */
  favIconUrl?: string;
}

export interface LocalAttachedTab extends TabDescriptor {
  /** Last named workspace to use the tab. Never included in hosted tab announcements. */
  agent?: string;
  /**
   * The agent that opened the tab, unnamed for agents without a workspace; absent on tabs the user
   * opened. Only this agent may close the tab. Never sent to the server.
   */
  openedBy?: { agent?: string };
  /**
   * Whether loopin can still script the tab. Always true on hosts with permanent tab access; on
   * `activeTab` hosts it turns false when a cross-origin navigation revokes the grant.
   */
  activeTabGranted: boolean;
  /** Pending approval for an agent-created tab. Inventory reports only the requested site. */
  pendingSiteAccess?: {
    stage: "loading" | "requested" | "toolbar";
    /** Exact scheme and host requested by the agent. Chrome may hide a redirect destination. */
    site?: string;
    /** Whether the approval popup already opened, which it does by itself only once. */
    prompted?: true;
  };
  /** Local-only recent agent command timestamps for toolbar/popup indicators. */
  activity?: TabActivity;
  /**
   * Local-only cross-origin iframe `http(s)` origins detected as inaccessible on the last snapshot
   * (e.g. `["https://support.cloud.google.com"]`). Never sent to the server.
   */
  blockedIframeOrigins?: string[];
}

/** Direct-to-Bouncer keyed device session (`@bouncer/client/device`), carrying a signed `deviceCert`. */
export interface DeviceSession {
  kind: "device";
  user: BouncerUser;
  accessToken: string;
  refreshToken: string;
  /** Access token expiry in epoch milliseconds. */
  expiresAt: number;
  /** Bouncer ML-DSA-65 signed device certificate (`bouncer-device-cert+jwt`). */
  deviceCert: string;
  /** Bouncer-derived stable `dev_...` ID for this browser+keys. */
  deviceId: string;
  /** Certificate expiry in Unix seconds. */
  deviceCertExp: number;
  /** 80-bit JCS fingerprint shown on Bouncer's approval & "Your devices" screens. */
  fingerprint: string;
  /** Additional Bouncer target app origins approved for RFC 8693 token exchange (e.g. Browsish). */
  delegatedResources?: string[];
}

/**
 * A session the host got for the agent from its own sign-in (RFC 8693 token exchange) and renews
 * itself; see `BrowserPlatform.hostAccount`.
 */
export interface DelegatedSession {
  kind: "delegated";
  accessToken: string;
  /** Access token expiry in epoch milliseconds. */
  expiresAt: number;
}

export type AgentSession = DeviceSession | DelegatedSession | TokenSession;

export function isDeviceSession(session: AgentSession | null | undefined): session is DeviceSession {
  return Boolean(session && "kind" in session && session.kind === "device");
}

export function isDelegatedSession(session: AgentSession | null | undefined): session is DelegatedSession {
  return Boolean(session && "kind" in session && session.kind === "delegated");
}

export interface PendingDeviceLogin {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
  /** JCS fingerprint matching Bouncer's `/device` approval confirmation prompt. */
  deviceFingerprint: string;
  /** Cross-app delegation targets requested when starting this device login. */
  delegatedResources?: string[];
  startedAt: number;
}

/** A Bouncer-certified CLI device that has connected to this browser over zero-pairing PQ E2EE. */
export interface KnownCertifiedDevice {
  deviceId: string;
  name: string;
  fingerprint: string;
  firstSeenAt: number;
  lastSeenAt: number;
  /** True until the user dismisses the "New device connected" notice in the popup. */
  unseen: boolean;
}

/** Access an agent gave up at the user's request, shown in the popup until the user dismisses it. */
export interface AccessRemoval {
  /** The agent's workspace name; absent for agents without one. */
  agent?: string;
  /** The site's host, or absent when only one tab was unshared. */
  site?: string;
  removedAt: number;
}

/** A manually paired CLI (`lp2` out-of-band pairing fallback). */
export interface PairedCliClient {
  keyId: string;
  signPublicKey: string;
  name: string;
  fingerprint: string;
  pairedAt: number;
}

/** Short-lived one-time pairing secret held strictly locally (never sent to Cloudflare). */
export interface PendingPairing {
  pairingSecret: string;
  createdAt: number;
  expiresAt: number;
  failedAttempts: number;
}

export function sessionExpiresAt(session: AgentSession): number {
  return "expiresAt" in session ? session.expiresAt : session.refreshAt * 1000;
}

export type ConnectionMode = "cloud" | "local";

export function isAgentActive(state: { connectionMode: ConnectionMode; session: object | null }): boolean {
  return state.connectionMode === "local" || Boolean(state.session);
}

export interface AgentState {
  connectionMode: ConnectionMode;
  localRelayUrl: string;
  session: AgentSession | null;
  pendingDeviceLogin: PendingDeviceLogin | null;
  /** Bouncer device session scoped to Browsish for E2EE session handoff. */
  browsishSession: DeviceSession | null;
  pendingBrowsishLogin: PendingDeviceLogin | null;
  attachedTabs: LocalAttachedTab[];
  /** Share ID prefix the server assigned this browser for the signed-in user. */
  browserPrefix: string | null;
  /** When true, refuses plaintext hosted MCP commands and never sends tab metadata to Cloudflare. */
  e2eeOnly: boolean;
  pairedClients: PairedCliClient[];
  knownCertifiedDevices: KnownCertifiedDevice[];
  pendingPairing: PendingPairing | null;
  /** Newest first. */
  accessRemovals: AccessRemoval[];
}


/** The persisted keys, unchanged since the Chrome extension introduced them. */
const STORAGE_KEYS = {
  connectionMode: "loopin_connection_mode",
  localRelayUrl: "loopin_local_relay_url",
  session: "loopin_bouncer_session",
  /** Pre-cutover session (Bouncer ID + refresh tokens); Bouncer no longer accepts it. */
  legacySession: "loopin_session",
  pendingDeviceLogin: "loopin_pending_device_login",
  browsishSession: "loopin_browsish_session",
  pendingBrowsishLogin: "loopin_pending_browsish_login",
  attachedTabs: "loopin_attached_tabs",
  /** The browser session (`BrowserTabs.sessionId`) whose tab IDs `attachedTabs` refers to. */
  attachedTabsSession: "loopin_attached_tabs_session",
  /** Single shared tab of releases before multi-tab sharing; its tab ID is long stale. */
  legacyAttachedTab: "loopin_attached_tab",
  browserId: "loopin_browser_id",
  browserPrefix: "loopin_browser_prefix",
  e2eeIdentity: "loopin_e2ee_identity",
  e2eeOnly: "loopin_e2ee_only",
  pairedClients: "loopin_paired_clients",
  knownCertifiedDevices: "loopin_known_certified_devices",
  pendingPairing: "loopin_pending_pairing",
  accessRemovals: "loopin_access_removals",
} as const;

/** The agent's persisted state, read and written through a host's key/value storage. */
export interface AgentStore {
  tabSession(): Promise<string>;
  recentlyClosed(): Promise<ClosedTab[]>;
  recordClosed(tab: ClosedTab): Promise<void>;
  read(): Promise<AgentState>;
  /** Random per-install ID; the server maps it to this browser's share ID prefix. */
  getOrCreateBrowserId(): Promise<string>;
  /** Long-term post-quantum identity (ML-KEM-1024+P-384 + ML-DSA-87), persisted locally only. */
  getOrCreateBrowserIdentity(): Promise<BrowserIdentity>;
  saveConnectionMode(mode: ConnectionMode): Promise<void>;
  saveLocalRelayUrl(url: string): Promise<void>;
  saveBrowserPrefix(prefix: string | null): Promise<void>;
  saveSession(session: AgentSession | null): Promise<void>;
  savePendingDeviceLogin(pending: PendingDeviceLogin | null): Promise<void>;
  saveBrowsishSession(session: DeviceSession | null): Promise<void>;
  savePendingBrowsishLogin(pending: PendingDeviceLogin | null): Promise<void>;
  saveAttachedTabs(tabs: LocalAttachedTab[]): Promise<void>;
  saveE2eeOnly(enabled: boolean): Promise<void>;
  saveAccessRemovals(removals: AccessRemoval[]): Promise<void>;
  savePairedClients(clients: PairedCliClient[]): Promise<void>;
  saveKnownCertifiedDevices(devices: KnownCertifiedDevice[]): Promise<void>;
  savePendingPairing(pending: PendingPairing | null): Promise<void>;
  /**
   * Returns and clears any previously shared tabs dropped because the browser session ID changed
   * (e.g. after a Chrome extension reload/update or browser restart).
   */
  consumeSessionResetTabs(): LocalAttachedTab[];
}

/** What a device sign-in, local mode, pairing and encryption leave behind. */
const OWN_ACCOUNT_KEYS = [
  STORAGE_KEYS.connectionMode,
  STORAGE_KEYS.session,
  STORAGE_KEYS.pendingDeviceLogin,
  STORAGE_KEYS.browsishSession,
  STORAGE_KEYS.pendingBrowsishLogin,
  STORAGE_KEYS.e2eeOnly,
  STORAGE_KEYS.pairedClients,
  STORAGE_KEYS.knownCertifiedDevices,
  STORAGE_KEYS.pendingPairing,
] as const;

/**
 * The store of an agent signed in by its host (`BrowserPlatform.hostAccount`): the host's session
 * lives in `sessionStorage`, and nothing an agent with its own sign-in would keep applies.
 */
export function createHostAccountStore(
  storage: KeyValueStorage,
  tabSessionId: () => Promise<string>,
  sessionStorage: KeyValueStorage,
): AgentStore {
  const base = createAgentStore(storage, tabSessionId, sessionStorage);
  // Releases that signed in here themselves left their credentials on disk.
  const cleared = storage.remove([...OWN_ACCOUNT_KEYS]);
  return {
    ...base,
    async read() {
      await cleared;
      const [state, raw] = await Promise.all([base.read(), sessionStorage.get([STORAGE_KEYS.session])]);
      return {
        ...state,
        session: (raw[STORAGE_KEYS.session] as DelegatedSession | undefined) ?? null,
        e2eeOnly: false,
      };
    },
    async saveSession(session) {
      if (session) {
        await sessionStorage.set({ [STORAGE_KEYS.session]: session });
      } else {
        await base.saveSession(null);
        await sessionStorage.remove([STORAGE_KEYS.session]);
      }
    },
  };
}

/**
 * @param tabSessionId the current browser session (`BrowserTabs.sessionId`). Shared tabs recorded
 * in another session are forgotten on read: their IDs may now name no tab, or a different one.
 */
export function createAgentStore(
  storage: KeyValueStorage,
  tabSessionId: () => Promise<string>,
  sessionStorage?: KeyValueStorage,
): AgentStore {
  const recentKey = "loopin_recently_closed";
  let inMemory: ClosedTab[] = [];
  const recentlyClosed = async (): Promise<ClosedTab[]> => {
    if (!sessionStorage) return inMemory;
    return ((await sessionStorage.get([recentKey]))[recentKey] as ClosedTab[] | undefined) ?? [];
  };
  const clearRecent = async () => {
    inMemory = [];
    await sessionStorage?.remove([recentKey]);
  };

  /** Writes `value`, or removes the key when there is nothing worth keeping. */
  const put = async (key: string, value: unknown, empty: boolean): Promise<void> => {
    if (empty) {
      await storage.remove([key]);
    } else {
      await storage.set({ [key]: value });
    }
  };
  const putList = (key: string, list: readonly unknown[]) => put(key, list, list.length === 0);
  const putOptional = (key: string, value: unknown) => put(key, value, !value);

  let pendingBrowserIdentity: Promise<BrowserIdentity> | null = null;

  /** Asked once: a session ID never changes while the agent runs. */
  let currentTabSession: Promise<string> | null = null;
  const tabSession = (): Promise<string> => (currentTabSession ??= tabSessionId());
  let sessionResetTabs: LocalAttachedTab[] = [];

  return {
    tabSession,
    recentlyClosed,
    async recordClosed(tab) {
      const recent = [tab, ...(await recentlyClosed())].slice(0, RECENT_TAB_LIMIT);
      if (sessionStorage) await sessionStorage.set({ [recentKey]: recent });
      else inMemory = recent;
    },
    async read() {
      const raw = await storage.get([
        STORAGE_KEYS.connectionMode,
        STORAGE_KEYS.localRelayUrl,
        STORAGE_KEYS.session,
        STORAGE_KEYS.legacySession,
        STORAGE_KEYS.pendingDeviceLogin,
        STORAGE_KEYS.browsishSession,
        STORAGE_KEYS.pendingBrowsishLogin,
        STORAGE_KEYS.attachedTabs,
        STORAGE_KEYS.attachedTabsSession,
        STORAGE_KEYS.legacyAttachedTab,
        STORAGE_KEYS.browserPrefix,
        STORAGE_KEYS.e2eeOnly,
        STORAGE_KEYS.pairedClients,
        STORAGE_KEYS.knownCertifiedDevices,
        STORAGE_KEYS.pendingPairing,
        STORAGE_KEYS.accessRemovals,
      ]);

      let attachedTabs: LocalAttachedTab[] = [];
      if (Array.isArray(raw[STORAGE_KEYS.attachedTabs])) {
        if (raw[STORAGE_KEYS.attachedTabsSession] === (await tabSession())) {
          attachedTabs = raw[STORAGE_KEYS.attachedTabs] as LocalAttachedTab[];
        } else {
          const priorTabs = raw[STORAGE_KEYS.attachedTabs] as LocalAttachedTab[];
          if (typeof raw[STORAGE_KEYS.attachedTabsSession] === "string" && priorTabs.length > 0) {
            sessionResetTabs = [...sessionResetTabs, ...priorTabs];
          }
          await storage.remove([STORAGE_KEYS.attachedTabs, STORAGE_KEYS.attachedTabsSession]);
        }
      }
      if (raw[STORAGE_KEYS.legacyAttachedTab] !== undefined) {
        await storage.remove([STORAGE_KEYS.legacyAttachedTab]);
      }

      if (raw[STORAGE_KEYS.legacySession] !== undefined) {
        await storage.remove([STORAGE_KEYS.legacySession]);
      }

      let pendingPairing = (raw[STORAGE_KEYS.pendingPairing] as PendingPairing | undefined) ?? null;
      if (pendingPairing && Date.now() > pendingPairing.expiresAt) {
        pendingPairing = null;
        await storage.remove([STORAGE_KEYS.pendingPairing]);
      }

      // Drop pre-0.6.0 pendingDeviceLogin entries (either token-mode lacking `deviceCode`,
      // or pre-0.3.0 entries lacking `deviceFingerprint`)
      let pendingDeviceLogin =
        (raw[STORAGE_KEYS.pendingDeviceLogin] as PendingDeviceLogin | undefined) ?? null;
      if (
        pendingDeviceLogin &&
        (typeof pendingDeviceLogin.deviceCode !== "string" ||
          typeof pendingDeviceLogin.deviceFingerprint !== "string")
      ) {
        pendingDeviceLogin = null;
        await storage.remove([STORAGE_KEYS.pendingDeviceLogin]);
      }

      const pairedClients = Array.isArray(raw[STORAGE_KEYS.pairedClients])
        ? (raw[STORAGE_KEYS.pairedClients] as PairedCliClient[])
        : [];

      const knownCertifiedDevices = Array.isArray(raw[STORAGE_KEYS.knownCertifiedDevices])
        ? (raw[STORAGE_KEYS.knownCertifiedDevices] as KnownCertifiedDevice[])
        : [];

      const rawBrowsishSession = raw[STORAGE_KEYS.browsishSession] as AgentSession | undefined;
      const browsishSession = isDeviceSession(rawBrowsishSession) ? rawBrowsishSession : null;
      const pendingBrowsishLogin =
        (raw[STORAGE_KEYS.pendingBrowsishLogin] as PendingDeviceLogin | undefined) ?? null;

      const connectionMode: ConnectionMode =
        raw[STORAGE_KEYS.connectionMode] === "local" ? "local" : "cloud";
      const rawLocalUrl = raw[STORAGE_KEYS.localRelayUrl];
      const localRelayUrl =
        typeof rawLocalUrl === "string" && isLoopbackOrigin(rawLocalUrl.replace(/\/+$/, ""))
          ? rawLocalUrl.replace(/\/+$/, "")
          : DEFAULT_LOCAL_RELAY_URL;

      return {
        connectionMode,
        localRelayUrl,
        session: (raw[STORAGE_KEYS.session] as AgentSession | undefined) ?? null,
        pendingDeviceLogin,
        browsishSession,
        pendingBrowsishLogin,
        attachedTabs,
        browserPrefix: (raw[STORAGE_KEYS.browserPrefix] as string | undefined) ?? null,
        // Only an explicit opt-in permits hosted MCP, including on upgrades.
        e2eeOnly: raw[STORAGE_KEYS.e2eeOnly] !== false,
        pairedClients,
        knownCertifiedDevices,
        pendingPairing,
        accessRemovals: (raw[STORAGE_KEYS.accessRemovals] as AccessRemoval[] | undefined) ?? [],
      };
    },

    async getOrCreateBrowserId() {
      const raw = await storage.get([STORAGE_KEYS.browserId]);
      const existing = raw[STORAGE_KEYS.browserId];
      if (typeof existing === "string") return existing;
      const created = crypto.randomUUID();
      await storage.set({ [STORAGE_KEYS.browserId]: created });
      return created;
    },

    async getOrCreateBrowserIdentity() {
      if (pendingBrowserIdentity) return pendingBrowserIdentity;
      pendingBrowserIdentity = (async () => {
        const raw = await storage.get([STORAGE_KEYS.e2eeIdentity]);
        const parsed = BrowserIdentitySchema.safeParse(raw[STORAGE_KEYS.e2eeIdentity]);
        if (parsed.success) return parsed.data;
        const created = await generateBrowserIdentity();
        await storage.set({ [STORAGE_KEYS.e2eeIdentity]: created });
        return created;
      })();
      try {
        return await pendingBrowserIdentity;
      } finally {
        pendingBrowserIdentity = null;
      }
    },

    async saveConnectionMode(mode) {
      if (mode === "cloud") {
        await storage.remove([STORAGE_KEYS.connectionMode]);
      } else {
        await storage.set({ [STORAGE_KEYS.connectionMode]: mode });
      }
    },
    async saveLocalRelayUrl(url) {
      const clean = url.replace(/\/+$/, "");
      if (!clean || clean === DEFAULT_LOCAL_RELAY_URL) {
        await storage.remove([STORAGE_KEYS.localRelayUrl]);
      } else {
        await storage.set({ [STORAGE_KEYS.localRelayUrl]: clean });
      }
    },
    saveBrowserPrefix: (prefix) => putOptional(STORAGE_KEYS.browserPrefix, prefix),
    async saveSession(session) {
      if (!session) await clearRecent();
      await putOptional(STORAGE_KEYS.session, session);
    },
    savePendingDeviceLogin: (pending) => putOptional(STORAGE_KEYS.pendingDeviceLogin, pending),
    saveBrowsishSession: (session) => putOptional(STORAGE_KEYS.browsishSession, session),
    savePendingBrowsishLogin: (pending) => putOptional(STORAGE_KEYS.pendingBrowsishLogin, pending),
    async saveAttachedTabs(tabs) {
      if (tabs.length === 0) {
        await storage.remove([STORAGE_KEYS.attachedTabs, STORAGE_KEYS.attachedTabsSession]);
      } else {
        await storage.set({
          [STORAGE_KEYS.attachedTabs]: tabs,
          [STORAGE_KEYS.attachedTabsSession]: await tabSession(),
        });
      }
    },
    saveAccessRemovals: (removals) => put(STORAGE_KEYS.accessRemovals, removals, removals.length === 0),
    async saveE2eeOnly(enabled) {
      await clearRecent();
      await storage.set({ [STORAGE_KEYS.e2eeOnly]: enabled });
    },
    savePairedClients: (clients) => putList(STORAGE_KEYS.pairedClients, clients),
    saveKnownCertifiedDevices: (devices) => putList(STORAGE_KEYS.knownCertifiedDevices, devices),
    savePendingPairing: (pending) => putOptional(STORAGE_KEYS.pendingPairing, pending),
    consumeSessionResetTabs() {
      const out = sessionResetTabs;
      sessionResetTabs = [];
      return out;
    },
  };
}
