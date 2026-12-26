import { describe, expect, it } from "vitest";
import { browsishShareIdQuery, renderTabInstructionsMarkdown } from "../src/tab-instructions";

const ORIGIN = "https://loopin.example.com";

describe("instructions behind a tab link", () => {
  it("send agents to the encrypted CLI for tabs of a user's own browser", () => {
    const text = renderTabInstructionsMarkdown(ORIGIN, "k7", { browsishShareId: browsishShareIdQuery(new URLSearchParams()) });
    expect(text).toContain("Encrypted CLI only");
    expect(text).toContain("loopin snapshot --tab k7");
  });

  it("name both of a Browsish tab's IDs, without promising encryption", () => {
    const browsishShareId = browsishShareIdQuery(new URLSearchParams("browsish=b19"));
    const text = renderTabInstructionsMarkdown(ORIGIN, "k7", { browsishShareId });
    expect(text).toContain('call `browser_snapshot` with `{"tab":"k7"}`');
    expect(text).toContain("`loopin snapshot --tab b19`");
    expect(text).toContain("not end-to-end encrypted");
    expect(text).not.toContain("Encrypted CLI only");
  });

  it("ignore a malformed Browsish ID", () => {
    expect(browsishShareIdQuery(new URLSearchParams("browsish=b1`; rm -rf"))).toBeUndefined();
  });
});
