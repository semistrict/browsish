/**
 * Browsish E2EE session handoff: Bouncer device login scoped to Browsish + client-side
 * ECDH-P256 / HKDF-SHA-256 / AES-256-GCM sealing + opaque upload to `/api/handoff/session`.
 */
import {
  BouncerDeviceClient,
  deviceKeysFingerprint,
  mlDsaDeviceProofSigner,
} from "@bouncer/client/device";
import {
  HandoffPubkeyResponseSchema,
  HandoffSessionResponseSchema,
  base64UrlDecode,
  buildBrowserDeviceKeys,
  hasDelegatedResource,
  sealSessionHandoffEnvelope,
  type HandoffPubkeyResponse,
  type HandoffSessionResponse,
  type SessionHandoffPayload,
} from "@loopin/protocol";
import type {
  BrowsishHandoffProgress,
  BrowsishHandoffStage,
  LastBrowsishHandoff,
} from "../agent-api";
import type { BrowsishWebAuthResult } from "../platform";
import { isDeviceSession, type DeviceSession, type PendingDeviceLogin, type TabDescriptor } from "../state/store";
import type { AgentContext } from "./context";
import type { DeviceLogin } from "./device-login";
import { authResultToDeviceSession, isRefusal, type SessionManager } from "./session";

const SESSION_REFRESH_MARGIN_MS = 60_000;
const RESUME_POLL_DELAY_MS = 1_500;
const PUBKEY_CACHE_TTL_MS = 45_000;
const HANDOFF_DEDUP_RETENTION_MS = 30_000;
const HANDOFF_PROGRESS_RETENTION_MS = 5 * 60_000;
const HANDOFF_FETCH_TIMEOUT_MS = 120_000;

const IN_FLIGHT_STAGES = new Set<BrowsishHandoffStage>([
  "capturing",
  "connecting",
  "uploading",
  "opening",
]);

export class BrowsishHandoffCancelledError extends Error {
  constructor() {
    super("Browsish handoff was cancelled.");
    this.name = "BrowsishHandoffCancelledError";
  }
}

export interface BrowsishHandoff {
  readonly lastHandoff: LastBrowsishHandoff | null;
  readonly activeHandoff: BrowsishHandoffProgress | null;
  startLogin(): Promise<void>;
  cancelLogin(): Promise<void>;
  resumeLoginIfPending(): Promise<void>;
  signOut(): Promise<void>;
  /** Best-effort pre-warm of Browsish's container + pubkey (e.g. while user approves permission). */
  warm(): Promise<void>;
  handoff(payload: SessionHandoffPayload): Promise<LastBrowsishHandoff>;
  /** Captures `tab`'s session on the host and runs `handoff()`, deduplicated by `handoffId`. */
  handoffTab(tab: TabDescriptor, handoffId?: string): Promise<LastBrowsishHandoff>;
  getProgress(handoffId: string): BrowsishHandoffProgress | null;
  cancelHandoff(handoffId: string): void;
  /** Re-runs a failed or cancelled handoff in place (reusing its open handoff tab when available). */
  retryHandoff(handoffId: string): BrowsishHandoffProgress;
  /** Cancels an in-flight handoff if the user closes its dedicated handoff progress tab. */
  handleTabRemoved(tabId: number): void;
  /**
   * Mints a fresh single-use Bouncer web handoff code (`bhc_...`) for Browsish when opened in
   * the same browser, verifying that `origin` matches the configured Browsish origin.
   */
  createWebHandoffCode(origin: string): Promise<BrowsishWebAuthResult>;
  stop(): void;
}

class HandoffAuthError extends Error {
  constructor(message = "UNAUTHORIZED") {
    super(message);
    this.name = "HandoffAuthError";
  }
}

function createHandoffId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err instanceof BrowsishHandoffCancelledError);
}

function isAuthRelatedError(err: unknown): boolean {
  if (err instanceof HandoffAuthError) return true;
  if (!(err instanceof Error)) return false;
  return /sign in to browsish|browsish session expired/i.test(err.message);
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new BrowsishHandoffCancelledError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new BrowsishHandoffCancelledError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function createTimedSignal(parent?: AbortSignal, timeoutMs = HANDOFF_FETCH_TIMEOUT_MS): {
  signal: AbortSignal;
  cleanup: () => void;
  didTimeout: () => boolean;
} {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort();
  if (parent) {
    if (parent.aborted) {
      controller.abort();
    } else {
      parent.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}

async function readErrorBody(res: Response): Promise<{ error?: string; code?: string }> {
  try {
    const data = (await res.json()) as { error?: unknown; code?: unknown };
    return {
      error: typeof data?.error === "string" ? data.error : undefined,
      code: typeof data?.code === "string" ? data.code : undefined,
    };
  } catch {
    return {};
  }
}

export function createBrowsishHandoff(
  ctx: AgentContext,
  deps: { session?: SessionManager; deviceLogin?: DeviceLogin } = {},
): BrowsishHandoff {
  const { store, config, platform } = ctx;
  const browsishBouncer = new BouncerDeviceClient({
    clientId: config.browsishUrl,
    issuer: config.bouncerIssuer,
  });

  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let polling = false;
  let refreshInFlight: Promise<string | null> | null = null;
  let cachedDelegatedToken: { accessToken: string; expiresAt: number } | null = null;
  let lastHandoff: LastBrowsishHandoff | null = null;
  let cachedPubkey: { pubkey: HandoffPubkeyResponse; fetchedAt: number } | null = null;
  let warmPubkeyInFlight: Promise<HandoffPubkeyResponse> | null = null;

  /** Deduplicates concurrent `onAdded` + popup fallback triggers for the same `handoffId`. */
  const handoffsById = new Map<string, Promise<LastBrowsishHandoff>>();
  const progressById = new Map<string, BrowsishHandoffProgress>();
  const controllersById = new Map<string, AbortController>();
  const handoffIdByTabId = new Map<number, string>();
  const pruneTimersById = new Map<string, ReturnType<typeof setTimeout>>();

  const stop = () => {
    polling = false;
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    for (const controller of controllersById.values()) {
      controller.abort();
    }
    controllersById.clear();
    handoffIdByTabId.clear();
    for (const timer of pruneTimersById.values()) {
      clearTimeout(timer);
    }
    pruneTimersById.clear();
  };

  const scheduleProgressPrune = (handoffId: string) => {
    const existing = pruneTimersById.get(handoffId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      pruneTimersById.delete(handoffId);
      if (!controllersById.has(handoffId)) {
        const current = progressById.get(handoffId);
        if (current?.handoffTabId !== undefined && handoffIdByTabId.get(current.handoffTabId) === handoffId) {
          handoffIdByTabId.delete(current.handoffTabId);
        }
        progressById.delete(handoffId);
      }
    }, HANDOFF_PROGRESS_RETENTION_MS);
    pruneTimersById.set(handoffId, timer);
  };

  const setProgress = (
    handoffId: string,
    patch: Partial<BrowsishHandoffProgress>,
  ): BrowsishHandoffProgress | null => {
    const prev = progressById.get(handoffId);
    if (!prev) return null;
    const now = Date.now();
    const stageChanged = patch.stage !== undefined && patch.stage !== prev.stage;
    const next: BrowsishHandoffProgress = {
      ...prev,
      ...patch,
      updatedAt: now,
      stageStartedAt: stageChanged ? now : prev.stageStartedAt,
    };
    progressById.set(handoffId, next);
    platform.notifyBrowsishHandoffProgress?.(next);
    return next;
  };

  const getActiveHandoff = (): BrowsishHandoffProgress | null => {
    let latest: BrowsishHandoffProgress | null = null;
    for (const progress of progressById.values()) {
      if (!IN_FLIGHT_STAGES.has(progress.stage)) continue;
      if (!latest || progress.updatedAt > latest.updatedAt) {
        latest = progress;
      }
    }
    return latest;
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
    const { pendingBrowsishLogin: pending } = await store.read();
    if (!pending) {
      stop();
      return;
    }
    if (Date.now() > pending.startedAt + pending.expiresIn * 1000) {
      await store.savePendingBrowsishLogin(null);
      ctx.lastError = "Browsish sign-in code expired. Please try again.";
      stop();
      return;
    }

    let nextDelayMs = Math.max(2, pending.interval) * 1000;
    try {
      const identity = await store.getOrCreateBrowserIdentity();
      const poll = await browsishBouncer.pollDeviceLoginOnce({
        deviceCode: pending.deviceCode,
        intervalSec: pending.interval,
        deviceKeys: buildBrowserDeviceKeys(identity),
      });
      if (poll.status === "approved") {
        await store.saveBrowsishSession(authResultToDeviceSession(poll.result));
        await store.savePendingBrowsishLogin(null);
        ctx.lastError = null;
        stop();
        return;
      }
      if (poll.intervalSec !== pending.interval) {
        await store.savePendingBrowsishLogin({ ...pending, interval: poll.intervalSec });
        nextDelayMs = Math.max(2, poll.intervalSec) * 1000;
      }
    } catch (err) {
      if (isRefusal(err)) {
        ctx.lastError = err instanceof Error ? err.message : "Browsish sign-in failed.";
        await store.savePendingBrowsishLogin(null);
        stop();
        return;
      }
      ctx.lastError = "Unable to complete Browsish sign-in. Retrying…";
    }
    scheduleNextPoll(nextDelayMs);
  };

  const exchangeDelegatedAccessToken = async (force: boolean): Promise<string | null> => {
    if (!deps.session) return null;
    if (!force && cachedDelegatedToken && cachedDelegatedToken.expiresAt - Date.now() > SESSION_REFRESH_MARGIN_MS) {
      return cachedDelegatedToken.accessToken;
    }
    const { session: stored } = await store.read();
    if (!isDeviceSession(stored) || !hasDelegatedResource(stored.delegatedResources, config.browsishUrl)) {
      cachedDelegatedToken = null;
      return null;
    }
    const live = (await deps.session.getValidSession()) ?? stored;
    if (!isDeviceSession(live) || !hasDelegatedResource(live.delegatedResources, config.browsishUrl)) {
      cachedDelegatedToken = null;
      return null;
    }
    try {
      const exchanged = await deps.session.deviceBouncer.exchangeForApp({
        refreshToken: live.refreshToken,
        resource: config.browsishUrl,
      });
      cachedDelegatedToken = {
        accessToken: exchanged.accessToken,
        expiresAt: Date.now() + exchanged.expiresIn * 1000,
      };
      return exchanged.accessToken;
    } catch (err) {
      cachedDelegatedToken = null;
      if (isRefusal(err)) return null;
      throw new Error("Unable to authenticate with Browsish. Please check your connection.");
    }
  };

  /**
   * Mints a fresh single-use Bouncer web session handoff code (`bhc_...`) for `targetOrigin`
   * using the active unified Loopin session's Browsish cross-app delegation.
   */
  const mintHandoffCode = async (
    targetOrigin: string,
    signal?: AbortSignal,
  ): Promise<BrowsishWebAuthResult> => {
    if (!deps.session) return { ok: false, reason: "not_signed_in" };
    let parsedTarget: URL;
    let browsishOrigin: string;
    try {
      parsedTarget = new URL(targetOrigin);
      browsishOrigin = new URL(config.browsishUrl).origin;
    } catch {
      return { ok: false, reason: "origin_mismatch" };
    }
    if (parsedTarget.origin !== browsishOrigin) {
      return { ok: false, reason: "origin_mismatch" };
    }

    const state = await store.read();
    if (state.connectionMode !== "cloud" || !state.session) {
      return { ok: false, reason: "not_signed_in" };
    }
    const stored = state.session;
    if (!isDeviceSession(stored) || !hasDelegatedResource(stored.delegatedResources, config.browsishUrl)) {
      return { ok: false, reason: "not_delegated" };
    }
    const live = await deps.session.getValidSession();
    if (!live) {
      return { ok: false, reason: "not_signed_in" };
    }
    if (!isDeviceSession(live) || !hasDelegatedResource(live.delegatedResources, config.browsishUrl)) {
      return { ok: false, reason: "not_delegated" };
    }

    try {
      const { code } = await deps.session.deviceBouncer.createHandoffCode({
        refreshToken: live.refreshToken,
        resource: browsishOrigin,
        signal,
      });
      return { ok: true, code };
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) {
        throw new BrowsishHandoffCancelledError();
      }
      return { ok: false, reason: "error" };
    }
  };

  /**
   * Turns a Browsish `openUrl` (e.g. `https://browsish.semistrict.com/b/`) into a single-use
   * authenticated `/auth/handoff?code=bhc_...&return_to=...` launch URL using the user's unified
   * Loopin session, so opening the tab signs the browser directly into Browsish without a second
   * login screen. Falls back to `openUrl` if no delegated Loopin session is present or minting
   * fails for a non-cancellation reason.
   */
  const buildAuthenticatedOpenUrl = async (
    openUrl: string,
    signal?: AbortSignal,
  ): Promise<string> => {
    let parsedOpen: URL;
    try {
      parsedOpen = new URL(openUrl);
    } catch {
      return openUrl;
    }
    const minted = await mintHandoffCode(parsedOpen.origin, signal);
    if (!minted.ok) return openUrl;
    const returnTo = `${parsedOpen.pathname}${parsedOpen.search}${parsedOpen.hash}` || "/b/";
    const handoffUrl = new URL("/auth/handoff", parsedOpen.origin);
    handoffUrl.searchParams.set("code", minted.code);
    handoffUrl.searchParams.set("return_to", returnTo);
    return handoffUrl.toString();
  };

  const refreshLegacySession = async (force: boolean): Promise<DeviceSession | null> => {
    const { browsishSession } = await store.read();
    if (!browsishSession) return null;
    if (!force && browsishSession.expiresAt - Date.now() > SESSION_REFRESH_MARGIN_MS) {
      return browsishSession;
    }
    try {
      const identity = await store.getOrCreateBrowserIdentity();
      const refreshed = await browsishBouncer.refresh({
        refreshToken: browsishSession.refreshToken,
        deviceKeys: buildBrowserDeviceKeys(identity),
      });
      const next = authResultToDeviceSession(refreshed);
      await store.saveBrowsishSession(next);
      return next;
    } catch (err) {
      if (isRefusal(err)) {
        await store.saveBrowsishSession(null);
        return null;
      }
      throw new Error("Unable to refresh your Browsish session. Please check your connection.");
    }
  };

  const resolveAccessToken = async (force: boolean): Promise<string | null> => {
    const delegated = await exchangeDelegatedAccessToken(force);
    if (delegated) return delegated;
    const legacy = await refreshLegacySession(force);
    return legacy?.accessToken ?? null;
  };

  const getValidAccessToken = async (forceRefresh = false): Promise<string> => {
    if (!forceRefresh && refreshInFlight) {
      const existing = await refreshInFlight;
      if (!existing) throw new HandoffAuthError("Sign in to Browsish first to hand off this tab.");
      return existing;
    }
    refreshInFlight = resolveAccessToken(forceRefresh);
    try {
      const result = await refreshInFlight;
      if (!result) throw new HandoffAuthError("Sign in to Browsish first to hand off this tab.");
      return result;
    } finally {
      refreshInFlight = null;
    }
  };

  const fetchPubkey = async (accessToken: string, parentSignal?: AbortSignal): Promise<HandoffPubkeyResponse> => {
    const timed = createTimedSignal(parentSignal);
    try {
      const res = await fetch(`${config.browsishUrl}/api/handoff/pubkey`, {
        method: "GET",
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: timed.signal,
      });
      if (res.status === 401) {
        throw new HandoffAuthError("UNAUTHORIZED");
      }
      if (!res.ok) {
        const body = await readErrorBody(res);
        throw new Error(body.error ?? `Browsish pubkey request failed (${res.status})`);
      }
      const parsed = HandoffPubkeyResponseSchema.parse(await res.json());
      cachedPubkey = { pubkey: parsed, fetchedAt: Date.now() };
      return parsed;
    } catch (err) {
      if (timed.didTimeout()) {
        throw new Error("Timed out waiting for your Browsish container to start. Please try again.");
      }
      if (parentSignal?.aborted) {
        throw new BrowsishHandoffCancelledError();
      }
      throw err;
    } finally {
      timed.cleanup();
    }
  };

  const acquirePubkey = async (
    accessToken: string,
    options: { allowCache: boolean; signal?: AbortSignal },
  ): Promise<HandoffPubkeyResponse> => {
    if (options.allowCache) {
      if (cachedPubkey && Date.now() - cachedPubkey.fetchedAt < PUBKEY_CACHE_TTL_MS) {
        return cachedPubkey.pubkey;
      }
      if (warmPubkeyInFlight) {
        try {
          return await raceWithSignal(warmPubkeyInFlight, options.signal);
        } catch (err) {
          if (options.signal?.aborted) throw new BrowsishHandoffCancelledError();
          // Warm failed (e.g. token refreshed since); fall through to a fresh pubkey fetch.
        }
      }
    }
    return fetchPubkey(accessToken, options.signal);
  };

  const postEnvelope = async (
    accessToken: string,
    payload: SessionHandoffPayload,
    pubkey: HandoffPubkeyResponse,
    parentSignal?: AbortSignal,
  ): Promise<{ ok: true; data: HandoffSessionResponse } | { ok: false; retry: "key_mismatch" | "auth" }> => {
    const envelope = await sealSessionHandoffEnvelope({
      payload,
      serverKeyId: pubkey.keyId,
      serverPublicKey: pubkey.publicKey,
    });
    if (parentSignal?.aborted) throw new BrowsishHandoffCancelledError();
    const timed = createTimedSignal(parentSignal);
    try {
      const res = await fetch(`${config.browsishUrl}/api/handoff/session`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ envelope, context: "default" }),
        signal: timed.signal,
      });
      if (res.status === 401) {
        return { ok: false, retry: "auth" };
      }
      if (res.status === 409) {
        const body = await readErrorBody(res);
        if (body.code === "KEY_MISMATCH") {
          cachedPubkey = null;
          return { ok: false, retry: "key_mismatch" };
        }
        throw new Error(body.error ?? "Browsish handoff conflict (409)");
      }
      if (!res.ok) {
        const body = await readErrorBody(res);
        throw new Error(body.error ?? `Browsish handoff failed (${res.status})`);
      }
      const parsed = HandoffSessionResponseSchema.parse(await res.json());
      return { ok: true, data: parsed };
    } catch (err) {
      if (timed.didTimeout()) {
        throw new Error("Timed out transferring your session to Browsish. Please try again.");
      }
      if (parentSignal?.aborted) {
        throw new BrowsishHandoffCancelledError();
      }
      throw err;
    } finally {
      timed.cleanup();
    }
  };

  /** Fetches a valid access token + container pubkey, retrying once on 401 via token refresh. */
  const prepareSessionAndPubkey = async (
    options: { allowCache: boolean; signal?: AbortSignal },
  ): Promise<{ accessToken: string; pubkey: HandoffPubkeyResponse }> => {
    let accessToken = await raceWithSignal(getValidAccessToken(false), options.signal);
    try {
      const pubkey = await acquirePubkey(accessToken, options);
      return { accessToken, pubkey };
    } catch (err) {
      if (err instanceof HandoffAuthError) {
        accessToken = await raceWithSignal(getValidAccessToken(true), options.signal);
        try {
          const pubkey = await fetchPubkey(accessToken, options.signal);
          return { accessToken, pubkey };
        } catch (retryErr) {
          if (retryErr instanceof HandoffAuthError) {
            cachedDelegatedToken = null;
            await store.saveBrowsishSession(null);
            throw new HandoffAuthError("Your Browsish session expired. Click Connect to sign in again.");
          }
          throw retryErr;
        }
      }
      throw err;
    }
  };

  /** Uploads a captured payload given an already-prepared access token + pubkey, handling 409 and 401 retries. */
  const uploadPayload = async (
    payload: SessionHandoffPayload,
    initial: { accessToken: string; pubkey: HandoffPubkeyResponse },
    signal?: AbortSignal,
  ): Promise<HandoffSessionResponse> => {
    const attemptWithPubkey = async (
      accessToken: string,
      pubkey: HandoffPubkeyResponse,
      allowKeyRetry: boolean,
    ): Promise<HandoffSessionResponse> => {
      const result = await postEnvelope(accessToken, payload, pubkey, signal);
      if (result.ok) return result.data;
      if (result.retry === "key_mismatch" && allowKeyRetry) {
        const freshPubkey = await fetchPubkey(accessToken, signal);
        const second = await postEnvelope(accessToken, payload, freshPubkey, signal);
        if (second.ok) return second.data;
        if (second.retry === "auth") {
          throw new HandoffAuthError("UNAUTHORIZED");
        }
        throw new Error("Browsish rotated its encryption key twice. Please try again.");
      }
      throw new HandoffAuthError("UNAUTHORIZED");
    };

    try {
      return await attemptWithPubkey(initial.accessToken, initial.pubkey, true);
    } catch (err) {
      if (err instanceof HandoffAuthError) {
        const refreshedToken = await raceWithSignal(getValidAccessToken(true), signal);
        try {
          const freshPubkey = await fetchPubkey(refreshedToken, signal);
          return await attemptWithPubkey(refreshedToken, freshPubkey, true);
        } catch (retryErr) {
          if (retryErr instanceof HandoffAuthError) {
            cachedDelegatedToken = null;
            await store.saveBrowsishSession(null);
            throw new HandoffAuthError("Your Browsish session expired. Click Connect to sign in again.");
          }
          throw retryErr;
        }
      }
      throw err;
    }
  };

  const cancelHandoff = (handoffId: string): void => {
    const controller = controllersById.get(handoffId);
    if (controller) {
      controllersById.delete(handoffId);
      controller.abort();
    }
    handoffsById.delete(handoffId);
    const current = progressById.get(handoffId);
    if (current && IN_FLIGHT_STAGES.has(current.stage)) {
      setProgress(handoffId, { stage: "cancelled", error: undefined });
      scheduleProgressPrune(handoffId);
    }
  };

  const startTabHandoff = (
    tab: TabDescriptor,
    providedHandoffId?: string,
    reuse?: { tabId?: number; windowId?: number },
  ): Promise<LastBrowsishHandoff> => {
    const handoffId = providedHandoffId || createHandoffId();
    if (!reuse) {
      const existingById = handoffsById.get(handoffId);
      if (existingById) return existingById;

      // Avoid kicking off a second duplicate handoff for the same source tab while one is running.
      for (const [activeId, progress] of progressById.entries()) {
        if (
          IN_FLIGHT_STAGES.has(progress.stage) &&
          progress.sourceTab.tabId === tab.tabId &&
          handoffsById.has(activeId)
        ) {
          return handoffsById.get(activeId)!;
        }
      }
    }

    const controller = new AbortController();
    controllersById.set(handoffId, controller);
    const pruneTimer = pruneTimersById.get(handoffId);
    if (pruneTimer) {
      clearTimeout(pruneTimer);
      pruneTimersById.delete(handoffId);
    }

    const now = Date.now();
    const initialProgress: BrowsishHandoffProgress = {
      handoffId,
      stage: "capturing",
      startedAt: now,
      stageStartedAt: now,
      updatedAt: now,
      sourceTab: tab,
      ...(reuse?.tabId !== undefined ? { handoffTabId: reuse.tabId } : {}),
      ...(reuse?.windowId !== undefined ? { handoffWindowId: reuse.windowId } : {}),
    };
    progressById.set(handoffId, initialProgress);
    if (reuse?.tabId !== undefined) {
      handoffIdByTabId.set(reuse.tabId, handoffId);
    }
    platform.notifyBrowsishHandoffProgress?.(initialProgress);

    const run = (async (): Promise<LastBrowsishHandoff> => {
      ctx.lastError = null;
      if (!platform.captureTabSession) {
        throw new Error("This browser host does not support Browsish session capture.");
      }

      // Open the dedicated progress tab immediately (when the host supports it) so the user gets
      // instant feedback rather than staring at nothing while capture and container startup run.
      let handoffTabId = reuse?.tabId;
      let handoffWindowId = reuse?.windowId;
      const openTabPromise: Promise<void> =
        handoffTabId === undefined && platform.openBrowsishHandoffTab
          ? platform
              .openBrowsishHandoffTab(handoffId, tab)
              .then((opened) => {
                if (!opened) return;
                handoffTabId = opened.tabId;
                handoffWindowId = opened.windowId;
                handoffIdByTabId.set(opened.tabId, handoffId);
                setProgress(handoffId, {
                  handoffTabId: opened.tabId,
                  handoffWindowId: opened.windowId,
                });
              })
              .catch(() => {
                // Non-fatal: fall back to creating the Browsish tab at the end.
              })
          : Promise.resolve();

      // Overlap local session capture with waking Browsish's remote container & fetching its pubkey.
      // Use a child AbortController for pubkey pre-fetch so aborting it on capture failure doesn't
      // mark the handoff itself as user-cancelled.
      const pubkeyController = new AbortController();
      const onCancel = () => pubkeyController.abort();
      if (controller.signal.aborted) {
        pubkeyController.abort();
      } else {
        controller.signal.addEventListener("abort", onCancel, { once: true });
      }
      let pubkeyReady = false;
      const pubkeyPromise = prepareSessionAndPubkey({
        allowCache: true,
        signal: pubkeyController.signal,
      }).then(
        (value) => {
          pubkeyReady = true;
          return { ok: true as const, value };
        },
        (error) => {
          pubkeyReady = true;
          return { ok: false as const, error };
        },
      );

      const capturePromise = raceWithSignal(platform.captureTabSession(tab), controller.signal).then(
        (payload) => {
          if (!controller.signal.aborted) {
            setProgress(handoffId, {
              captured: {
                cookies: payload.cookies.length,
                localStorage: payload.localStorage.length,
                sessionStorage: payload.sessionStorage.length,
                indexedDbDatabases: payload.indexedDb.length,
              },
              ...(pubkeyReady ? {} : { stage: "connecting" as const }),
            });
          }
          return { ok: true as const, payload };
        },
        (error) => ({ ok: false as const, error }),
      );

      let captureOutcome: Awaited<typeof capturePromise>;
      let pubkeyOutcome: Awaited<typeof pubkeyPromise>;
      try {
        captureOutcome = await capturePromise;
        if (controller.signal.aborted) throw new BrowsishHandoffCancelledError();
        if (!captureOutcome.ok) {
          pubkeyController.abort();
          await pubkeyPromise;
          throw captureOutcome.error;
        }

        pubkeyOutcome = await pubkeyPromise;
        if (controller.signal.aborted) throw new BrowsishHandoffCancelledError();
        if (!pubkeyOutcome.ok) {
          throw pubkeyOutcome.error;
        }
      } finally {
        controller.signal.removeEventListener("abort", onCancel);
      }

      setProgress(handoffId, { stage: "uploading" });
      const response = await uploadPayload(captureOutcome.payload, pubkeyOutcome.value, controller.signal);
      if (controller.signal.aborted) throw new BrowsishHandoffCancelledError();

      const launchUrl = await buildAuthenticatedOpenUrl(response.openUrl, controller.signal);
      if (controller.signal.aborted) throw new BrowsishHandoffCancelledError();

      const completed: LastBrowsishHandoff = {
        url: captureOutcome.payload.url,
        openUrl: response.openUrl,
        seeded: response.seeded,
        warnings: captureOutcome.payload.warnings ?? [],
        at: Date.now(),
      };
      lastHandoff = completed;

      setProgress(handoffId, {
        stage: "opening",
        openUrl: launchUrl,
        seeded: response.seeded,
        warnings: captureOutcome.payload.warnings ?? [],
      });

      await openTabPromise;
      if (controller.signal.aborted) throw new BrowsishHandoffCancelledError();

      if (handoffTabId !== undefined) {
        try {
          await platform.tabs.navigate(handoffTabId, launchUrl);
        } catch {
          if (!controller.signal.aborted) {
            await platform.tabs.create(launchUrl);
          }
        }
      } else {
        await platform.tabs.create(launchUrl);
      }

      if (!controller.signal.aborted) {
        setProgress(handoffId, { stage: "done" });
      }
      return completed;
    })()
      .catch(async (err: unknown) => {
        if (controller.signal.aborted || isAbortError(err)) {
          setProgress(handoffId, { stage: "cancelled", error: undefined });
          throw new BrowsishHandoffCancelledError();
        }
        const message = err instanceof Error ? err.message : String(err);
        setProgress(handoffId, {
          stage: "error",
          error: message,
          needsAuth: isAuthRelatedError(err),
        });
        throw err;
      })
      .finally(() => {
        if (controllersById.get(handoffId) === controller) {
          controllersById.delete(handoffId);
        }
        scheduleProgressPrune(handoffId);
      });

    handoffsById.set(handoffId, run);
    // Keep the settled promise briefly so a late popup fallback sees the same outcome, then prune.
    void run
      .catch(() => undefined)
      .finally(() => {
        setTimeout(() => {
          if (handoffsById.get(handoffId) === run) handoffsById.delete(handoffId);
        }, HANDOFF_DEDUP_RETENTION_MS);
      });
    return run;
  };

  return {
    get lastHandoff() {
      return lastHandoff;
    },

    get activeHandoff() {
      return getActiveHandoff();
    },

    async startLogin() {
      // Unified auth: always run the single Loopin+Browsish Bouncer login so the user never has
      // two separate accounts or device sessions.
      if (deps.deviceLogin) {
        cachedDelegatedToken = null;
        await store.saveBrowsishSession(null);
        await store.savePendingBrowsishLogin(null);
        await deps.deviceLogin.start();
        return;
      }
      const identity = await store.getOrCreateBrowserIdentity();
      const deviceKeys = buildBrowserDeviceKeys(identity);
      const res = await browsishBouncer.startDeviceLogin({
        deviceName: `${platform.browserName} (loopin)`,
        deviceKeys,
        signDeviceProof: mlDsaDeviceProofSigner("ML-DSA-87", base64UrlDecode(identity.signSecretKey)),
      });
      const pending: PendingDeviceLogin = {
        deviceCode: res.device_code,
        userCode: res.user_code,
        verificationUri: res.verification_uri,
        verificationUriComplete: res.verification_uri_complete,
        expiresIn: res.expires_in,
        interval: res.interval,
        deviceFingerprint: res.device_fingerprint ?? (await deviceKeysFingerprint(deviceKeys)),
        startedAt: Date.now(),
      };
      await store.savePendingBrowsishLogin(pending);
      ctx.lastError = null;
      if (platform.openExternalUrl) {
        await platform.openExternalUrl(pending.verificationUriComplete);
      } else {
        await platform.tabs.create(pending.verificationUriComplete);
      }
      startPolling(Math.max(2, pending.interval) * 1000);
    },

    async cancelLogin() {
      stop();
      await store.savePendingBrowsishLogin(null);
      if (deps.deviceLogin) {
        await deps.deviceLogin.cancel();
      }
    },

    async resumeLoginIfPending() {
      const { pendingBrowsishLogin } = await store.read();
      if (pendingBrowsishLogin && !polling) startPolling(RESUME_POLL_DELAY_MS);
    },

    async signOut() {
      stop();
      cachedPubkey = null;
      cachedDelegatedToken = null;
      warmPubkeyInFlight = null;
      const { browsishSession } = await store.read();
      if (browsishSession) {
        try {
          await browsishBouncer.revoke(browsishSession.refreshToken);
        } catch {
          // Best-effort remote revocation
        }
      }
      await store.saveBrowsishSession(null);
      await store.savePendingBrowsishLogin(null);
      lastHandoff = null;
    },

    async warm() {
      if (cachedPubkey && Date.now() - cachedPubkey.fetchedAt < PUBKEY_CACHE_TTL_MS) return;
      if (warmPubkeyInFlight) return;
      const { session, browsishSession } = await store.read();
      const canDelegate =
        isDeviceSession(session) && hasDelegatedResource(session.delegatedResources, config.browsishUrl);
      if (!browsishSession && !canDelegate) return;
      const work = (async () => {
        const accessToken = await getValidAccessToken(false);
        return fetchPubkey(accessToken);
      })();
      warmPubkeyInFlight = work;
      try {
        await work;
      } catch {
        // Best-effort pre-warm; real handoff will surface any actual error.
      } finally {
        if (warmPubkeyInFlight === work) warmPubkeyInFlight = null;
      }
    },

    async handoff(payload) {
      ctx.lastError = null;
      const prepared = await prepareSessionAndPubkey({ allowCache: false });
      const response = await uploadPayload(payload, prepared);
      const launchUrl = await buildAuthenticatedOpenUrl(response.openUrl);

      lastHandoff = {
        url: payload.url,
        openUrl: response.openUrl,
        seeded: response.seeded,
        warnings: payload.warnings ?? [],
        at: Date.now(),
      };
      await platform.tabs.create(launchUrl);
      return lastHandoff;
    },

    handoffTab(tab, handoffId) {
      return startTabHandoff(tab, handoffId);
    },

    getProgress(handoffId) {
      return progressById.get(handoffId) ?? null;
    },

    cancelHandoff,

    retryHandoff(handoffId) {
      const prev = progressById.get(handoffId);
      if (!prev) {
        throw new Error("Handoff session expired. Close this tab and open it from the loopin popup.");
      }
      if (controllersById.has(handoffId)) {
        return prev;
      }
      handoffsById.delete(handoffId);
      void startTabHandoff(prev.sourceTab, handoffId, {
        tabId: prev.handoffTabId,
        windowId: prev.handoffWindowId,
      }).catch(() => undefined);
      return progressById.get(handoffId) ?? prev;
    },

    handleTabRemoved(tabId) {
      const handoffId = handoffIdByTabId.get(tabId);
      if (!handoffId) return;
      handoffIdByTabId.delete(tabId);
      const current = progressById.get(handoffId);
      if (current) {
        setProgress(handoffId, { handoffTabId: undefined, handoffWindowId: undefined });
      }
      if (controllersById.has(handoffId)) {
        cancelHandoff(handoffId);
      }
    },

    createWebHandoffCode(origin) {
      return mintHandoffCode(origin);
    },

    stop,
  };
}
