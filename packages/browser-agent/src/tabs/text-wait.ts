import type { TextWait } from "@loopin/protocol";
import { isSamePage, PAGE_QUIET_MS, SETTLE_TIMEOUT_MS, type PageCapture } from "./page-settling";

/** How long to wait for a text when the command does not say. */
export const TEXT_WAIT_DEFAULT_SEC = 8;
const POLL_INTERVAL_MS = 100;
/** How long to try to read a page that keeps being replaced once there is no time left to wait. */
const LAST_CAPTURE_MS = 1_000;

/** Whether the page shows a text now, or null while that cannot be told, as when it is being replaced. */
export type HasText = (needle: string) => Promise<boolean | null>;

const pause = () => new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));

/** What of `wait` the page does not meet at this moment, or null if it meets all of it. */
async function unmetNow({ text, textGone }: TextWait, hasText: HasText): Promise<string | null> {
  const [shows, stillShows] = await Promise.all([text ? hasText(text) : true, textGone ? hasText(textGone) : false]);
  if (stillShows !== false) return `text to disappear: "${textGone}"`;
  return shows === true ? null : `text to appear: "${text}"`;
}

/** Waits until the page meets all of `wait` at once. Returns null then, or what it lacks at `deadline`. */
export async function waitForText(wait: TextWait, hasText: HasText, deadline: number): Promise<string | null> {
  for (;;) {
    const unmet = await unmetNow(wait, hasText);
    if (unmet === null || Date.now() >= deadline) return unmet;
    await pause();
  }
}

/** An unbroken run of captures that met the wait: the latest, and since when they do and read the same. */
interface MatchedRun {
  capture: PageCapture;
  since: number;
  unchangedSince: number;
}

/**
 * Captures a page as soon as it meets `wait`, or as it is at `deadline`; `unmet` then says what it
 * lacks. The page has to meet `wait` both before and after it is captured, since another one may
 * take its place at any time.
 *
 * A text that should be gone may show up only a moment after the page loads, and what replaces it
 * comes in steps. Without a `text` to tell the finished page, it therefore also has to stop changing.
 * `settled` is false for a page that never did.
 */
export async function captureWhenMatched(
  wait: TextWait,
  { capture, hasText }: { capture: () => Promise<PageCapture>; hasText: HasText },
  deadline: number,
): Promise<{ capture: PageCapture; unmet: string | null; settled: boolean }> {
  let matched = null as MatchedRun | null;
  for (;;) {
    let unmet = await unmetNow(wait, hasText);
    if (unmet === null) {
      const next = await capture();
      if (!next.ok && !next.documentReplaced) return { capture: next, unmet: null, settled: true };
      unmet = await unmetNow(wait, hasText);
      if (next.ok && unmet === null) {
        const now = Date.now();
        const unchangedSince = matched && isSamePage(matched.capture, next) ? matched.unchangedSince : now;
        matched = { capture: next, since: matched?.since ?? now, unchangedSince };
        const settled = Boolean(wait.text) || now - unchangedSince >= PAGE_QUIET_MS;
        if (settled || now >= deadline || now - matched.since >= SETTLE_TIMEOUT_MS) {
          return { capture: next, unmet: null, settled };
        }
      }
    }
    if (unmet !== null) {
      matched = null;
      if (Date.now() >= deadline) {
        let last = await capture();
        while (!last.ok && last.documentReplaced && Date.now() < deadline + LAST_CAPTURE_MS) {
          await pause();
          last = await capture();
        }
        return { capture: last, unmet, settled: true };
      }
    } else if (Date.now() >= deadline + LAST_CAPTURE_MS) {
      return { capture: await capture(), unmet: null, settled: false };
    }
    await pause();
  }
}
