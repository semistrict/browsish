import type { CommandError } from "@loopin/protocol";

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const JS_EXCEPTION = /^JavaScript exception in tab \d+: /;

export function classifyDesktopError(err: unknown): CommandError {
  const message = messageOf(err);

  if (/^No tab with id \d+/.test(message) || /^Tab \d+ was closed\b/.test(message)) {
    return { code: "TAB_NOT_FOUND", message: `Target tab is no longer open: ${message}` };
  }
  if (message.startsWith("Refusing to open")) {
    return { code: "RESTRICTED_URL", message };
  }
  if (message.startsWith("Invalid URL")) {
    return { code: "INVALID_COMMAND", message };
  }
  if (JS_EXCEPTION.test(message)) {
    return { code: "EXECUTION_FAILED", message: message.replace(JS_EXCEPTION, "") };
  }
  return { code: "EXECUTION_FAILED", message };
}

export function isTransientDesktopNavigationError(err: unknown): boolean {
  const message = messageOf(err);
  return (
    message.startsWith("Navigation interrupted the JavaScript call") ||
    /^The frame targeted in .* no longer exists/.test(message) ||
    /crashed or was closed during the JavaScript call/.test(message)
  );
}
