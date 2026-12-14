import { describe, expect, it } from "vitest";
import { buildTabShareMessage, buildTabShareUrl } from "../src/popup/agent-instructions";

describe("agent instructions", () => {
  it("formats the shared tab message with the short share URL", () => {
    expect(buildTabShareMessage("https://loopin.semistrict.com/", "k3v")).toBe(
      "User has shared tab https://loopin.semistrict.com/tab/k3v",
    );
  });

  it("builds the share URL without doubling slashes", () => {
    expect(buildTabShareUrl("https://loopin.semistrict.com//", "k3v")).toBe(
      "https://loopin.semistrict.com/tab/k3v",
    );
  });
});
