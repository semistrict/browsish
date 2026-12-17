import type { CommandError } from "@loopin/protocol";

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Maps a `chrome.scripting` / `chrome.tabs` failure to the agent's command error. */
export function classifyChromeError(err: unknown): CommandError {
  const message = messageOf(err);
  const lower = message.toLowerCase();

  if (
    lower.includes("cannot access a chrome://") ||
    lower.includes("cannot access a chrome-extension://") ||
    lower.includes("extensions gallery cannot be scripted") ||
    lower.includes('cannot access contents of url "chrome') ||
    lower.includes('cannot access contents of url "edge') ||
    lower.includes('cannot access contents of url "about:')
  ) {
    return {
      code: "RESTRICTED_URL",
      message: `Chrome blocks scripting on restricted pages: ${message}`,
    };
  }

  if (
    lower.includes("cannot access contents of") ||
    lower.includes("missing host permission") ||
    lower.includes("either the '<all_urls>' or 'activetab' permission is required") ||
    lower.includes("activetab")
  ) {
    return {
      code: "ACTIVE_TAB_REQUIRED",
      message:
        "activeTab permission is required for this page. Click the loopin extension icon on the tab to grant access.",
    };
  }

  if (lower.includes("no tab with id")) {
    return {
      code: "TAB_NOT_FOUND",
      message: `Target tab is no longer open: ${message}`,
    };
  }

  return {
    code: "EXECUTION_FAILED",
    message,
  };
}

/** Whether Chrome failed because the frame was replaced mid-call by a navigation. */
export function isTransientNavigationError(err: unknown): boolean {
  const lower = messageOf(err).toLowerCase();
  return (
    lower.includes("frame with id") ||
    lower.includes("frame was removed") ||
    lower.includes("no frame with id") ||
    lower.includes("back/forward cache") ||
    lower.includes("tab was navigated")
  );
}
