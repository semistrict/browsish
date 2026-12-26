import { startAgent } from "@loopin/browser-agent";
import { createLoopinHost } from "./browsish-host";
import { createChromePlatform } from "./chrome-platform";

const embeddedBrowsish = import.meta.env.VITE_LOOPIN_EMBEDDED_BROWSISH === "1";

// Synchronously at the top level, so Chrome wakes this service worker for the agent's listeners.
const agent = startAgent(createChromePlatform({ embeddedBrowsish }), {
  backendUrl: import.meta.env.VITE_BACKEND_URL,
  bouncerIssuer: import.meta.env.VITE_BOUNCER_ISSUER,
  browsishUrl: import.meta.env.VITE_BROWSISH_URL,
});

if (embeddedBrowsish) Object.assign(globalThis, { loopinHost: createLoopinHost(agent) });
