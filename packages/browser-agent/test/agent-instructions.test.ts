import { describe, expect, it } from "vitest";
import {
  buildTabShareMessage,
  buildTabShareUrl,
  TAB_SHARE_TITLE_MAX_CHARS,
} from "../src/popup/agent-instructions";

describe("agent instructions", () => {
  it("formats the shared tab message with the short share URL", () => {
    expect(buildTabShareMessage("https://loopin.semistrict.com/", "k3v")).toBe(
      "[I have shared a tab with loopin](https://loopin.semistrict.com/tab/k3v)",
    );
  });

  it("includes the normalized page title up to 100 chars and escapes Markdown link delimiters", () => {
    expect(
      buildTabShareMessage("https://loopin.semistrict.com/", "k3v", {
        title: "  Dashboard\n\t·  Acme Analytics  ",
      }),
    ).toBe("[I have shared a tab with loopin: Dashboard · Acme Analytics](https://loopin.semistrict.com/tab/k3v)");

    expect(
      buildTabShareMessage("https://loopin.semistrict.com/", "k3v", {
        title: "   \n\t  ",
      }),
    ).toBe("[I have shared a tab with loopin](https://loopin.semistrict.com/tab/k3v)");

    const exact = "a".repeat(TAB_SHARE_TITLE_MAX_CHARS);
    expect(buildTabShareMessage("https://loopin.semistrict.com", "k3v", { title: exact })).toBe(
      `[I have shared a tab with loopin: ${exact}](https://loopin.semistrict.com/tab/k3v)`,
    );

    const over = "a".repeat(TAB_SHARE_TITLE_MAX_CHARS + 10);
    expect(buildTabShareMessage("https://loopin.semistrict.com", "k3v", { title: over })).toBe(
      `[I have shared a tab with loopin: ${"a".repeat(TAB_SHARE_TITLE_MAX_CHARS - 1)}…](https://loopin.semistrict.com/tab/k3v)`,
    );

    const withSpaceBeforeCutoff = `${"a".repeat(TAB_SHARE_TITLE_MAX_CHARS - 2)} world`;
    expect(buildTabShareMessage("https://loopin.semistrict.com", "k3v", { title: withSpaceBeforeCutoff })).toBe(
      `[I have shared a tab with loopin: ${"a".repeat(TAB_SHARE_TITLE_MAX_CHARS - 2)}…](https://loopin.semistrict.com/tab/k3v)`,
    );

    const emojiTitle = "🔥".repeat(TAB_SHARE_TITLE_MAX_CHARS + 2);
    expect(buildTabShareMessage("https://loopin.semistrict.com", "k3v", { title: emojiTitle })).toBe(
      `[I have shared a tab with loopin: ${"🔥".repeat(TAB_SHARE_TITLE_MAX_CHARS - 1)}…](https://loopin.semistrict.com/tab/k3v)`,
    );

    expect(
      buildTabShareMessage("https://loopin.semistrict.com", "k3v", {
        title: "[WIP] Path C:\\foo]bar",
      }),
    ).toBe("[I have shared a tab with loopin: \\[WIP\\] Path C:\\\\foo\\]bar](https://loopin.semistrict.com/tab/k3v)");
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
        title: "Local Dev",
        local: true,
        localRelayUrl: "http://127.0.0.1:47821",
        localRelayConnected: true,
        pairingToken: "lp2.k.abc.secret",
      }),
    ).toBe("[I have shared a tab with loopin: Local Dev](http://127.0.0.1:47821/tab/k3v#pair=lp2.k.abc.secret)");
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
