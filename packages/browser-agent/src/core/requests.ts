/** The popup's requests to the agent, each answered with a fresh state snapshot. */
import {
  derivePreferredBrowserPrefix,
  formatKeyFingerprint,
  formatPairingToken,
  generatePairingSecret,
  hasDelegatedResource,
  normalizeLocalRelayUrl,
} from "@loopin/protocol";
import type {
  ActivePairingSnapshot,
  AgentRequest,
  AgentResponse,
  AgentStateSnapshot,
  BrowsishHandoffProgress,
} from "../agent-api";
import { isAgentActive, isDeviceSession, sessionExpiresAt } from "../state/store";
import type { BrowsishHandoff } from "./browsish";
import type { Connection } from "./connection";
import type { AgentContext } from "./context";
import type { DeviceLogin } from "./device-login";
import type { ActivityIndicators } from "./indicators";
import type { SessionManager } from "./session";
import type { SharedTabs } from "./shared-tabs";

const PAIRING_TTL_MS = 5 * 60_000;

/** Requests of a popup with its own sign-in, which an agent its host signs in refuses. */
const OWN_ACCOUNT_REQUEST = /^(auth|local|cloud|pair|browsish)_|^set_e2ee_only$/;

export interface RequestHandler {
  handle(request: AgentRequest): Promise<AgentResponse>;
  snapshot(): Promise<AgentStateSnapshot>;
  signOut(): Promise<void>;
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
  let returnToLocalOnCancel = false;

  const snapshot = async (
    requestedHandoff?: BrowsishHandoffProgress | null,
  ): Promise<AgentStateSnapshot> => {
    const state = await store.read();
    const { pendingPairing, browsishSession, session: liveSession, ...rest } = state;

    let browserFingerprint: string | null = null;
    let activePairing: ActivePairingSnapshot | null = null;
    let effectivePrefix = state.browserPrefix;

    if (state.connectionMode === "local" && !effectivePrefix) {
      effectivePrefix = derivePreferredBrowserPrefix(await store.getOrCreateBrowserId());
    }

    if (isAgentActive(state)) {
      const identity = await store.getOrCreateBrowserIdentity();
      browserFingerprint =
        state.connectionMode === "cloud" && isDeviceSession(state.session)
          ? state.session.fingerprint
          : await formatKeyFingerprint(identity.keyId);
      if (pendingPairing && effectivePrefix) {
        const token = formatPairingToken({
          browserPrefix: effectivePrefix,
          browserKeyId: identity.keyId,
          pairingSecret: pendingPairing.pairingSecret,
        });
        const command =
          state.connectionMode === "local" ? `loopin pair ${token} --local` : `loopin pair ${token}`;
        activePairing = { token, command, expiresAt: pendingPairing.expiresAt };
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
      session: liveSession && { expiresAt: sessionExpiresAt(liveSession) },
      browserPrefix: effectivePrefix,
      wsStatus: connection.status,
      lastError: ctx.lastError,
      upgradeRequired: connection.upgradeRequired,
      deviceCertified: state.connectionMode === "cloud" && isDeviceSession(state.session),
      browserFingerprint,
      activePairing,
    };
  };

  const disableLocal = async (): Promise<void> => {
    connection.disconnect();
    await store.saveConnectionMode("cloud");
    await sharedTabs.clear();
    await store.saveBrowserPrefix(null);
    await store.savePendingPairing(null);
    ctx.lastError = null;
    await indicators.refresh();
  };

  const enableLocal = async (localRelayUrl?: string): Promise<void> => {
    returnToLocalOnCancel = false;
    deviceLogin.stop();
    await store.savePendingDeviceLogin(null);
    if (localRelayUrl !== undefined) {
      await store.saveLocalRelayUrl(normalizeLocalRelayUrl(localRelayUrl));
    }
    const browserId = await store.getOrCreateBrowserId();
    await store.getOrCreateBrowserIdentity();
    await store.saveBrowserPrefix(derivePreferredBrowserPrefix(browserId));
    await store.saveConnectionMode("local");
    ctx.lastError = null;
    connection.disconnect();
    await sharedTabs.shareOpenTabs();
    void connection.ensureConnected();
    await indicators.refresh();
  };

  const enableCloud = async (): Promise<void> => {
    const state = await store.read();
    const wasLocal = state.connectionMode === "local";
    if (state.session) {
      returnToLocalOnCancel = false;
      connection.disconnect();
      await store.saveConnectionMode("cloud");
      await store.saveBrowserPrefix(null);
      await store.savePendingPairing(null);
      ctx.lastError = null;
      await sharedTabs.shareOpenTabs();
      void connection.ensureConnected();
      await indicators.refresh();
      return;
    }
    // Not signed in yet: switch to cloud sign-in while preserving shared tabs, and remember
    // to return to local mode if the user cancels the Bouncer approval flow.
    returnToLocalOnCancel = wasLocal;
    connection.disconnect();
    await store.saveConnectionMode("cloud");
    await store.saveBrowserPrefix(null);
    await store.savePendingPairing(null);
    ctx.lastError = null;
    await deviceLogin.start();
    await indicators.refresh();
  };

  const ensurePendingPairing = async (): Promise<void> => {
    const state = await store.read();
    if (state.pendingPairing && Date.now() < state.pendingPairing.expiresAt - 30_000) {
      return;
    }
    await store.getOrCreateBrowserIdentity();
    const now = Date.now();
    await store.savePendingPairing({
      pairingSecret: generatePairingSecret(),
      createdAt: now,
      expiresAt: now + PAIRING_TTL_MS,
      failedAttempts: 0,
    });
  };

  const signOut = async (): Promise<void> => {
    const state = await store.read();
    if (state.connectionMode === "local") {
      await disableLocal();
      return;
    }
    deviceLogin.stop();
    await browsish.signOut();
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
    await store.saveAccessRemovals([]);
    ctx.lastError = null;
    await indicators.refresh();
  };

  const setE2eeOnly = async (enabled: boolean): Promise<void> => {
    const state = await store.read();
    await sharedTabs.setE2eeOnly(enabled);
    if (!isAgentActive(state)) return;
    await connection.ensureConnected();
    await sharedTabs.announceAll();
  };

  const requireActive = async (message: string): Promise<void> => {
    if (!isAgentActive(await store.read())) throw new Error(message);
  };

  const requireChosenSharing = (): void => {
    if (platform.tabSharing === "everyTab") {
      throw new Error(`Every tab in ${platform.browserName} is shared; there is nothing to stop.`);
    }
  };

  /** Performs the request's side effects; optionally returns a specific handoff progress for the snapshot. */
  const perform = async (request: AgentRequest): Promise<BrowsishHandoffProgress | null | undefined> => {
    if (platform.hostAccount && OWN_ACCOUNT_REQUEST.test(request.type)) {
      throw new Error(`${platform.browserName} signs loopin in with its own account.`);
    }
    switch (request.type) {
      case "get_state": {
        await deviceLogin.resumeIfPending();
        await browsish.resumeLoginIfPending();
        const state = await store.read();
        if (isAgentActive(state)) {
          if (connection.status === "disconnected") void connection.ensureConnected();
          else connection.checkHealth();
        }
        return;
      }
      case "auth_start_device":
        returnToLocalOnCancel = false;
        await store.saveConnectionMode("cloud");
        await deviceLogin.start();
        return;
      case "auth_cancel_device": {
        await deviceLogin.cancel();
        if (returnToLocalOnCancel) {
          returnToLocalOnCancel = false;
          await enableLocal();
        }
        return;
      }
      case "auth_logout":
        returnToLocalOnCancel = false;
        await signOut();
        return;
      case "local_enable":
        await enableLocal(request.localRelayUrl);
        return;
      case "local_disable":
        returnToLocalOnCancel = false;
        await disableLocal();
        return;
      case "cloud_enable":
        await enableCloud();
        return;
      case "local_set_url": {
        const normalized = normalizeLocalRelayUrl(request.localRelayUrl);
        await store.saveLocalRelayUrl(normalized);
        if ((await store.read()).connectionMode === "local") {
          connection.disconnect();
          void connection.ensureConnected();
        }
        return;
      }
      case "local_prepare_copy": {
        const state = await store.read();
        if (state.connectionMode === "local" && state.pairedClients.length === 0) {
          await ensurePendingPairing();
        }
        return;
      }
      case "tab_attach":
        await requireActive("Sign in or enable local mode first to share a tab.");
        await sharedTabs.attach(request.tab);
        return;
      case "tab_resume":
        await sharedTabs.reconcileTab(request.tabId);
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
        await requireActive("Sign in or enable local mode first to pair a CLI.");
        await store.getOrCreateBrowserIdentity();
        void connection.ensureConnected();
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
      case "dismiss_access_removals":
        await store.saveAccessRemovals([]);
        return;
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
    signOut,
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
