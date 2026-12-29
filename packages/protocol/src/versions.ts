/**
 * Chrome Web Store release registry, semver helpers, and minimum-extension-version ratchet.
 *
 * Every Chrome Web Store release ever deployed is recorded in `CWS_RELEASE_HISTORY` along with
 * its wire profile so back-compat tests exercise all supported releases and ratchet tests verify
 * that versions below `DEFAULT_MIN_EXTENSION_VERSION` (or a higher configured floor) receive a
 * clean Upgrade Required response.
 */

import { pageTextWait, type AgentCommand, type CommandError, type TabCommand, type TabCommandResult } from "./commands";

export const EXTENSION_ID = "bckkdkglbcghhkppcpdigcpgjccdggig" as const;

export const EXTENSION_STORE_URL =
  `https://chromewebstore.google.com/detail/${EXTENSION_ID}` as const;

/**
 * Application-defined WebSocket close code (RFC 6455 range 4000–4999) mirroring HTTP 426
 * Upgrade Required. Sent right after an `upgrade_required` frame so extensions can distinguish
 * a version ratchet rejection from transient network drops and stop reconnecting.
 */
export const WS_CLOSE_UPGRADE_REQUIRED = 4426 as const;

/**
 * Default minimum Chrome extension version accepted by the backend.
 *
 * Ratchet rule: only raise this floor when intentionally dropping support for older CWS
 * releases. Pre-0.3.0 releases (`0.1.0`, `0.2.0`) predated the `@bouncer/client` token-mode
 * cutover and are permanently below the floor.
 */
export const DEFAULT_MIN_EXTENSION_VERSION = "0.3.0" as const;

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
}

const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function parseSemver(version: string): ParsedSemver | null {
  const match = SEMVER_PATTERN.exec(version.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa) throw new Error(`Invalid semver: ${JSON.stringify(a)}`);
  if (!pb) throw new Error(`Invalid semver: ${JSON.stringify(b)}`);
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  return pa.patch - pb.patch;
}

export function isSemverAtLeast(version: string, minimum: string): boolean {
  const parsed = parseSemver(version);
  const minParsed = parseSemver(minimum);
  if (!parsed || !minParsed) return false;
  if (parsed.major !== minParsed.major) return parsed.major > minParsed.major;
  if (parsed.minor !== minParsed.minor) return parsed.minor > minParsed.minor;
  return parsed.patch >= minParsed.patch;
}

export type ExtensionWsAuthMode = "legacy-token" | "session-token" | "access-token";

export interface CwsReleaseProfile {
  /** Exact `manifest.json` version shipped to Chrome Web Store. */
  version: string;
  /** Query parameter used on `/ws` for a fresh sign-in on this release. */
  wsAuthParam: "token" | "session_token" | "access_token";
  /** Whether the release passes `&browser=<uuid>` on `/ws`. */
  sendsBrowserId: boolean;
  /** Whether the release passes `&v=<manifest.version>` on `/ws`. */
  sendsVersionParam: boolean;
  /** Whether the release expects short `<prefix><base32(tabId)>` share IDs and `connected.browserPrefix`. */
  supportsShortShareIds: boolean;
  /** Whether the release implements manual `lp2` PQ E2EE relay (`tabs:clear_plaintext`, `relay:*`). */
  supportsManualE2ee: boolean;
  /** Whether the release implements zero-pairing Bouncer Device Certificates (`peer:announce`). */
  supportsDeviceCertE2ee: boolean;
  /** Whether the release recognizes the `browser_done` command. */
  supportsBrowserDone: boolean;
}

/**
 * Chronological record of every loopin extension release on the Chrome Web Store. Raising the
 * version in the extension's manifest releases it, so its entry belongs in the same commit.
 */
export const CWS_RELEASE_HISTORY: readonly CwsReleaseProfile[] = [
  {
    version: "0.1.0",
    wsAuthParam: "token",
    sendsBrowserId: false,
    sendsVersionParam: false,
    supportsShortShareIds: false,
    supportsManualE2ee: false,
    supportsDeviceCertE2ee: false,
    supportsBrowserDone: false,
  },
  {
    version: "0.2.0",
    wsAuthParam: "token",
    sendsBrowserId: true,
    sendsVersionParam: false,
    supportsShortShareIds: true,
    supportsManualE2ee: false,
    supportsDeviceCertE2ee: false,
    supportsBrowserDone: false,
  },
  {
    version: "0.3.0",
    wsAuthParam: "session_token",
    sendsBrowserId: true,
    sendsVersionParam: false,
    supportsShortShareIds: true,
    supportsManualE2ee: false,
    supportsDeviceCertE2ee: false,
    supportsBrowserDone: false,
  },
  {
    version: "0.4.0",
    wsAuthParam: "session_token",
    sendsBrowserId: true,
    sendsVersionParam: false,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: false,
    supportsBrowserDone: false,
  },
  {
    version: "0.5.0",
    wsAuthParam: "session_token",
    sendsBrowserId: true,
    sendsVersionParam: false,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: false,
    supportsBrowserDone: false,
  },
  {
    version: "0.5.1",
    wsAuthParam: "session_token",
    sendsBrowserId: true,
    sendsVersionParam: false,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: false,
    supportsBrowserDone: false,
  },
  {
    version: "0.6.0",
    wsAuthParam: "access_token",
    sendsBrowserId: true,
    sendsVersionParam: false,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: true,
    supportsBrowserDone: false,
  },
  {
    version: "0.6.1",
    wsAuthParam: "access_token",
    sendsBrowserId: true,
    sendsVersionParam: false,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: true,
    supportsBrowserDone: false,
  },
  {
    version: "0.7.0",
    wsAuthParam: "access_token",
    sendsBrowserId: true,
    sendsVersionParam: false,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: true,
    supportsBrowserDone: true,
  },
  {
    version: "0.8.0",
    wsAuthParam: "access_token",
    sendsBrowserId: true,
    sendsVersionParam: true,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: true,
    supportsBrowserDone: true,
  },
  {
    version: "0.9.0",
    wsAuthParam: "access_token",
    sendsBrowserId: true,
    sendsVersionParam: true,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: true,
    supportsBrowserDone: true,
  },
  {
    version: "0.9.1",
    wsAuthParam: "access_token",
    sendsBrowserId: true,
    sendsVersionParam: true,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: true,
    supportsBrowserDone: true,
  },
  {
    version: "0.10.0",
    wsAuthParam: "access_token",
    sendsBrowserId: true,
    sendsVersionParam: true,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: true,
    supportsBrowserDone: true,
  },
  {
    version: "0.11.0",
    wsAuthParam: "access_token",
    sendsBrowserId: true,
    sendsVersionParam: true,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: true,
    supportsBrowserDone: true,
  },
  {
    version: "0.12.0",
    wsAuthParam: "access_token",
    sendsBrowserId: true,
    sendsVersionParam: true,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: true,
    supportsBrowserDone: true,
  },
  {
    version: "0.13.0",
    wsAuthParam: "access_token",
    sendsBrowserId: true,
    sendsVersionParam: true,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: true,
    supportsBrowserDone: true,
  },
  {
    version: "0.13.1",
    wsAuthParam: "access_token",
    sendsBrowserId: true,
    sendsVersionParam: true,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: true,
    supportsBrowserDone: true,
  },
  {
    version: "0.14.0",
    wsAuthParam: "access_token",
    sendsBrowserId: true,
    sendsVersionParam: true,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: true,
    supportsBrowserDone: true,
  },
  {
    version: "0.15.0",
    wsAuthParam: "access_token",
    sendsBrowserId: true,
    sendsVersionParam: true,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: true,
    supportsBrowserDone: true,
  },
  {
    version: "0.16.0",
    wsAuthParam: "access_token",
    sendsBrowserId: true,
    sendsVersionParam: true,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: true,
    supportsBrowserDone: true,
  },
  {
    version: "0.16.1",
    wsAuthParam: "access_token",
    sendsBrowserId: true,
    sendsVersionParam: true,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: true,
    supportsBrowserDone: true,
  },
  {
    version: "0.17.0",
    wsAuthParam: "access_token",
    sendsBrowserId: true,
    sendsVersionParam: true,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: true,
    supportsBrowserDone: true,
  },
  {
    version: "0.17.1",
    wsAuthParam: "access_token",
    sendsBrowserId: true,
    sendsVersionParam: true,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: true,
    supportsBrowserDone: true,
  },
  {
    version: "0.18.0",
    wsAuthParam: "access_token",
    sendsBrowserId: true,
    sendsVersionParam: true,
    supportsShortShareIds: true,
    supportsManualE2ee: true,
    supportsDeviceCertE2ee: true,
    supportsBrowserDone: true,
  },
] as const;

/**
 * The newest Chrome Web Store release that does not report its version on `/ws` (`?v=`). Every
 * agent release after it does, so an unversioned connection is at most this release.
 */
export const LAST_UNVERSIONED_EXTENSION_VERSION = "0.7.0" as const;

/** A command, or one of its options, that agent releases before `version` do not understand. */
export interface CommandRequirement {
  version: string;
  /** What needs the newer release, for the error the agent sees. */
  feature: string;
}

/**
 * Which agent release `command` needs, or `null` when every supported release runs it as sent.
 *
 * Older releases parse commands with their own Zod schemas: an unknown command never runs, and an
 * unknown option is stripped, so the command silently does less (a viewport screenshot instead of
 * an element's). Callers that know the connected release refuse such commands up front.
 */
export function commandRequirement(command: AgentCommand): CommandRequirement | null {
  if (pageTextWait(command)) {
    return { version: "0.16.0", feature: `${command.type} with text or textGone` };
  }
  switch (command.type) {
    case "browser_inventory":
      return { version: "0.12.0", feature: "browser_inventory" };
    case "browser_open_tab":
      return { version: "0.11.0", feature: "browser_open_tab" };
    case "browser_close_tab":
      return { version: "0.15.0", feature: "browser_close_tab" };
    case "browser_unshare_tab":
    case "browser_revoke_site":
      return { version: "0.15.0", feature: command.type };
    case "browser_batch":
      return { version: "0.18.0", feature: "browser_batch" };
    case "browser_done":
      return { version: "0.7.0", feature: "browser_done" };
    case "browser_take_screenshot":
      return command.ref === undefined
        ? null
        : { version: "0.8.0", feature: "browser_take_screenshot of an element (ref)" };
    default:
      return null;
  }
}

/** What to tell the agent when the connected release is too old for its command. */
export function upgradeRequiredError(requirement: CommandRequirement): CommandError {
  return {
    code: "UPGRADE_REQUIRED",
    message: `${requirement.feature} requires loopin Chrome extension v${requirement.version} or newer. Ask the user to update the loopin extension.`,
  };
}

/**
 * What an `INVALID_COMMAND` answer from the end-to-end encrypted relay means: a release that
 * predates the whole command cannot parse it. Any other error, or an invalid option of a command
 * the release may know, is returned unchanged.
 */
export function explainInvalidCommand(command: AgentCommand, error: CommandError): CommandError {
  const requirement = error.code === "INVALID_COMMAND" ? commandRequirement(command) : null;
  return requirement?.feature === command.type ? upgradeRequiredError(requirement) : error;
}

/**
 * Checks that `result` shows the agent ran `command` as sent, for callers that cannot tell the
 * agent's release beforehand (the end-to-end encrypted relay hides it): a release too old for an
 * option drops it and answers without it. Returns the error to report instead, or `null`. `shareId`
 * names the tab it ran in.
 */
export function outdatedAgentError(
  command: TabCommand,
  result: TabCommandResult,
  shareId: string,
): CommandError | null {
  const requirement = commandRequirement(command);
  if (!requirement) return null;
  if (pageTextWait(command)) {
    if (result.type !== "snapshot" || result.textMatched !== undefined) return null;
    const { code, message } = upgradeRequiredError(requirement);
    return {
      code,
      message:
        `${message} The command itself was carried out in tab=${shareId}, only without waiting, so do not repeat it. ` +
        `Select that tab and wait for the text there: loopin wait --tab ${shareId} (browser_wait_for).`,
    };
  }
  const honored =
    command.type !== "browser_take_screenshot" || (result.type === "screenshot" && result.ref === command.ref);
  return honored ? null : upgradeRequiredError(requirement);
}

export interface ExtensionVersionCheckInput {
  /** Value of the `?v=` query param if sent by the extension. */
  reportedVersion?: string | null;
  /** How the extension authenticated `/ws` (used to infer a safe lower bound for unversioned CWS builds `<= 0.7.0`). */
  wsAuthMode: ExtensionWsAuthMode;
  /** Whether `?browser=<uuid>` was included (distinguishes `0.1.0` from `0.2.0`). */
  hasBrowserId?: boolean;
  /** Configured ratchet floor (defaults to `DEFAULT_MIN_EXTENSION_VERSION`). */
  minVersion?: string;
}

export type ExtensionVersionCheckResult =
  | {
      ok: true;
      /** Exact reported version when `explicit` is true, or conservative inferred lower bound for unversioned `<= 0.7.0` builds. */
      effectiveVersion: string;
      explicit: boolean;
    }
  | {
      ok: false;
      minVersion: string;
      currentVersion?: string;
      message: string;
      upgradeUrl: string;
    };

function buildUpgradeMessage(minVersion: string, currentVersion?: string): string {
  const currentPart = currentVersion ? ` (v${currentVersion})` : "";
  return `Your loopin Chrome extension${currentPart} is out of date. Update to v${minVersion} or newer in Chrome to continue.`;
}

/**
 * Checks an incoming `/ws` extension connection against the minimum-version ratchet.
 *
 * Deployed CWS versions `0.1.0` through `0.7.0` did not send `?v=`. When `?v=` is absent,
 * we infer the highest version lower-bound guaranteed by the wire handshake:
 * - `?token=` without `?browser=` -> `0.1.0`
 * - `?token=` with `?browser=` -> `0.2.0`
 * - `?session_token=bws1...` -> guaranteed `>= 0.3.0` (could be `0.3.0`–`0.7.0`)
 * - `?access_token=...` -> guaranteed `>= 0.6.0` (could be `0.6.0`–`0.7.0`)
 *
 * Thus raising `minVersion` to `"0.6.0"` cleanly rejects unversioned `0.3.0`–`0.5.1` builds
 * while keeping `0.6.0`–`0.7.0` working; raising `minVersion` above `"0.6.0"` requires explicit
 * `?v=` reporting.
 */
export function checkExtensionVersion(
  input: ExtensionVersionCheckInput,
): ExtensionVersionCheckResult {
  const minVersion =
    input.minVersion && parseSemver(input.minVersion)
      ? input.minVersion.trim()
      : DEFAULT_MIN_EXTENSION_VERSION;

  const rawReported = input.reportedVersion?.trim();
  if (rawReported) {
    if (!parseSemver(rawReported)) {
      return {
        ok: false,
        minVersion,
        currentVersion: rawReported,
        message: buildUpgradeMessage(minVersion),
        upgradeUrl: EXTENSION_STORE_URL,
      };
    }
    if (!isSemverAtLeast(rawReported, minVersion)) {
      return {
        ok: false,
        minVersion,
        currentVersion: rawReported,
        message: buildUpgradeMessage(minVersion, rawReported),
        upgradeUrl: EXTENSION_STORE_URL,
      };
    }
    return { ok: true, effectiveVersion: rawReported, explicit: true };
  }

  let inferredMin: string;
  if (input.wsAuthMode === "legacy-token") {
    inferredMin = input.hasBrowserId ? "0.2.0" : "0.1.0";
  } else if (input.wsAuthMode === "access-token") {
    inferredMin = "0.6.0";
  } else {
    inferredMin = "0.3.0";
  }

  if (!isSemverAtLeast(inferredMin, minVersion)) {
    return {
      ok: false,
      minVersion,
      currentVersion: inferredMin,
      message: buildUpgradeMessage(minVersion, inferredMin),
      upgradeUrl: EXTENSION_STORE_URL,
    };
  }

  return { ok: true, effectiveVersion: inferredMin, explicit: false };
}
