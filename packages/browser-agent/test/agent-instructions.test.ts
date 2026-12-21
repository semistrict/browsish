import { describe, expect, it } from "vitest";
import { buildTabShareMessage, buildTabShareUrl } from "../src/popup/agent-instructions";

describe("agent instructions", () => {
  it("formats the shared tab message with the short share URL", () => {
    expect(buildTabShareMessage("https://loopin.semistrict.com/", "k3v")).toBe(
      "[I have shared a tab with loopin](https://loopin.semistrict.com/tab/k3v)",
    );
  });

  it("builds the share URL without doubling slashes", () => {
    expect(buildTabShareUrl("https://loopin.semistrict.com//", "k3v")).toBe(
      "https://loopin.semistrict.com/tab/k3v",
    );
  });

  it("points directly at the local loopback relay when connected in local mode", () => {
    expect(
      buildTabShareUrl("https://loopin.semistrict.com", "k3v", {
        local: true,
        localRelayUrl: "http://127.0.0.1:47821",
        localRelayConnected: true,
      }),
    ).toBe("http://127.0.0.1:47821/tab/k3v");

    expect(
      buildTabShareMessage("https://loopin.semistrict.com", "k3v", {
        local: true,
        localRelayUrl: "http://127.0.0.1:47821",
        localRelayConnected: true,
        pairingToken: "lp2.k.abc.secret",
      }),
    ).toBe("[I have shared a tab with loopin](http://127.0.0.1:47821/tab/k3v#pair=lp2.k.abc.secret)");
  });

  it("falls back to static local doc URL with #pair fragment before the local relay is running", () => {
    expect(
      buildTabShareUrl("https://loopin.semistrict.com", "k3v", {
        local: true,
        localRelayUrl: "http://127.0.0.1:47821",
        localRelayConnected: false,
        pairingToken: "lp2.k.abc.secret",
      }),
    ).toBe("https://loopin.semistrict.com/tab/k3v?local=1#pair=lp2.k.abc.secret");

    expect(
      buildTabShareUrl("https://loopin.semistrict.com", "k3v", {
        local: true,
        localRelayUrl: "http://127.0.0.1:48000",
        localRelayConnected: false,
      }),
    ).toBe("https://loopin.semistrict.com/tab/k3v?local=48000");
  });
});
