import { describe, expect, it } from "vitest";
import { formatHost, isScriptableUrl, monogramFor } from "../src/popup/tab-display";

describe("tab display helpers", () => {
  it("treats only http(s) pages as scriptable", () => {
    expect(isScriptableUrl("https://example.com/a")).toBe(true);
    expect(isScriptableUrl("http://localhost:3000")).toBe(true);
    expect(isScriptableUrl("chrome://extensions")).toBe(false);
    expect(isScriptableUrl(undefined)).toBe(false);
    expect(isScriptableUrl("not a url")).toBe(false);
  });

  it("formats hosts for web pages and schemes for browser pages", () => {
    expect(formatHost("https://app.acme.dev:8443/x?y")).toBe("app.acme.dev:8443");
    expect(formatHost("chrome://newtab/")).toBe("chrome");
    expect(formatHost(undefined)).toBe("");
  });

  it("derives a stable monogram from the host, ignoring www.", () => {
    expect(monogramFor("https://www.github.com/x")).toEqual(monogramFor("https://github.com/y"));
    expect(monogramFor("https://github.com").letter).toBe("G");
    expect(monogramFor("https://github.com").hue).toBe(monogramFor("https://github.com/z").hue);
    expect(monogramFor("https://github.com").hue).not.toBe(monogramFor("https://figma.com").hue);
    expect(monogramFor(undefined)).toEqual({ letter: "?", hue: 0 });
  });
});
