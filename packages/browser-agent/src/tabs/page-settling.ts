import type { CommandError, TabGrant } from "@loopin/protocol";

/**
 * How long a page must read the same to count as drawn. Apps fetch their data after the browser
 * reports the page as loaded, usually in steps, and nothing changes while a request is out. So this
 * has to outlast a typical request, while every navigation pays for it.
 */
export const PAGE_QUIET_MS = 750;
const POLL_INTERVAL_MS = 250;
/** How long to wait for a page that keeps changing (a clock, a carousel, a feed). */
export const SETTLE_TIMEOUT_MS = 5_000;
/** When a command must stop waiting for the page to answer within the 20 s that the relays allow it. */
export const SETTLE_COMMAND_DEADLINE_MS = 16_000;

/** A page as read by a snapshot, before it is shortened or compared for the agent. */
export interface CapturedPage {
  url: string;
  title: string;
  yaml: string;
  /** What gave loopin access to the page when it was read. */
  grant?: TabGrant;
  note?: string;
}

export type PageCapture =
  | { ok: true; page: CapturedPage }
  /** `documentReplaced`: the page navigated while it was read, so reading it again may work. */
  | { ok: false; error: CommandError; documentReplaced?: boolean };

/** Whether two captures show the agent the same page. */
export const isSamePage = (a: PageCapture, b: PageCapture): boolean =>
  a.ok && b.ok && a.page.url === b.page.url && a.page.title === b.page.title && a.page.yaml === b.page.yaml;

/**
 * Captures a page until it has read the same for `PAGE_QUIET_MS`, and returns the last capture.
 * `settled` is false if the page was still changing when time ran out. Comparing what the agent
 * would see, rather than watching the DOM, covers shadow roots and iframes, and ignores changes
 * that no snapshot shows.
 */
export async function captureWhenSettled(
  capture: () => Promise<PageCapture>,
  commandStartedAt: number,
): Promise<{ capture: PageCapture; settled: boolean }> {
  const deadline = Math.min(Date.now() + SETTLE_TIMEOUT_MS, commandStartedAt + SETTLE_COMMAND_DEADLINE_MS);
  let last = await capture();
  let unchangedSince = Date.now();
  for (;;) {
    if (!last.ok && !last.documentReplaced) return { capture: last, settled: true };
    if (Date.now() - unchangedSince >= PAGE_QUIET_MS) return { capture: last, settled: true };
    if (Date.now() >= deadline) return { capture: last, settled: false };
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    const next = await capture();
    if (!isSamePage(last, next)) unchangedSince = Date.now();
    last = next;
  }
}
