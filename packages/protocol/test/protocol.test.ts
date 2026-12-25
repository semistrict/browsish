import { describe, expect, it } from "vitest";
import {
  DONE_MESSAGE_MAX_LENGTH,
  SCRIPT_DESCRIPTION_MAX_LENGTH,
  ExtensionToServerMessageSchema,
  TabCommandSchema,
  decodeBase32Int,
  encodeBase32Int,
  formatTabShareId,
  parseTabShareId,
} from "../src/index";

describe("@loopin/protocol", () => {
  it("accepts valid Playwright-MCP tab commands", () => {
    expect(TabCommandSchema.parse({ type: "browser_snapshot", onlyInteractive: true })).toEqual({
      type: "browser_snapshot",
      onlyInteractive: true,
    });
    expect(
      TabCommandSchema.parse({ type: "browser_click", element: "Sign in button", ref: "e1" }),
    ).toEqual({
      type: "browser_click",
      element: "Sign in button",
      ref: "e1",
    });
    expect(
      TabCommandSchema.parse({ type: "browser_evaluate", function: "() => document.title" }),
    ).toEqual({
      type: "browser_evaluate",
      function: "() => document.title",
    });
    expect(
      TabCommandSchema.parse({ type: "browser_navigate", url: "https://example.com/docs" }),
    ).toEqual({
      type: "browser_navigate",
      url: "https://example.com/docs",
    });
  });

  it("flattens a script description to one short line the user can read, and rejects an empty or long one", () => {
    const evaluate = (description: string) =>
      TabCommandSchema.safeParse({ type: "browser_evaluate", function: "() => 1", description });
    // Line breaks, control characters and bidi overrides could disguise what the user is told.
    expect(evaluate(" Reading\n\u202Ethe\u0007 heading ").data).toMatchObject({ description: "Reading the heading" });
    for (const bad of ["", " \n ", "\u202E", "x".repeat(SCRIPT_DESCRIPTION_MAX_LENGTH + 1)]) {
      expect(evaluate(bad).success).toBe(false);
    }
  });

  it("accepts browser_done with an optional short summary", () => {
    expect(TabCommandSchema.parse({ type: "browser_done" })).toEqual({ type: "browser_done" });
    expect(TabCommandSchema.parse({ type: "browser_done", message: "Token created" })).toEqual({
      type: "browser_done",
      message: "Token created",
    });
    expect(
      TabCommandSchema.safeParse({ type: "browser_done", message: "x".repeat(DONE_MESSAGE_MAX_LENGTH + 1) })
        .success,
    ).toBe(false);
  });

  it("screenshots the viewport, or one element when given its ref", () => {
    expect(TabCommandSchema.parse({ type: "browser_take_screenshot" })).toEqual({
      type: "browser_take_screenshot",
    });
    expect(
      TabCommandSchema.parse({ type: "browser_take_screenshot", element: "Pricing table", ref: "e7", raw: true }),
    ).toEqual({ type: "browser_take_screenshot", element: "Pricing table", ref: "e7", raw: true });
    expect(TabCommandSchema.parse({ type: "browser_take_screenshot", ref: "e7" })).toEqual({
      type: "browser_take_screenshot",
      ref: "e7",
    });
    const labelOnly = TabCommandSchema.safeParse({ type: "browser_take_screenshot", element: "Pricing table" });
    expect(labelOnly.success).toBe(false);
    expect(labelOnly.error?.issues[0]?.message).toContain("element requires ref");
  });

  it("rejects invalid commands and non-http navigate URLs", () => {
    expect(TabCommandSchema.safeParse({ type: "browser_wait_for" }).success).toBe(false);
    expect(TabCommandSchema.safeParse({ type: "browser_navigate_back", textGone: "Loading", time: 15 }).success).toBe(true);
    expect(TabCommandSchema.safeParse({ type: "browser_navigate_back", textGone: "Loading", time: 16 }).success).toBe(false);
    expect(TabCommandSchema.safeParse({ type: "browser_navigate_back", time: 5 }).success).toBe(false);
    expect(
      TabCommandSchema.safeParse({ type: "browser_navigate", url: "javascript:alert(1)" }).success,
    ).toBe(false);
    expect(
      TabCommandSchema.safeParse({ type: "browser_navigate", url: "chrome://extensions" }).success,
    ).toBe(false);
  });

  it("validates extension-to-server WebSocket envelopes", () => {
    const parsed = ExtensionToServerMessageSchema.parse({
      type: "tab:attached",
      tab: {
        tabId: 42,
        url: "https://example.com",
        title: "Example",
        activeTabGranted: true,
      },
    });
    expect(parsed.type).toBe("tab:attached");
  });

  it("round-trips integers through lowercase Crockford base32", () => {
    expect(encodeBase32Int(0)).toBe("0");
    expect(encodeBase32Int(31)).toBe("z");
    expect(encodeBase32Int(32)).toBe("10");
    expect(encodeBase32Int(1_234_567)).toBe("15nm7");
    expect(decodeBase32Int("15nm7")).toBe(1_234_567);
    expect(decodeBase32Int(encodeBase32Int(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
    expect(decodeBase32Int("01")).toBeNull();
    expect(decodeBase32Int("u")).toBeNull();
    expect(decodeBase32Int("")).toBeNull();
    expect(() => encodeBase32Int(-1)).toThrow();
  });

  it("formats and parses short tab share IDs as <browser prefix><tab ID>", () => {
    expect(formatTabShareId("k", 123)).toBe("k3v");
    expect(formatTabShareId("0", 1_234_567)).toBe("015nm7");
    expect(parseTabShareId("k3v")).toEqual({ browserPrefix: "k", tabId: 123 });
    expect(parseTabShareId(" K3V ")).toEqual({ browserPrefix: "k", tabId: 123 });
    expect(() => formatTabShareId("kk", 1)).toThrow();

    expect(parseTabShareId("k")).toBeNull();
    expect(parseTabShareId("k0")).toBeNull();
    expect(parseTabShareId("k03v")).toBeNull();
    expect(parseTabShareId("u3v")).toBeNull();
    expect(parseTabShareId("01m93gnm95f0ervcmmmmpcmnh4")).toBeNull();
  });
});
