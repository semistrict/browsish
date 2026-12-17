/** The hidden agent page: runs the shared loopin agent core for the whole app lifetime. */
import { diagnostics } from "./diagnostics";
import { startAgent } from "@loopin/browser-agent";
import { hostBridge, type SelfCheck } from "./host-bridge";
import { createMacPlatform } from "./mac-platform";

/** Built next to agent.html (vite.page-runtime.config.ts). */
async function loadPageRuntime(): Promise<string> {
  const response = await fetch(new URL("page-runtime.js", document.baseURI));
  if (!response.ok) throw new Error(`Could not load page-runtime.js (HTTP ${response.status})`);
  return response.text();
}

const platform = createMacPlatform({ bridge: hostBridge, coreSlot: window, loadPageRuntime });
const agent = startAgent(platform, {
  backendUrl: import.meta.env.VITE_BACKEND_URL,
  bouncerIssuer: import.meta.env.VITE_BOUNCER_ISSUER,
});

const selfCheck: SelfCheck = async (options) => {
  const { runAgentSelfCheck } = await import("./self-check/agent-check");
  return runAgentSelfCheck({ agent, bridge: hostBridge, diagnostics, options });
};
window.__loopinSelfCheck = selfCheck;
