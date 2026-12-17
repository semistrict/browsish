import { EXTENSION_STORE_URL, WS_CLOSE_UPGRADE_REQUIRED } from "@loopin/protocol";
import { describe, expect, it } from "vitest";
import {
  buildWsUrl,
  extractUpgradeFromClose,
  parseServerFrame,
  upgradeFromMessage,
} from "../src/core/ws-protocol";
import type { HostDistribution } from "../src/platform";
import { AGENT_VERSION } from "../src/version";

/** The Chrome extension's distribution: the backend's prompt and store link apply. */
const CWS: HostDistribution = {
  productName: "Chrome extension",
  shortProductName: "extension",
  updateUrl: EXTENSION_STORE_URL,
  usesBackendUpgradePrompt: true,
};

/** A host the backend's Chrome-specific prompt does not describe, with no update link (the Mac app). */
const NATIVE: HostDistribution = {
  productName: "Mac app",
  shortProductName: "app",
  updateUrl: null,
  usesBackendUpgradePrompt: false,
};

describe("agent WebSocket version reporting, upgrade_required, and forward-compat", () => {
  it("appends ?v=<agent version> alongside browser and access_token or legacy session_token", () => {
    const deviceUrl = new URL(
      buildWsUrl(
        "https://loopin.semistrict.com",
        {
          kind: "device",
          accessToken: "bat_123",
          refreshToken: "brt_123",
          expiresAt: Date.now() + 60_000,
          deviceCert: "cert",
          deviceId: "dev_1",
          deviceCertExp: 9999999999,
          fingerprint: "fp",
          user: {
            sub: "u1",
            role: "member",
            roles: ["member"],
            permissions: [],
            appRole: "member",
            isAdmin: false,
            waitlisted: false,
            act: null,
          },
        },
        "11111111-1111-4111-8111-111111111111",
      ),
    );
    expect(deviceUrl.protocol).toBe("wss:");
    expect(deviceUrl.searchParams.get("access_token")).toBe("bat_123");
    expect(deviceUrl.searchParams.get("browser")).toBe("11111111-1111-4111-8111-111111111111");
    expect(deviceUrl.searchParams.get("v")).toBe(AGENT_VERSION);

    const legacyUrl = new URL(
      buildWsUrl(
        "https://loopin.semistrict.com",
        {
          token: "bws1.legacy",
          refreshAt: 9999999999,
          user: {
            sub: "u1",
            role: "member",
            roles: ["member"],
            permissions: [],
            appRole: "member",
            isAdmin: false,
            waitlisted: false,
            act: null,
          },
        },
        "22222222-2222-4222-8222-222222222222",
      ),
    );
    expect(legacyUrl.searchParams.get("session_token")).toBe("bws1.legacy");
    expect(legacyUrl.searchParams.get("v")).toBe(AGENT_VERSION);
  });

  it("parses upgrade_required messages and WS close code 4426", () => {
    const upgradeMessage = {
      type: "upgrade_required",
      minVersion: "0.8.0",
      currentVersion: "0.7.0",
      message: "Update required",
      upgradeUrl: EXTENSION_STORE_URL,
    } as const;
    const frame = parseServerFrame(
      JSON.stringify({
        type: "upgrade_required",
        minVersion: "0.8.0",
        currentVersion: "0.7.0",
        message: "Update required",
        upgradeUrl: EXTENSION_STORE_URL,
      }),
      CWS,
    );
    expect(frame).toEqual({
      kind: "message",
      message: {
        type: "upgrade_required",
        minVersion: "0.8.0",
        currentVersion: "0.7.0",
        message: "Update required",
        upgradeUrl: EXTENSION_STORE_URL,
      },
    });

    expect(upgradeFromMessage(upgradeMessage, CWS)).toEqual({
      minVersion: "0.8.0",
      message: "Update required",
      upgradeUrl: EXTENSION_STORE_URL,
    });
    expect(upgradeFromMessage({ ...upgradeMessage, upgradeUrl: undefined }, CWS).upgradeUrl).toBe(
      EXTENSION_STORE_URL,
    );

    expect(extractUpgradeFromClose(WS_CLOSE_UPGRADE_REQUIRED, "Update to v0.8.0+", CWS)).toEqual({
      minVersion: "latest",
      message: "Update to v0.8.0+",
      upgradeUrl: EXTENSION_STORE_URL,
    });
    expect(extractUpgradeFromClose(WS_CLOSE_UPGRADE_REQUIRED, "", CWS)?.message).toBe(
      "Your loopin Chrome extension is out of date. Please update it to continue.",
    );
    expect(extractUpgradeFromClose(1006, "", CWS)).toBeNull();
  });

  it("words its own update prompt on hosts the backend's Chrome Web Store prompt does not describe", () => {
    const upgradeMessage = {
      type: "upgrade_required",
      minVersion: "0.8.0",
      message: "Your loopin Chrome extension (v0.7.0) is out of date. Update to v0.8.0 or newer in Chrome to continue.",
      upgradeUrl: EXTENSION_STORE_URL,
    } as const;
    expect(upgradeFromMessage(upgradeMessage, NATIVE)).toEqual({
      minVersion: "0.8.0",
      message: `Your loopin Mac app (v${AGENT_VERSION}) is out of date. Update to v0.8.0 or newer to continue.`,
      upgradeUrl: null,
    });
    expect(extractUpgradeFromClose(WS_CLOSE_UPGRADE_REQUIRED, "Update loopin extension to v0.8.0+", NATIVE)).toEqual({
      minVersion: "latest",
      message: `Your loopin Mac app (v${AGENT_VERSION}) is out of date. Please update it to continue.`,
      upgradeUrl: null,
    });
  });

  it("turns unknown future command:dispatch frames into immediate unsupported_command errors instead of dropping them", () => {
    const frame = parseServerFrame(
      JSON.stringify({
        type: "command:dispatch",
        commandId: "cmd_future_1",
        tabId: 42,
        command: { type: "browser_future_command_v9", extra: true },
      }),
      CWS,
    );
    expect(frame).toEqual({
      kind: "unsupported_command",
      commandId: "cmd_future_1",
      errorMessage: `This loopin Chrome extension (v${AGENT_VERSION}) does not support this command. Please update the extension.`,
    });

    const native = parseServerFrame(
      JSON.stringify({ type: "command:dispatch", commandId: "cmd_future_2", tabId: 42, command: { type: "x" } }),
      NATIVE,
    );
    expect(native).toMatchObject({
      errorMessage: `This loopin Mac app (v${AGENT_VERSION}) does not support this command. Please update the app.`,
    });
  });
});
