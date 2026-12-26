/**
 * @loopin/browser-agent — loopin's browser-side agent, independent of the browser hosting it.
 *
 * A host implements `BrowserPlatform` and calls `startAgent(platform)` from its background
 * context; it mounts the popup with `mountPopup` from `@loopin/browser-agent/popup`, and runs
 * the built in-page runtime (`@loopin/browser-agent/page-runtime.js`, or
 * `pageRuntimeViteConfig` from `@loopin/browser-agent/vite`) through its `PageScripting`.
 */
export type { EvaluationSnapshot, EvaluationOutput, EvaluationBridge, ElementAction } from "./page/evaluation-snapshot";
export type { ConnectionMode, DelegatedSession, PendingDeviceLogin, TabDescriptor } from "./state/store";
export type {
  AgentChannel,
  BrowserPlatform,
  BrowserTabs,
  BrowsishWebAuthResult,
  FrameCallResult,
  HostDistribution,
  KeyValueStorage,
  LocalRelayHost,
  PageScripting,
  ScreenshotFormat,
  TabAccessModel,
  TabSharingModel,
  TabChangeInfo,
  TabInfo,
  TabLoadStatus,
  ToolbarIndicator,
  ToolbarIndicatorState,
  Unsubscribe,
} from "./platform";
export type {
  ActivePairingSnapshot,
  AgentRequest,
  AgentResponse,
  AgentStateSnapshot,
  BrowsishHandoffCapturedCounts,
  BrowsishHandoffProgress,
  BrowsishHandoffStage,
  LastBrowsishHandoff,
  SessionSummary,
  UpgradeRequiredInfo,
  WsConnectionStatus,
} from "./agent-api";
export { startAgent, type Agent } from "./core/agent";
export { AGENT_VERSION } from "./version";
export {
  DEFAULT_BACKEND_URL,
  DEFAULT_BOUNCER_ISSUER,
  DEFAULT_BROWSISH_URL,
  resolveAgentConfig,
  type AgentConfig,
} from "./config";
export type { IconDotSpec, ToolbarVisualState, VisualActivityMode } from "./state/activity";
export { PAGE_RUNTIME_VERSION, STOP_EVENT_NAME, type FrameSnapshotData } from "./page/runtime-api";
export { stitchFrameSnapshots } from "./tabs/frame-snapshot";
export { invokePageRuntime, isPageRuntimeCurrent, type WhenRuntimeMissing } from "./page/page-functions";
export {
  createEvaluatePageScripting,
  type EvaluateInPage,
  type EvaluatePageScriptingOptions,
} from "./tabs/evaluate-page-scripting";
