import type { TextWait } from "@loopin/protocol";

/** How long to wait for a text when the command does not say. */
export const TEXT_WAIT_DEFAULT_SEC = 8;
const POLL_INTERVAL_MS = 100;

/**
 * Waits until `textGone` has left the page and `text` is on it. Returns null then, or, once
 * `deadline` has passed, what it still waited for. `hasText` answers null while it cannot tell,
 * such as when the page is just being replaced.
 */
export async function waitForText(
  { text, textGone }: TextWait,
  hasText: (needle: string) => Promise<boolean | null>,
  deadline: number,
): Promise<string | null> {
  const waitUntil = async (needle: string, wanted: boolean): Promise<boolean> => {
    while ((await hasText(needle)) !== wanted) {
      if (Date.now() > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
    return true;
  };
  if (textGone && !(await waitUntil(textGone, false))) return `text to disappear: "${textGone}"`;
  if (text && !(await waitUntil(text, true))) return `text to appear: "${text}"`;
  return null;
}
