import { describe, expect, it } from "vitest";
import { classifyChromeError, isTransientNavigationError } from "../src/chrome-errors";

describe("classifyChromeError", () => {
  it("classifies missing activeTab permission errors", () => {
    const err = classifyChromeError(
      new Error("Cannot access contents of the page. Extension manifest must request permission to access the respective host."),
    );
    expect(err.code).toBe("ACTIVE_TAB_REQUIRED");
  });

  it("classifies restricted chrome:// URL errors", () => {
    const err = classifyChromeError(new Error("Cannot access a chrome:// URL"));
    expect(err.code).toBe("RESTRICTED_URL");
  });

  it("classifies missing tab errors", () => {
    const err = classifyChromeError(new Error("No tab with id: 999."));
    expect(err.code).toBe("TAB_NOT_FOUND");
  });

  it("passes other failures through as EXECUTION_FAILED", () => {
    expect(classifyChromeError(new Error("boom"))).toEqual({ code: "EXECUTION_FAILED", message: "boom" });
  });
});

describe("isTransientNavigationError", () => {
  it("recognizes frames replaced by a navigation", () => {
    expect(isTransientNavigationError(new Error("Frame with ID 0 was removed."))).toBe(true);
    expect(isTransientNavigationError(new Error("The page is in the back/forward cache"))).toBe(true);
    expect(isTransientNavigationError(new Error("No tab with id: 3"))).toBe(false);
  });
});
