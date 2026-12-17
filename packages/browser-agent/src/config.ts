import { DEFAULT_BROWSISH_URL } from "@loopin/protocol";

/** Which loopin backend, Browsish server, and Bouncer issuer the agent talks to. */
export interface AgentConfig {
  /** loopin backend origin, without a trailing slash. */
  backendUrl: string;
  /** Bouncer OAuth issuer origin, without a trailing slash. */
  bouncerIssuer: string;
  /** Browsish origin for remote session handoff, without a trailing slash. */
  browsishUrl: string;
}

export const DEFAULT_BACKEND_URL = "https://loopin.semistrict.com";
export const DEFAULT_BOUNCER_ISSUER = "https://bouncer.semistrict.com";
export { DEFAULT_BROWSISH_URL };

const stripTrailingSlashes = (url: string): string => url.replace(/\/+$/, "");

/** Fills unset (or empty) values with the production defaults and normalizes trailing slashes. */
export function resolveAgentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    backendUrl: stripTrailingSlashes(overrides.backendUrl || DEFAULT_BACKEND_URL),
    bouncerIssuer: stripTrailingSlashes(overrides.bouncerIssuer || DEFAULT_BOUNCER_ISSUER),
    browsishUrl: stripTrailingSlashes(overrides.browsishUrl || DEFAULT_BROWSISH_URL),
  };
}
