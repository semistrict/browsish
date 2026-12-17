import { startAgent } from "@loopin/browser-agent";
import { createChromePlatform } from "./chrome-platform";

// Synchronously at the top level, so Chrome wakes this service worker for the agent's listeners.
startAgent(
  createChromePlatform({
    embeddedBrowsish: import.meta.env.VITE_LOOPIN_EMBEDDED_BROWSISH === "1",
    externalAuthUrl: import.meta.env.VITE_LOOPIN_EXTERNAL_AUTH_URL || undefined,
  }),
  {
    backendUrl: import.meta.env.VITE_BACKEND_URL,
    bouncerIssuer: import.meta.env.VITE_BOUNCER_ISSUER,
    browsishUrl: import.meta.env.VITE_BROWSISH_URL,
  },
);
