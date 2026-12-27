import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type {
  AccessGrantedResult,
  AccessRevokedResult,
  AgentCommandResult,
  BrowserInventoryReport,
  CommandError,
  ConnectedBrowser,
  StoppedResult,
  TabGrant,
} from "@loopin/protocol";

/** Result of running one browser or tab command, however it travelled (hosted relay or E2EE CLI). */
export type CommandOutcome =
  | { ok: true; result: AgentCommandResult }
  | { ok: false; error: CommandError };

export interface SharedTabLine {
  index: number;
  current: boolean;
  shareId: string;
  title?: string;
  url?: string;
  browserName?: string;
  activeTabGranted: boolean;
  grant?: TabGrant;
}

/** The shared tabs as one transport sees them, plus how it explains having none. */
export interface SharedTabsListing {
  heading: string;
  whenEmpty: readonly string[];
  tabs: readonly SharedTabLine[];
}

export function textResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }] };
}

export function errorResult(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

export function formatBrowsers(browsers: readonly ConnectedBrowser[]): string {
  if (!browsers.length) return "No browsers available. Sign in to loopin in a browser first.";
  return [
    "### Connected browsers",
    ...browsers.map((b) => `- ${b.browserName} browser=${b.browserPrefix}`),
  ].join("\n");
}

export function formatBrowserInventory({ browsers }: BrowserInventoryReport): string {
  if (!browsers.length) return formatBrowsers([]);
  return browsers.map((browser) => {
    const lines = [`### ${browser.browserName} browser=${browser.browserPrefix}`];
    if (!browser.ok) return [...lines, browser.error].join("\n");
    const { siteAccess, grantedOrigins, liveDomains, openTabs, recentlyClosed } = browser;
    if (siteAccess === "unknown") lines.push("Shared tabs only. Full inventory requires loopin 0.12.0 or later.");
    if (siteAccess === "permanent") lines.push("Permanent browser access");
    if (siteAccess === "per-site") {
      const grants = grantedOrigins === null ? "unavailable" : grantedOrigins.join(", ") || "none";
      lines.push(`Saved site grants: ${grants}`);
    }
    lines.push(`Live domains: ${liveDomains.join(", ") || "none"}`);
    lines.push(`${siteAccess === "unknown" ? "Shared" : "Open"} tabs (${openTabs.length})`);
    for (const tab of openTabs) {
      const fields = ["-", tab.windowId != null && `window=${tab.windowId}`, tab.position && `#${tab.position}`,
        tab.active && "active", tab.access];
      if (tab.access !== "unshared") fields.push(`tab=${tab.shareId}`, tab.agent && `agent=${tab.agent}`);
      if (tab.access === "live") fields.push(tab.title, tab.url);
      if (tab.access === "paused" && tab.requestedSite) fields.push(`requested=${tab.requestedSite}`);
      lines.push(fields.filter(Boolean).join(" "));
    }
    if (recentlyClosed) {
      lines.push(`Recently closed shared tabs this session (${recentlyClosed.length})`);
      for (const tab of recentlyClosed) {
        lines.push(["-", new Date(tab.closedAt).toISOString(), tab.title, tab.url, tab.agent && `agent=${tab.agent}`].filter(Boolean).join(" "));
      }
    }
    return lines.join("\n");
  }).join("\n\n");
}

/** Says which access loopin has to a page and how long it lasts, or `null` when the browser did not say. */
function describeAccess({ url, grant }: { url?: string; grant?: TabGrant }): string | null {
  switch (grant) {
    case "saved":
      return `saved for ${url && URL.canParse(url) ? new URL(url).hostname : "this site"}`;
    case "temporary":
      return "this tab only, until it leaves the site";
    case "permanent":
      return "every site in this browser";
    case undefined:
      return null;
  }
}

/** What an agent needs to know about a page before reading its snapshot. */
export function formatPageHeader(page: { url: string; title: string; grant?: TabGrant }): string[] {
  const access = describeAccess(page);
  return [`- Page URL: ${page.url}`, `- Page Title: ${page.title}`, ...(access ? [`- Access: ${access}`] : [])];
}

export function formatSharedTabs(listing: SharedTabsListing): string {
  if (listing.tabs.length === 0) return listing.whenEmpty.join("\n");
  const lines = listing.tabs.map((tab) => {
    const current = tab.current ? " (current)" : "";
    const browser = tab.browserName ? ` [${tab.browserName}]` : "";
    const access = describeAccess(tab);
    const status = !tab.activeTabGranted ? " — paused, user click needed" : access ? ` — access: ${access}` : "";
    return `- ${tab.index}:${current}${browser} [${tab.title ?? "Untitled"}] (${tab.url ?? "unknown"}) tab=${tab.shareId}${status}`;
  });
  return [listing.heading, ...lines].join("\n");
}

/** What access an agent gave up, and what the browser says it can still reach. */
export function formatAccessRevoked({ site, removedGrants, unsharedTabs, remaining }: AccessRevokedResult): string {
  const list = (items: readonly string[]) => items.join(", ") || "none";
  const tabs = (ids: readonly string[]) => list(ids.map((id) => `tab=${id}`));
  const nothing = removedGrants.length === 0 && unsharedTabs.length === 0;
  return [
    site
      ? nothing
        ? `There was no access to ${site} to remove.`
        : `Removed access to ${site}.`
      : `Stopped sharing ${tabs(unsharedTabs)}.`,
    ...(site && !nothing
      ? [`- Saved grants removed: ${list(removedGrants)}`, `- Tabs no longer shared: ${tabs(unsharedTabs)}`]
      : []),
    `- Saved grants left: ${list(remaining.savedGrants)}`,
    `- Tabs still shared: ${tabs(remaining.sharedTabs)}`,
  ].join("\n");
}

/** What an agent stopped interacting with (overlay pill and toolbar badge removed). */
export function formatStopped({ site, stoppedTabs, unsharedTabs }: StoppedResult): string {
  const tabs = (ids: readonly string[]) => ids.map((id) => `tab=${id}`).join(", ");
  if (site) {
    if (stoppedTabs.length === 0) return `No shared tabs were active on ${site}.`;
    const detail =
      unsharedTabs.length > 0
        ? "unshared; overlay and badge removed, saved site access kept"
        : "overlay and activity badge cleared";
    return `Stopped interacting with ${site} (${tabs(stoppedTabs)} — ${detail}).`;
  }
  const tabLabel = stoppedTabs.length > 0 ? tabs(stoppedTabs) : "this tab";
  return unsharedTabs.length > 0
    ? `Stopped interacting with ${tabLabel} (unshared; overlay and badge removed, saved site access kept).`
    : `Stopped interacting with ${tabLabel} (overlay and activity badge cleared).`;
}

/** Summarizes granted access when no page snapshot was attached. */
export function formatAccessGranted({ shareId, url, title, grant, note }: AccessGrantedResult): string {
  const access = describeAccess({ url, grant });
  const lines = [
    `Access granted on tab=${shareId}.`,
    ...(url ? [`- Page URL: ${url}`] : []),
    ...(title ? [`- Page Title: ${title}`] : []),
    ...(access ? [`- Access: ${access}`] : []),
    ...(note ? [`- Note: ${note}`] : []),
  ];
  return lines.join("\n");
}

/**
 * Renders a command outcome for the agent. A snapshot is prefixed with the other shared tabs when
 * there is more than one, so the agent always knows which tab it is looking at.
 */
export function formatCommandOutcome(
  outcome: CommandOutcome,
  listing?: SharedTabsListing,
): CallToolResult {
  if (!outcome.ok) {
    return errorResult(`Error [${outcome.error.code}]: ${outcome.error.message}`);
  }

  const res = outcome.result;
  switch (res.type) {
    case "browser_inventory":
      return textResult(JSON.stringify(res));

    case "snapshot": {
      const lines: string[] = [];
      if (listing && listing.tabs.length > 1) {
        lines.push(formatSharedTabs(listing), "", "### Current tab");
      }
      lines.push(
        ...formatPageHeader(res),
        `- Page Snapshot`,
        "```yaml",
        res.yaml,
        "```",
      );
      if (res.note) lines.push("", res.note);
      return textResult(lines.join("\n"));
    }

    case "screenshot": {
      const image = { type: "image" as const, data: res.base64, mimeType: res.mimeType };
      return { content: res.note ? [image, { type: "text", text: `- Note: ${res.note}` }] : [image] };
    }

    case "evaluate":
      return textResult(`- Result: ${res.valueJson}`);

    case "tab_opened":
      return textResult(`Opened tab=${res.shareId}. ${res.note}`);

    case "navigated": {
      const lines: string[] = [];
      if (res.url) lines.push(`- Navigated to: ${res.url}`);
      lines.push(`- Note: ${res.note}`);
      return textResult(lines.join("\n"));
    }

    case "tab_closed":
      return textResult(`Closed tab=${res.shareId}.`);

    case "access_revoked":
      return textResult(formatAccessRevoked(res));

    case "stopped":
      return textResult(formatStopped(res));

    case "access_granted":
      return textResult(formatAccessGranted(res));

    case "done":
      return textResult("- The user can see that you are done with this tab.");
  }
}
