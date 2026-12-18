/** The popup's requests to the agent, each answered with a fresh state snapshot. */
import {
  formatKeyFingerprint,
  formatPairingToken,
  generatePairingSecret,
  hasDelegatedResource,
} from "@loopin/protocol";
import type {
  ActivePairingSnapshot,
  AgentRequest,
  AgentResponse,
  AgentStateSnapshot,
  BrowsishHandoffProgress,
} from "../agent-api";
import { isDeviceSession } from "../state/store";
import type { BrowsishHandoff } from "./browsish";
import type { Connection } from "./connection";
import type { AgentContext } from "./context";
import type { DeviceLogin } from "./device-login";
import type { ActivityIndicators } from "./indicators";
import type { SessionManager } from "./session";
import type { SharedTabs } from "./shared-tabs";

const PAIRING_TTL_MS = 5 * 60_000;

export interface RequestHandler {
  handle(request: AgentRequest): Promise<AgentResponse>;
  snapshot(): Promise<AgentStateSnapshot>;
}

export function createRequestHandler(
  ctx: AgentContext,
  deps: {
    connection: Connection;
    session: SessionManager;
    deviceLogin: DeviceLogin;
    browsish: BrowsishHandoff;
    indicators: ActivityIndicators;
    sharedTabs: SharedTabs;
  },
): RequestHandler {
  const { store, config, platform } = ctx;
  const { connection, session, deviceLogin, browsish, indicators, sharedTabs } = deps;

  const snapshot = async (
    requestedHandoff?: BrowsishHandoffProgress | null,
  ): Promise<AgentStateSnapshot> => {
    const state = await store.read();
    const { pendingPairing, browsishSession, ...rest } = state;

    let browserFingerprint: string | null = null;
    let activePairing: ActivePairingSnapshot | null = null;

    if (state.session) {
      const identity = await store.getOrCreateBrowserIdentity();
      browserFingerprint = isDeviceSession(state.session)
        ? state.session.fingerprint
        : await formatKeyFingerprint(identity.keyId);
      if (pendingPairing && state.browserPrefix) {
        const token = formatPairingToken({
          browserPrefix: state.browserPrefix,
          browserKeyId: identity.keyId,
          pairingSecret: pendingPairing.pairingSecret,
        });
        activePairing = { token, command: `loopin pair ${token}`, expiresAt: pendingPairing.expiresAt };
      }
    }

    return {
      backendUrl: config.backendUrl,
      bouncerIssuer: config.bouncerIssuer,
      browsishUrl: config.browsishUrl,
      browsishSignedIn:
        Boolean(browsishSession) ||
        (isDeviceSession(state.session) &&
          hasDelegatedResource(state.session.delegatedResources, config.browsishUrl)),
      lastBrowsishHandoff: browsish.lastHandoff,
      activeBrowsishHandoff: browsish.activeHandoff,
      ...(requestedHandoff !== undefined ? { browsishHandoff: requestedHandoff } : {}),
      mcpUrl: `${config.backendUrl}/mcp`,
      browserName: platform.browserName,
      tabAccess: platform.tabAccess,
      tabSharing: platform.tabSharing,
      ...rest,
      wsStatus: connection.status,
      lastError: ctx.lastError,
      upgradeRequired: connection.upgradeRequired,
      deviceCertified: isDeviceSession(state.session),
      browserFingerprint,
      activePairing,
    };
  };

  const signOut = async (): Promise<void> => {
    deviceLogin.stop();
    await browsish.signOut();
    const state = await store.read();
    if (state.session) await session.revoke(state.session);
    connection.disconnect();
    // The session goes first: without it an `"everyTab"` host shares no newly opened tab, so
    // clearing the shared tabs leaves none behind.
    await store.saveSession(null);
    await sharedTabs.clear();
    await store.saveBrowserPrefix(null);
    await store.savePendingDeviceLogin(null);
    await store.savePendingPairing(null);
    await store.saveKnownCertifiedDevices([]);
    ctx.lastError = null;
    await indicators.refresh();
  };

  const setE2eeOnly = async (enabled: boolean): Promise<void> => {
    const { session: current } = await store.read();
    await sharedTabs.setE2eeOnly(enabled);
    if (!current) return;
    await connection.ensureConnected();
    await sharedTabs.announceAll();
  };

  const requireSession = async (message: string): Promise<void> => {
    if (!(await store.read()).session) throw new Error(message);
  };

  const requireChosenSharing = (): void => {
    if (platform.tabSharing === "everyTab") {
      throw new Error(`Every tab in ${platform.browserName} is shared; there is nothing to stop.`);
    }
  };

  /** Performs the request's side effects; optionally returns a specific handoff progress for the snapshot. */
  const perform = async (request: AgentRequest): Promise<BrowsishHandoffProgress | null | undefined> => {
    switch (request.type) {
      case "get_state": {
        await deviceLogin.resumeIfPending();
        await browsish.resumeLoginIfPending();
        const { session: current } = await store.read();
        if (current) {
          if (connection.status === "disconnected") void connection.ensureConnected();
          else connection.checkHealth();
        }
        return;
      }
      case "auth_start_device":
        await deviceLogin.start();
        return;
      case "auth_cancel_device":
        await deviceLogin.cancel();
        return;
      case "auth_logout":
        await signOut();
        return;
      case "tab_attach":
        await requireSession("Sign in first to share a tab.");
        await sharedTabs.attach(request.tab);
        return;
      case "tab_detach":
        requireChosenSharing();
        await sharedTabs.detach(request.tabId, { clearOverlay: true });
        return;
      case "tab_detach_all":
        requireChosenSharing();
        await sharedTabs.detachAll();
        return;
      case "set_e2ee_only":
        await setE2eeOnly(request.enabled);
        return;
      case "pair_start": {
        await requireSession("Sign in first to pair a CLI.");
        await store.getOrCreateBrowserIdentity();
        await connection.ensureConnected();
        const now = Date.now();
        await store.savePendingPairing({
          pairingSecret: generatePairingSecret(),
          createdAt: now,
          expiresAt: now + PAIRING_TTL_MS,
          failedAttempts: 0,
        });
        return;
      }
      case "pair_cancel":
        await store.savePendingPairing(null);
        return;
      case "pair_revoke": {
        const { pairedClients } = await store.read();
        await store.savePairedClients(pairedClients.filter((c) => c.keyId !== request.keyId));
        return;
      }
      case "pair_revoke_all":
        await store.savePairedClients([]);
        return;
      case "dismiss_device_notices": {
        const { knownCertifiedDevices } = await store.read();
        await store.saveKnownCertifiedDevices(knownCertifiedDevices.map((d) => ({ ...d, unseen: false })));
        return;
      }
      case "browsish_auth_start":
        await browsish.startLogin();
        return;
      case "browsish_auth_cancel":
        await browsish.cancelLogin();
        return;
      case "browsish_auth_logout":
        await browsish.signOut();
        return;
      case "browsish_warm":
        void browsish.warm();
        return;
      case "browsish_handoff":
        await browsish.handoff(request.payload);
        return;
      case "browsish_handoff_tab":
        await browsish.handoffTab(request.tab, request.handoffId);
        return;
      case "browsish_handoff_status":
        return browsish.getProgress(request.handoffId);
      case "browsish_handoff_cancel":
        browsish.cancelHandoff(request.handoffId);
        return browsish.getProgress(request.handoffId);
      case "browsish_handoff_retry":
        return browsish.retryHandoff(request.handoffId);
      case "iframe_origin_granted":
        await sharedTabs.handleHostPermissionsAdded([request.pattern]);
        return;
    }
  };

  return {
    snapshot,
    async handle(request) {
      try {
        const requestedHandoff = await perform(request);
        return { ok: true, data: await snapshot(requestedHandoff) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
