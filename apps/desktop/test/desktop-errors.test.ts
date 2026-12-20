import { describe, expect, it } from "vitest";
import { classifyDesktopError, isTransientDesktopNavigationError } from "../src/desktop-errors";

describe("classifyDesktopError", () => {
  it("maps closed and unknown tabs to TAB_NOT_FOUND", () => {
    expect(classifyDesktopError(new Error("No tab with id 7")).code).toBe("TAB_NOT_FOUND");
    expect(classifyDesktopError(new Error("Tab 3 was closed before the JavaScript call finished")).code).toBe(
      "TAB_NOT_FOUND",
    );
  });

  it("maps restricted and invalid URLs", () => {
    expect(classifyDesktopError(new Error("Refusing to open file URL: file:///etc/passwd")).code).toBe(
      "RESTRICTED_URL",
    );
    expect(classifyDesktopError(new Error("Invalid URL: not-a-url")).code).toBe("INVALID_COMMAND");
  });

  it("strips the JavaScript exception prefix", () => {
    const err = classifyDesktopError(new Error("JavaScript exception in tab 2: boom"));
    expect(err).toEqual({ code: "EXECUTION_FAILED", message: "boom" });
  });

  it("detects transient navigation errors", () => {
    expect(isTransientDesktopNavigationError(new Error("Navigation interrupted the JavaScript call in tab 1"))).toBe(
      true,
    );
    expect(isTransientDesktopNavigationError(new Error("The frame targeted in tab 1 no longer exists"))).toBe(true);
    expect(
      isTransientDesktopNavigationError(new Error("The page in tab 1 crashed or was closed during the JavaScript call")),
    ).toBe(true);
    expect(isTransientDesktopNavigationError(new Error("JavaScript exception in tab 1: ReferenceError"))).toBe(false);
  });
});
