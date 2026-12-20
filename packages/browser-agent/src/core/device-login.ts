/** Bouncer RFC 8628 device login: start, poll until approved, denied or expired. */
import { base64UrlDecode, buildBrowserDeviceKeys, delegationResourcesFor } from "@loopin/protocol";
import {
  deviceKeysFingerprint,
  mlDsaDeviceProofSigner,
  type BouncerDeviceClient,
} from "@bouncer/client/device";
import type { PendingDeviceLogin } from "../state/store";
import type { AgentContext } from "./context";
import { authResultToDeviceSession, isRefusal } from "./session";

/** How soon to resume polling a login that was pending when the agent (re)started. */
const RESUME_POLL_DELAY_MS = 1_500;

export interface DeviceLogin {
  /** Starts a login, opens Bouncer's verification page in a new tab, and begins polling. */
  start(): Promise<void>;
  /** Abandons the pending login. */
  cancel(): Promise<void>;
  /** Resumes polling a login persisted before this agent started, if not already polling. */
  resumeIfPending(): Promise<void>;
  stop(): void;
}

export function createDeviceLogin(
  ctx: AgentContext,
  deps: { deviceBouncer: BouncerDeviceClient; onApproved(): Promise<void> },
): DeviceLogin {
  const { store, platform } = ctx;
  const { deviceBouncer } = deps;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let polling = false;

  const stop = () => {
    polling = false;
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  };

  const scheduleNextPoll = (delayMs: number) => {
    if (!polling) return;
    if (pollTimer !== null) clearTimeout(pollTimer);
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void pollOnce();
    }, delayMs);
  };

  const startPolling = (delayMs: number) => {
    polling = true;
    scheduleNextPoll(delayMs);
  };

  const pollOnce = async (): Promise<void> => {
    if (!polling) return;
    const { pendingDeviceLogin: pending } = await store.read();
    if (!pending) {
      stop();
      return;
    }

    if (Date.now() > pending.startedAt + pending.expiresIn * 1000) {
      await store.savePendingDeviceLogin(null);
      ctx.lastError = "Sign-in code expired. Please try again.";
      stop();
      return;
    }

    let nextDelayMs = Math.max(2, pending.interval) * 1000;

    try {
      const identity = await store.getOrCreateBrowserIdentity();
      const poll = await deviceBouncer.pollDeviceLoginOnce({
        deviceCode: pending.deviceCode,
        intervalSec: pending.interval,
        deviceKeys: buildBrowserDeviceKeys(identity),
      });
      if (poll.status === "approved") {
        await store.saveSession(authResultToDeviceSession(poll.result, pending.delegatedResources));
        await store.savePendingDeviceLogin(null);
        ctx.lastError = null;
        stop();
        await deps.onApproved();
        return;
      }
      if (poll.intervalSec !== pending.interval) {
        // Bouncer asked to slow down: keep the longer interval for every later poll.
        await store.savePendingDeviceLogin({ ...pending, interval: poll.intervalSec });
        nextDelayMs = Math.max(2, poll.intervalSec) * 1000;
      }
    } catch (err) {
      if (isRefusal(err)) {
        ctx.lastError = err instanceof Error ? err.message : "Sign-in failed. Please try again.";
        await store.savePendingDeviceLogin(null);
        stop();
        return;
      }
      ctx.lastError = "Unable to complete sign-in. Retrying...";
    }

    scheduleNextPoll(nextDelayMs);
  };

  return {
    async start() {
      const identity = await store.getOrCreateBrowserIdentity();
      const deviceKeys = buildBrowserDeviceKeys(identity);
      const additionalResources = delegationResourcesFor(ctx.config.backendUrl, ctx.config.browsishUrl);
      const res = await deviceBouncer.startDeviceLogin({
        deviceName: platform.browserName,
        deviceKeys,
        signDeviceProof: mlDsaDeviceProofSigner("ML-DSA-87", base64UrlDecode(identity.signSecretKey)),
        ...(additionalResources.length > 0 ? { additionalResources } : {}),
      });
      const pending: PendingDeviceLogin = {
        deviceCode: res.device_code,
        userCode: res.user_code,
        verificationUri: res.verification_uri,
        verificationUriComplete: res.verification_uri_complete,
        expiresIn: res.expires_in,
        interval: res.interval,
        deviceFingerprint: res.device_fingerprint ?? (await deviceKeysFingerprint(deviceKeys)),
        ...(additionalResources.length > 0 ? { delegatedResources: additionalResources } : {}),
        startedAt: Date.now(),
      };

      await store.savePendingDeviceLogin(pending);
      ctx.lastError = null;
      platform.onDeviceLoginStarted?.(pending);
      if (platform.openExternalUrl) {
        await platform.openExternalUrl(pending.verificationUriComplete);
      } else {
        await platform.tabs.create(pending.verificationUriComplete);
      }
      startPolling(Math.max(2, pending.interval) * 1000);
    },

    async cancel() {
      stop();
      await store.savePendingDeviceLogin(null);
    },

    async resumeIfPending() {
      if (polling) return;
      const { pendingDeviceLogin } = await store.read();
      if (pendingDeviceLogin && !polling) startPolling(RESUME_POLL_DELAY_MS);
    },

    stop,
  };
}
