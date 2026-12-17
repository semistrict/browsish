import type { AgentConfig } from "../config";
import type { BrowserPlatform } from "../platform";
import type { AgentStore } from "../state/store";

/** What every part of the agent core shares. */
export interface AgentContext {
  readonly platform: BrowserPlatform;
  readonly config: AgentConfig;
  readonly store: AgentStore;
  /** The latest user-facing problem, shown in the popup until cleared. */
  lastError: string | null;
}
