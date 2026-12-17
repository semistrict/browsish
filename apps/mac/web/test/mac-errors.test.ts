import { describe, expect, it } from "vitest";
import { classifyMacError, isTransientMacNavigationError } from "../src/mac-errors";

/** The messages the native bridge rejects with (BridgeError, JavaScriptEvaluation, BrowserTab). */
describe("Mac bridge errors", () => {
  it.each([
    ["No tab with id 12", "TAB_NOT_FOUND"],
    ["Tab 12 was closed before the JavaScript call finished", "TAB_NOT_FOUND"],
    ['Refusing to open "file:///etc/passwd": only http, https and about:blank URLs are allowed', "RESTRICTED_URL"],
    ['Invalid URL "nope": an absolute http(s) URL is required', "INVALID_COMMAND"],
    ["The result in tab 3 is not JSON-serializable", "EXECUTION_FAILED"],
  ])("classifies %j as %s", (message, code) => {
    expect(classifyMacError(new Error(message)).code).toBe(code);
  });

  it("reports the page's own message for a JavaScript exception", () => {
    expect(classifyMacError(new Error("JavaScript exception in tab 3: TypeError: x is not a function"))).toEqual({
      code: "EXECUTION_FAILED",
      message: "TypeError: x is not a function",
    });
  });

  it.each([
    ["Navigation interrupted the JavaScript call in tab 4", true],
    ["The frame targeted in tab 4 no longer exists", true],
    ["The page in tab 4 crashed or was closed during the JavaScript call", true],
    ["JavaScript exception in tab 4: boom", false],
    ["No tab with id 4", false],
  ])("%j is transient: %s", (message, transient) => {
    expect(isTransientMacNavigationError(new Error(message))).toBe(transient);
  });
});
