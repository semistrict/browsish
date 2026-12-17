/**
 * The loopin agent release this core implements, reported to the backend as `/ws?v=` for its
 * minimum-version ratchet and per-command capability checks (e.g. `browser_done` needs 0.7.0).
 *
 * It is the Chrome extension's version: the extension ships exactly this core, and every other
 * host running it (the Mac app) speaks the same wire protocol, so they report the same release.
 * The extension's manifest test pins `manifest.json`'s version to this constant; bump both together.
 */
export const AGENT_VERSION = "0.13.1";
