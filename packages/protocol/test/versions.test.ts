import { describe, expect, it } from "vitest";
import {
  CWS_RELEASE_HISTORY,
  DEFAULT_MIN_EXTENSION_VERSION,
  EXTENSION_STORE_URL,
  LAST_UNVERSIONED_EXTENSION_VERSION,
  ServerToExtensionMessageSchema,
  WS_CLOSE_UPGRADE_REQUIRED,
  checkExtensionVersion,
  commandRequirement,
  explainInvalidCommand,
  compareSemver,
  outdatedAgentError,
  isSemverAtLeast,
  parseSemver,
} from "../src/index";

describe("semver & CWS release history", () => {
  it("parses and compares semantic versions accurately", () => {
    expect(parseSemver("0.3.0")).toEqual({ major: 0, minor: 3, patch: 0 });
    expect(parseSemver("1.10.2")).toEqual({ major: 1, minor: 10, patch: 2 });
    expect(parseSemver("0.10.0")).toEqual({ major: 0, minor: 10, patch: 0 });
    expect(parseSemver("v0.7.0")).toBeNull();
    expect(parseSemver("0.7")).toBeNull();
    expect(parseSemver("01.0.0")).toBeNull();
    expect(parseSemver("0.7.0-beta.1")).toBeNull();

    expect(compareSemver("0.10.0", "0.9.0")).toBeGreaterThan(0);
    expect(compareSemver("0.5.1", "0.5.0")).toBeGreaterThan(0);
    expect(compareSemver("0.6.0", "0.6.0")).toBe(0);
    expect(compareSemver("0.2.0", "0.3.0")).toBeLessThan(0);

    expect(isSemverAtLeast("0.7.0", "0.3.0")).toBe(true);
    expect(isSemverAtLeast("0.3.0", "0.3.0")).toBe(true);
    expect(isSemverAtLeast("0.2.0", "0.3.0")).toBe(false);
    expect(isSemverAtLeast("bogus", "0.3.0")).toBe(false);
  });

  it("keeps CWS_RELEASE_HISTORY strictly ascending with valid semver versions", () => {
    expect(CWS_RELEASE_HISTORY.length).toBeGreaterThanOrEqual(9);
    expect(parseSemver(DEFAULT_MIN_EXTENSION_VERSION)).not.toBeNull();

    for (let i = 0; i < CWS_RELEASE_HISTORY.length; i++) {
      const release = CWS_RELEASE_HISTORY[i]!;
      expect(parseSemver(release.version)).not.toBeNull();
      if (i > 0) {
        const prev = CWS_RELEASE_HISTORY[i - 1]!;
        expect(compareSemver(release.version, prev.version)).toBeGreaterThan(0);
      }
    }

    const versions = CWS_RELEASE_HISTORY.map((r) => r.version);
    expect(versions).toContain("0.1.0");
    expect(versions).toContain("0.2.0");
    expect(versions).toContain("0.3.0");
    expect(versions).toContain("0.4.0");
    expect(versions).toContain("0.5.0");
    expect(versions).toContain("0.5.1");
    expect(versions).toContain("0.6.0");
    expect(versions).toContain("0.6.1");
    expect(versions).toContain("0.7.0");
  });

  it("names the newest release that does not report its version", () => {
    for (const release of CWS_RELEASE_HISTORY) {
      expect(release.sendsVersionParam).toBe(!isSemverAtLeast(LAST_UNVERSIONED_EXTENSION_VERSION, release.version));
    }
    expect(CWS_RELEASE_HISTORY.map((r) => r.version)).toContain(LAST_UNVERSIONED_EXTENSION_VERSION);
  });

  it("names the release each command needs, down to its options", () => {
    expect(commandRequirement({ type: "browser_snapshot" })).toBeNull();
    expect(commandRequirement({ type: "browser_done" })).toEqual({ version: "0.7.0", feature: "browser_done" });
    expect(commandRequirement({ type: "browser_unshare_tab" })).toMatchObject({ version: "0.15.0" });
    expect(commandRequirement({ type: "browser_revoke_site", site: "a.test" })).toMatchObject({ version: "0.15.0" });
    expect(
      commandRequirement({ type: "browser_batch", steps: [{ action: "press", key: "Enter" }] }),
    ).toEqual({ version: "0.18.0", feature: "browser_batch" });
    expect(commandRequirement({ type: "browser_navigate", url: "https://a.test/" })).toBeNull();
    expect(commandRequirement({ type: "browser_wait_for", text: "Ready" })).toBeNull();
    expect(commandRequirement({ type: "browser_navigate", url: "https://a.test/", text: "Ready" })).toEqual({
      version: "0.16.0", feature: "browser_navigate with text or textGone",
    });
    expect(commandRequirement({ type: "browser_navigate_back", textGone: "Loading" })).toMatchObject({ version: "0.16.0" });
    expect(commandRequirement({ type: "browser_take_screenshot", raw: true })).toBeNull();
    expect(commandRequirement({ type: "browser_take_screenshot", ref: "e7" })).toMatchObject({
      version: "0.8.0",
    });
  });

  it("reads an invalid command as an outdated agent only when the whole command is newer", () => {
    const invalid = { code: "INVALID_COMMAND", message: "Invalid encrypted RPC payload" } as const;
    expect(explainInvalidCommand({ type: "browser_close_tab" }, invalid)).toMatchObject({
      code: "UPGRADE_REQUIRED",
      message: expect.stringContaining("v0.15.0 or newer"),
    });
    expect(explainInvalidCommand({ type: "browser_take_screenshot", ref: "e7" }, invalid)).toBe(invalid);
    expect(explainInvalidCommand({ type: "browser_snapshot" }, invalid)).toBe(invalid);
    const notOwned = { code: "TAB_NOT_OWNED", message: "Leave it open." } as const;
    expect(explainInvalidCommand({ type: "browser_close_tab" }, notOwned)).toBe(notOwned);
  });

  it("tells an element screenshot from an outdated agent's viewport screenshot", () => {
    const shot = { type: "screenshot", mimeType: "image/png", base64: "AQID" } as const;
    const element = { type: "browser_take_screenshot", ref: "e7" } as const;
    expect(outdatedAgentError(element, { ...shot, ref: "e7" }, "k3")).toBeNull();
    expect(outdatedAgentError(element, shot, "k3")).toMatchObject({
      code: "UPGRADE_REQUIRED",
      message: expect.stringContaining("v0.8.0 or newer"),
    });
    expect(outdatedAgentError({ type: "browser_take_screenshot" }, shot, "k3")).toBeNull();
    expect(outdatedAgentError({ type: "browser_done" }, { type: "done" }, "k3")).toBeNull();
  });

  it("tells a click that waited for a text from an outdated agent's, which must not be repeated", () => {
    const page = { type: "snapshot", url: "https://a.test/", title: "", yaml: "" } as const;
    const click = { type: "browser_click", element: "Pay", ref: "e1", text: "Paid" } as const;
    expect(outdatedAgentError(click, { ...page, textMatched: true }, "k3")).toBeNull();
    expect(outdatedAgentError(click, { ...page, textMatched: false }, "k3")).toBeNull();
    expect(outdatedAgentError(click, { type: "navigated", activeTabGrantRevoked: true, note: "" }, "k3")).toBeNull();
    expect(outdatedAgentError(click, page, "k3")).toMatchObject({
      code: "UPGRADE_REQUIRED",
      message: expect.stringMatching(/v0\.16\.0 or newer.*do not repeat it.*loopin wait --tab k3/),
    });
  });

  it("enforces the default 0.3.0 ratchet across every deployed CWS release profile", () => {
    for (const release of CWS_RELEASE_HISTORY) {
      const wsAuthMode =
        release.wsAuthParam === "token"
          ? "legacy-token"
          : release.wsAuthParam === "access_token"
            ? "access-token"
            : "session-token";
      const result = checkExtensionVersion({
        reportedVersion: release.sendsVersionParam ? release.version : null,
        wsAuthMode,
        hasBrowserId: release.sendsBrowserId,
      });

      if (isSemverAtLeast(release.version, DEFAULT_MIN_EXTENSION_VERSION)) {
        expect(result.ok, `Expected CWS ${release.version} to be accepted`).toBe(true);
      } else {
        expect(result.ok, `Expected CWS ${release.version} to require upgrade`).toBe(false);
        if (!result.ok) {
          expect(result.minVersion).toBe(DEFAULT_MIN_EXTENSION_VERSION);
          expect(result.currentVersion).toBe(release.version);
          expect(result.upgradeUrl).toBe(EXTENSION_STORE_URL);
        }
      }
    }
  });

  it("ratchets cleanly to 0.6.0 (dropping pre-device-cert unversioned sessions) and 0.8.0 (dropping all unversioned builds)", () => {
    // At 0.6.0: unversioned session_token (0.3.0-0.5.1) rejected; unversioned access_token (0.6.0-0.7.0) allowed
    const sessionAt060 = checkExtensionVersion({
      reportedVersion: null,
      wsAuthMode: "session-token",
      hasBrowserId: true,
      minVersion: "0.6.0",
    });
    expect(sessionAt060.ok).toBe(false);
    if (!sessionAt060.ok) {
      expect(sessionAt060.minVersion).toBe("0.6.0");
      expect(sessionAt060.currentVersion).toBe("0.3.0");
    }

    const accessAt060 = checkExtensionVersion({
      reportedVersion: null,
      wsAuthMode: "access-token",
      hasBrowserId: true,
      minVersion: "0.6.0",
    });
    expect(accessAt060).toEqual({ ok: true, effectiveVersion: "0.6.0", explicit: false });

    // Explicit ?v=0.5.1 rejected even with access_token
    const explicitOld = checkExtensionVersion({
      reportedVersion: "0.5.1",
      wsAuthMode: "access-token",
      hasBrowserId: true,
      minVersion: "0.6.0",
    });
    expect(explicitOld.ok).toBe(false);

    // At 0.8.0: every unversioned client (0.1.0-0.7.0) rejected; explicit 0.8.0 accepted
    expect(
      checkExtensionVersion({
        reportedVersion: null,
        wsAuthMode: "access-token",
        hasBrowserId: true,
        minVersion: "0.8.0",
      }).ok,
    ).toBe(false);

    expect(
      checkExtensionVersion({
        reportedVersion: "0.7.0",
        wsAuthMode: "access-token",
        hasBrowserId: true,
        minVersion: "0.8.0",
      }).ok,
    ).toBe(false);

    expect(
      checkExtensionVersion({
        reportedVersion: "0.8.0",
        wsAuthMode: "access-token",
        hasBrowserId: true,
        minVersion: "0.8.0",
      }),
    ).toEqual({ ok: true, effectiveVersion: "0.8.0", explicit: true });

    // Malformed reported version is rejected
    expect(
      checkExtensionVersion({
        reportedVersion: "not-a-version",
        wsAuthMode: "access-token",
        minVersion: "0.3.0",
      }).ok,
    ).toBe(false);
  });

  it("parses upgrade_required server messages and exports close code 4426", () => {
    expect(WS_CLOSE_UPGRADE_REQUIRED).toBe(4426);
    const parsed = ServerToExtensionMessageSchema.parse({
      type: "upgrade_required",
      minVersion: "0.8.0",
      currentVersion: "0.7.0",
      message: "Please update loopin to v0.8.0 or newer.",
      upgradeUrl: EXTENSION_STORE_URL,
    });
    expect(parsed.type).toBe("upgrade_required");
  });
});
