import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AgentCommandResult, CommandError, ConnectedBrowser } from "@loopin/protocol";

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

export function formatSharedTabs(listing: SharedTabsListing): string {
  if (listing.tabs.length === 0) return listing.whenEmpty.join("\n");
  const lines = listing.tabs.map((tab) => {
    const current = tab.current ? " (current)" : "";
    const browser = tab.browserName ? ` [${tab.browserName}]` : "";
    const grant = tab.activeTabGranted ? "" : " — paused, user click needed";
    return `- ${tab.index}:${current}${browser} [${tab.title ?? "Untitled"}] (${tab.url ?? "unknown"}) tab=${tab.shareId}${grant}`;
  });
  return [listing.heading, ...lines].join("\n");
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
    case "snapshot": {
      const lines: string[] = [];
      if (listing && listing.tabs.length > 1) {
        lines.push(formatSharedTabs(listing), "", "### Current tab");
      }
      lines.push(
        `- Page URL: ${res.url}`,
        `- Page Title: ${res.title}`,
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

    case "done":
      return textResult("- The user can see that you are done with this tab.");
  }
}
