import type { AgentRequest, AgentResponse, BrowsishHandoffProgress } from "../agent-api";

/** What the host page (`handoff.html`) provides so the shared handoff view can run in it. */
export interface HandoffPageHost {
  /** URL of the 48px loopin icon shown in the header. */
  readonly brandIconUrl: string;
  /** The handoff ID from the page URL (`?id=...`), or null if absent. */
  readonly handoffId: string | null;
  /** Sends a request to the agent core and returns its response. */
  request(request: AgentRequest): Promise<AgentResponse>;
  /** Subscribes to live handoff progress pushes from the agent core. */
  onProgress(listener: (progress: BrowsishHandoffProgress) => void): () => void;
  /** Navigates this tab to `url` (fallback if the background didn't navigate it directly). */
  navigate(url: string): void;
  /** Closes this tab. */
  close(): void;
}
