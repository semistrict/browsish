import { buildBrowserDeviceKeys } from "@loopin/protocol";
import {
  BouncerDeviceClient,
  BouncerError,
  type BouncerAuthResult,
} from "@bouncer/client/device";
import { BouncerTokenClient } from "@bouncer/client/token";
import { isDelegatedSession, isDeviceSession, type AgentSession, type DeviceSession } from "../state/store";
import type { AgentContext } from "./context";

/** Refresh this long before the session's access token expires. */
const SESSION_REFRESH_MARGIN_MS = 60_000;
/** Renew the 24h Bouncer device certificate when under 1 hour remains. */
const CERT_REFRESH_MARGIN_MS = 60 * 60_000;

/**
 * Whether Bouncer (through loopin's backend) refused the request for good: a denied, expired, or
 * ended login or session. Network failures and 5xx answers are worth retrying instead.
 */
export function isRefusal(err: unknown): boolean {
  return err instanceof BouncerError && err.status !== undefined && err.status < 500;
}

export function authResultToDeviceSession(
  result: BouncerAuthResult,
  delegatedResources?: readonly string[],
): DeviceSession {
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

function deviceSessionDue(session: DeviceSession, now: number): boolean {
  return (
    session.expiresAt - now <= SESSION_REFRESH_MARGIN_MS ||
    session.deviceCertExp * 1000 - now <= CERT_REFRESH_MARGIN_MS
  );
}

export interface SessionManager {
  /** Direct-to-Bouncer keyed device client (CORS *, zero host_permissions, signs device_cert). */
  readonly deviceBouncer: BouncerDeviceClient;
  /** The stored session, refreshed first when close to expiry; null when signed out or ended. */
  getValidSession(): Promise<AgentSession | null>;
  /** Refreshes a device session whose token or certificate is about to expire. */
  refreshIfDue(): Promise<void>;
  /** Best-effort remote sign-out of `session`. */
  revoke(session: AgentSession): Promise<void>;
}

export function createSessionManager(
  ctx: AgentContext,
  onDeviceSessionRefreshed: (session: DeviceSession) => void,
): SessionManager {
  const { store, config } = ctx;
  const deviceBouncer = new BouncerDeviceClient({
    clientId: config.backendUrl,
    issuer: config.bouncerIssuer,
  });
  /** Legacy web-layer token client (only used to refresh/logout pre-0.6.0 TokenSessions). */
  const legacyBouncer = new BouncerTokenClient({ appOrigin: config.backendUrl });

  const refreshWith = async (
    refresh: () => Promise<AgentSession>,
    endedMessage: string,
  ): Promise<AgentSession | null> => {
    try {
      const next = await refresh();
      await store.saveSession(next);
      return next;
    } catch (err) {
      if (isRefusal(err)) {
        await store.saveSession(null);
        ctx.lastError = endedMessage;
      } else {
        ctx.lastError = "Unable to refresh your session. Please check your connection.";
      }
      return null;
    }
  };

  const refresh = async (): Promise<AgentSession | null> => {
    const { session } = await store.read();
    const externalAuth = ctx.platform.externalAuth;

    if (!session) {
      if (!externalAuth) return null;
      try {
        const fetched = await externalAuth.fetchSession();
        if (fetched) {
          await store.saveSession(fetched);
          ctx.lastError = null;
        }
        return fetched;
      } catch {
        return null;
      }
    }

    if (isDelegatedSession(session)) {
      if (session.expiresAt - Date.now() > SESSION_REFRESH_MARGIN_MS) return session;
      if (!externalAuth) return null;
      try {
        const fetched = await externalAuth.fetchSession();
        await store.saveSession(fetched);
        if (fetched) ctx.lastError = null;
        return fetched;
      } catch {
        return session.expiresAt > Date.now() ? session : null;
      }
    }

    if (isDeviceSession(session)) {
      if (!deviceSessionDue(session, Date.now())) return session;
      const next = await refreshWith(async () => {
        const identity = await store.getOrCreateBrowserIdentity();
        const refreshed = await deviceBouncer.refresh({
          refreshToken: session.refreshToken,
          deviceKeys: buildBrowserDeviceKeys(identity),
        });
        return authResultToDeviceSession(refreshed, session.delegatedResources);
      }, "Your loopin device session ended. Please sign in again.");
      if (next && isDeviceSession(next)) onDeviceSessionRefreshed(next);
      return next;
    }

    // Legacy pre-0.6.0 TokenSession
    if (session.refreshAt * 1000 - Date.now() > SESSION_REFRESH_MARGIN_MS) return session;
    return refreshWith(
      () => legacyBouncer.refresh(session.token),
      "Your loopin session has ended. Please sign in again.",
    );
  };

  let refreshInFlight: Promise<AgentSession | null> | null = null;

  const getValidSession = async (): Promise<AgentSession | null> => {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = refresh();
    try {
      return await refreshInFlight;
    } finally {
      refreshInFlight = null;
    }
  };

  return {
    deviceBouncer,
    getValidSession,

    async refreshIfDue() {
      const { session } = await store.read();
      if (!session) return;
      if (isDeviceSession(session) && deviceSessionDue(session, Date.now())) {
        await getValidSession();
      } else if (
        isDelegatedSession(session) &&
        session.expiresAt - Date.now() <= SESSION_REFRESH_MARGIN_MS
      ) {
        await getValidSession();
      }
    },

    async revoke(session) {
      if (isDelegatedSession(session)) return;
      try {
        if (isDeviceSession(session)) {
          await deviceBouncer.revoke(session.refreshToken);
        } else {
          await legacyBouncer.logout(session.token);
        }
      } catch {
        // Best-effort remote revocation
      }
    },
  };
}
