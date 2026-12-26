/** Messages between the popup UI and the agent core, carried by the host's `AgentChannel`. */
import type { HandoffSessionResponse, SessionHandoffPayload } from "@loopin/protocol";
import type { UpgradeRequiredInfo } from "./core/ws-protocol";
import type { TabAccessModel, TabSharingModel } from "./platform";
import type { AgentState, PendingDeviceLogin, TabDescriptor } from "./state/store";

export type { UpgradeRequiredInfo };

export type WsConnectionStatus = "disconnected" | "connecting" | "connected";

export interface LastBrowsishHandoff {
  url: string;
  openUrl: string;
  seeded: HandoffSessionResponse["seeded"];
  warnings: string[];
  at: number;
}

export type BrowsishHandoffStage =
  | "capturing"
  | "connecting"
  | "uploading"
  | "opening"
  | "done"
  | "error"
  | "cancelled";

export interface BrowsishHandoffCapturedCounts {
  cookies: number;
  localStorage: number;
  sessionStorage: number;
  indexedDbDatabases: number;
}

export interface BrowsishHandoffProgress {
  handoffId: string;
  stage: BrowsishHandoffStage;
  startedAt: number;
  stageStartedAt: number;
  updatedAt: number;
  sourceTab: TabDescriptor;
  handoffTabId?: number;
  handoffWindowId?: number;
  captured?: BrowsishHandoffCapturedCounts;
  openUrl?: string;
  seeded?: HandoffSessionResponse["seeded"];
  warnings?: string[];
  error?: string;
  needsAuth?: boolean;
}

export type AgentRequest =
  | { type: "get_state" }
  | { type: "auth_start_device" }
  | { type: "auth_cancel_device" }
  | { type: "auth_logout" }
  | { type: "local_enable"; localRelayUrl?: string }
  | { type: "local_disable" }
  | { type: "cloud_enable" }
  | { type: "local_set_url"; localRelayUrl: string }
  | { type: "local_prepare_copy" }
  | { type: "tab_attach"; tab: TabDescriptor }
  /** Resumes a paused share if the browser gives access again. Never shares a tab anew. */
  | { type: "tab_resume"; tabId: number }
  | { type: "tab_detach"; tabId: number }
  | { type: "tab_detach_all" }
  | { type: "set_e2ee_only"; enabled: boolean }
  | { type: "pair_start" }
  | { type: "pair_cancel" }
  | { type: "pair_revoke"; keyId: string }
  | { type: "pair_revoke_all" }
  | { type: "dismiss_device_notices" }
  | { type: "dismiss_access_removals" }
  | { type: "browsish_auth_start" }
  | { type: "browsish_auth_cancel" }
  | { type: "browsish_auth_logout" }
  | { type: "browsish_warm" }
  | { type: "browsish_handoff"; payload: SessionHandoffPayload }
  | { type: "browsish_handoff_tab"; tab: TabDescriptor; handoffId?: string }
  | { type: "browsish_handoff_status"; handoffId: string }
  | { type: "browsish_handoff_cancel"; handoffId: string }
  | { type: "browsish_handoff_retry"; handoffId: string }
  | { type: "iframe_origin_granted"; pattern: string };

/** Every request answers with the agent's state after handling it, or the reason it failed. */
export type AgentResponse = { ok: true; data: AgentStateSnapshot } | { ok: false; error: string };

export interface SessionSummary {
  /** When the access token runs out, in epoch milliseconds. */
  expiresAt: number;
}

export interface ActivePairingSnapshot {
  token: string;
  command: string;
  expiresAt: number;
}

export interface AgentStateSnapshot
  extends Omit<AgentState, "pendingPairing" | "browsishSession" | "session"> {
  /** The signed-in session without its tokens, which never leave the agent; null when signed out. */
  session: SessionSummary | null;
  backendUrl: string;
  bouncerIssuer: string;
  browsishUrl: string;
  browsishSignedIn: boolean;
  pendingBrowsishLogin: PendingDeviceLogin | null;
  lastBrowsishHandoff: LastBrowsishHandoff | null;
  /** Currently in-flight Browsish handoff, if any (shared across popup reopens). */
  activeBrowsishHandoff?: BrowsishHandoffProgress | null;
  /** Specific handoff progress returned for status/cancel/retry requests. */
  browsishHandoff?: BrowsishHandoffProgress | null;
  mcpUrl: string;
  browserName: string;
  tabAccess: TabAccessModel;
  tabSharing: TabSharingModel;
  wsStatus: WsConnectionStatus;
  lastError: string | null;
  /** Set while the backend refuses this loopin release; the popup asks the user to update. */
  upgradeRequired: UpgradeRequiredInfo | null;
  deviceCertified: boolean;
  browserFingerprint: string | null;
  activePairing: ActivePairingSnapshot | null;
}
