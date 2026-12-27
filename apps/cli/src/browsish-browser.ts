import {
  BASE32_ALPHABET,
  formatTabShareId,
  isOnHosts,
  siteHostsFor,
  type BrowserInventoryResult,
  type CommandError,
  type ConnectedBrowser,
  type StoppedResult,
  type TabCommand,
  type TabCommandResult,
  type TextWait,
  pageTextWait,
  TEXT_WAIT_DEFAULT_SEC,
} from "@loopin/protocol";
import { z } from "zod";
import type { ExecuteCommandOutcome, ListedTab } from "./client";

export interface BrowsishMcpContentItem {
  type: "text" | "image" | "audio" | "resource";
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface BrowsishMcpToolResult {
  content: BrowsishMcpContentItem[];
  isError?: boolean;
}

export interface BrowsishTabSummary {
  tab_id: number;
  title: string;
  url: string;
  is_loading?: boolean;
}

export interface BrowsishStatusPayload {
  browser: {
    slug: string;
    instanceId: string;
    label: string;
    running: boolean;
    activeClients?: number;
    readWriteUrl?: string;
    readUrl?: string;
  };
  idleMs: number | null;
  tabs: BrowsishTabSummary[];
  activeTabId: number;
}

export const BROWSISH_PREFERRED_PREFIX = "b";

const TEXT_POLL_INTERVAL_MS = 250;
/** How long a text has to stay away to count as gone. */
const TEXT_GONE_QUIET_MS = 750;

const PageTextReadingSchema = z.object({
  shows: z.boolean(),
  stillShows: z.boolean(),
  url: z.string(),
  title: z.string(),
});

/** The tab a command works on, and its place among those that Browsish's tools count. */
interface SelectedTab {
  tabId: number;
  index: number;
  shareId: string;
}

/** Browsish could not carry out a tool call, as opposed to not having been reached. */
class BrowsishToolError extends Error {}

/** Picks `"b"` when unused by online Loopin relay peers, else the first free base32 prefix. */
export function pickBrowsishPrefix(takenPrefixes: ReadonlySet<string>): string {
  if (!takenPrefixes.has(BROWSISH_PREFERRED_PREFIX)) {
    return BROWSISH_PREFERRED_PREFIX;
  }
  for (const ch of BASE32_ALPHABET) {
    if (!takenPrefixes.has(ch)) return ch;
  }
  return BROWSISH_PREFERRED_PREFIX;
}

function extractText(result: BrowsishMcpToolResult): string {
  return result.content
    .filter((item) => item.type === "text" && typeof item.text === "string")
    .map((item) => item.text!)
    .join("\n")
    .trim();
}

function extractImage(result: BrowsishMcpToolResult): { data: string; mimeType: "image/png" | "image/jpeg" } | null {
  for (const item of result.content) {
    if (item.type === "image" && typeof item.data === "string") {
      const mimeType = item.mimeType === "image/jpeg" ? "image/jpeg" : "image/png";
      return { data: item.data, mimeType };
    }
  }
  return null;
}

/** Extracts the YAML accessibility tree block from @playwright/mcp's Markdown response. */
export function extractSnapshotYaml(text: string): string {
  const yamlFence = text.match(/```yaml\s*\n([\s\S]*?)```/i);
  if (yamlFence?.[1] !== undefined) {
    return yamlFence[1].trimEnd();
  }
  const anyFence = text.match(/```\s*\n([\s\S]*?)```/);
  if (anyFence?.[1] !== undefined) {
    return anyFence[1].trimEnd();
  }
  return text.trim();
}

/** Extracts the Result section from @playwright/mcp's browser_evaluate text output as JSON. */
function extractEvaluateValueJson(text: string): string {
  const section = text.match(/###\s*Result\s*\n([\s\S]*?)(?:\n###\s|$)/i);
  const raw = (section?.[1] ?? text).trim();
  if (!raw || raw === "undefined") return "null";
  try {
    return JSON.stringify(JSON.parse(raw));
  } catch {
    return JSON.stringify(raw);
  }
}

function filterSnapshotYaml(
  yaml: string,
  onlyInteractive?: boolean,
  includePatterns?: readonly string[],
): string {
  const lines = yaml.split("\n");
  const patterns = (includePatterns ?? []).map((p) => p.toLowerCase()).filter(Boolean);
  if (!onlyInteractive && patterns.length === 0) return yaml;

  const interactiveRole =
    /\b(button|link|textbox|searchbox|combobox|listbox|option|checkbox|radio|switch|tab|menuitem|slider|spinbutton)\b/i;

  const filtered = lines.filter((line) => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    const matchesInteractive = !onlyInteractive || (trimmed.includes("[ref=") && interactiveRole.test(trimmed));
    const matchesPattern =
      patterns.length === 0 || patterns.some((pat) => trimmed.toLowerCase().includes(pat));
    return matchesInteractive && matchesPattern;
  });
  return filtered.length > 0 ? filtered.join("\n") : yaml;
}

/** Browsish has no site grants and no per-tab sharing, so there is no smaller piece of access to give up. */
export const BROWSISH_SHARES_ALL =
  "Browsish gives loopin every tab, so access to one site or tab cannot be removed. Tell the user " +
  "that nothing was changed.";

function errorOutcome(code: CommandError["code"], message: string): ExecuteCommandOutcome {
  return { ok: false, error: { code, message } };
}

export class BrowsishBrowserBridge {
  private rpcId = 1;

  constructor(
    private readonly fetchMcp: (body: string) => Promise<Response>,
  ) {}

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<BrowsishMcpToolResult> {
    const id = this.rpcId++;
    const res = await this.fetchMcp(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    );
    if (res.status === 401) {
      throw new Error("Browsish rejected the delegated token. Run 'loopin login' again.");
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Browsish MCP failed with HTTP ${res.status}${text ? `: ${text}` : ""}`);
    }
    const payload = (await res.json()) as {
      result?: BrowsishMcpToolResult;
      error?: { code?: number; message?: string };
    };
    if (payload.error) {
      throw new Error(payload.error.message || `Browsish MCP error (${payload.error.code ?? "unknown"})`);
    }
    if (!payload.result || !Array.isArray(payload.result.content)) {
      throw new Error(`Browsish MCP returned an invalid response for ${name}`);
    }
    return payload.result;
  }

  async getStatus(wake = false): Promise<BrowsishStatusPayload> {
    const res = await this.callTool("browsish_get_browser", { wake });
    const text = extractText(res);
    if (res.isError) {
      throw new Error(text || "Failed to query Browsish browser status");
    }
    return JSON.parse(text) as BrowsishStatusPayload;
  }

  async describeConnectedBrowser(prefix: string): Promise<{
    browser: ConnectedBrowser;
    status: BrowsishStatusPayload;
  }> {
    const status = await this.getStatus(false);
    const label = status.browser.running ? "Browsish" : "Browsish (sleeping)";
    return {
      status,
      browser: {
        browserPrefix: prefix,
        browserName: label,
        evaluationApi: "browsish-cdp",
      },
    };
  }

  async listTabs(prefix: string, startIndex = 0): Promise<{
    status: BrowsishStatusPayload;
    tabs: ListedTab[];
  }> {
    const status = await this.getStatus(false);
    const browserName = status.browser.running ? "Browsish" : "Browsish (sleeping)";
    const browserKeyId = `browsish:${status.browser.instanceId}`;
    const tabs: ListedTab[] = status.tabs.map((tab, i) => ({
      tabId: tab.tab_id,
      shareId: formatTabShareId(prefix, tab.tab_id),
      url: tab.url || "about:blank",
      title: tab.title || tab.url || "Untitled",
      activeTabGranted: true,
      index: startIndex + i,
      browserPrefix: prefix,
      browserName,
      browserSessionId: status.browser.instanceId,
      browserKeyId,
    }));
    return { status, tabs };
  }

  async inventory(prefix: string): Promise<BrowserInventoryResult> {
    const status = await this.getStatus(false);
    return {
      type: "browser_inventory",
      siteAccess: "permanent",
      grantedOrigins: null,
      openTabs: status.tabs.map((tab, index) => ({
        windowId: 1,
        position: index + 1,
        active: tab.tab_id === status.activeTabId,
        shareId: formatTabShareId(prefix, tab.tab_id),
        access: "live",
        url: tab.url || "about:blank",
        title: tab.title || tab.url || "Untitled",
      })),
      recentlyClosed: [],
    };
  }

  async openTab(prefix: string, url: string): Promise<ExecuteCommandOutcome> {
    try {
      const before = await this.getStatus(true);
      const beforeIds = new Set(before.tabs.map((t) => t.tab_id));

      const created = await this.callTool("browser_tabs", { action: "new" });
      if (created.isError) {
        return errorOutcome("EXECUTION_FAILED", extractText(created) || "Failed to open tab in Browsish");
      }

      const nav = await this.callTool("browser_navigate", { url });
      if (nav.isError) {
        return errorOutcome("EXECUTION_FAILED", extractText(nav) || `Failed to navigate Browsish tab to ${url}`);
      }

      const after = await this.getStatus(true);
      const createdTab =
        after.tabs.find((t) => !beforeIds.has(t.tab_id)) ??
        after.tabs.find((t) => t.tab_id === after.activeTabId) ??
        after.tabs[after.tabs.length - 1];
      const tabId = createdTab?.tab_id ?? after.activeTabId ?? 1;
      const shareId = formatTabShareId(prefix, tabId);
      return {
        ok: true,
        browserPrefix: prefix,
        tabId,
        shareId,
        result: {
          type: "tab_opened",
          tabId,
          shareId,
          activeTabGranted: true,
          note: "Ready for a snapshot.",
        },
      };
    } catch (err) {
      return errorOutcome("EXECUTION_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  async stopSite(
    prefix: string,
    site: string,
  ): Promise<{ ok: true; result: StoppedResult } | { ok: false; error: CommandError }> {
    const parsed = siteHostsFor(site);
    if (!parsed) {
      return {
        ok: false,
        error: {
          code: "EXECUTION_FAILED",
          message: `"${site}" is not a single website. Name one like app.example.com or https://app.example.com.`,
        },
      };
    }
    try {
      const { tabs } = await this.listTabs(prefix);
      const stoppedTabs = tabs.filter((t) => isOnHosts(t.url, parsed.hosts)).map((t) => t.shareId);
      return { ok: true, result: { type: "stopped", site: parsed.host, stoppedTabs, unsharedTabs: [] } };
    } catch (err) {
      return { ok: false, error: { code: "EXECUTION_FAILED", message: err instanceof Error ? err.message : String(err) } };
    }
  }

  async executeTabCommand(
    prefix: string,
    requestedTabId: number | undefined,
    command: TabCommand | { type: string; [key: string]: unknown },
  ): Promise<ExecuteCommandOutcome> {
    // Browsish does not record which tabs an agent opened, so none can be closed safely.
    if (command.type === "browser_close_tab") {
      return errorOutcome("TAB_NOT_OWNED", "Agents cannot close tabs in Browsish. Leave the tab open.");
    }
    if (command.type === "browser_unshare_tab") return errorOutcome("EXECUTION_FAILED", BROWSISH_SHARES_ALL);
    if (command.type === "browser_stop_tab") {
      try {
        const status = await this.getStatus(false);
        const targetTab =
          requestedTabId !== undefined
            ? status.tabs.find((t) => t.tab_id === requestedTabId)
            : status.tabs.find((t) => t.tab_id === status.activeTabId) ?? status.tabs[0];
        if (!targetTab) {
          return errorOutcome(
            "TAB_NOT_FOUND",
            requestedTabId !== undefined
              ? `Browsish tab ${formatTabShareId(prefix, requestedTabId)} is no longer open.`
              : "No tab is open in Browsish.",
          );
        }
        const shareId = formatTabShareId(prefix, targetTab.tab_id);
        return {
          ok: true,
          browserPrefix: prefix,
          tabId: targetTab.tab_id,
          shareId,
          result: { type: "stopped", stoppedTabs: [shareId], unsharedTabs: [] },
        };
      } catch (err) {
        return errorOutcome("EXECUTION_FAILED", err instanceof Error ? err.message : String(err));
      }
    }
    try {
      const status = await this.getStatus(true);
      const targetTab =
        requestedTabId !== undefined
          ? status.tabs.find((t) => t.tab_id === requestedTabId)
          : status.tabs.find((t) => t.tab_id === status.activeTabId) ?? status.tabs[0];

      if (requestedTabId !== undefined && !targetTab) {
        return errorOutcome(
          "TAB_NOT_FOUND",
          `Browsish tab ${formatTabShareId(prefix, requestedTabId)} is no longer open.`,
        );
      }

      const tabId = targetTab?.tab_id ?? status.activeTabId ?? 1;
      const shareId = formatTabShareId(prefix, tabId);

      // Select the requested tab in Playwright when multiple tabs exist.
      const index = targetTab ? status.tabs.indexOf(targetTab) : 0;
      if (status.tabs.length > 1) {
        const sel = await this.callTool("browser_tabs", { action: "select", index });
        if (sel.isError) {
          return errorOutcome("EXECUTION_FAILED", extractText(sel) || "Failed to select Browsish tab");
        }
      }

      const cmd = command as TabCommand;
      const acted = await this.dispatchTabCommand(cmd, targetTab);
      const result = "code" in acted ? acted : await this.awaitPageText(cmd, acted, { tabId, index, shareId });
      if ("code" in result) {
        return { ok: false, error: result };
      }
      return {
        ok: true,
        browserPrefix: prefix,
        tabId,
        shareId,
        result,
      };
    } catch (err) {
      return errorOutcome("EXECUTION_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Waits for the text that `command` expects on the page it led to, as `acted` reports it so far. */
  private async awaitPageText(
    command: TabCommand,
    acted: TabCommandResult,
    tab: SelectedTab,
  ): Promise<TabCommandResult | CommandError> {
    const wait = pageTextWait(command);
    if (!wait || acted.type !== "snapshot") return acted;
    try {
      const shown = await this.captureWhenShown(wait);
      await this.confirmSelected(tab);
      return shown;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return {
        code: "EXECUTION_FAILED",
        message: `The command itself was carried out, so do not repeat it. Waiting for its text failed: ${reason}`,
      };
    }
  }

  /**
   * All sessions share the tab that Browsish's tools work on, and one may have selected another
   * during a long wait. Selecting this one again would in turn pull it from under that session.
   */
  private async confirmSelected({ tabId, index, shareId }: SelectedTab): Promise<void> {
    const [listed, status] = await Promise.all([this.callTool("browser_tabs", { action: "list" }), this.getStatus()]);
    if (listed.isError) throw new Error(extractText(listed) || "Failed to list Browsish tabs");
    const current = extractText(listed).match(/^- (\d+): \(current\)/m)?.[1];
    // The next tab takes the place of one that is closed.
    if (Number(current) === index && status.tabs.some((tab) => tab.tab_id === tabId)) return;
    throw new Error(
      `Browsish was switched to another tab meanwhile. Run 'loopin snapshot --tab ${shareId}' to see the page.`,
    );
  }

  /** Captures the page once it is as `wait` asks, both before and after the capture, or when time is up. */
  private async captureWhenShown(wait: TextWait): Promise<TabCommandResult> {
    const timeoutSec = wait.time ?? TEXT_WAIT_DEFAULT_SEC;
    const deadline = Date.now() + timeoutSec * 1_000;
    let metSince: number | null = null;
    for (;;) {
      const last = Date.now() >= deadline;
      try {
        let page = await this.readPageText(wait);
        metSince = page.unmet === null ? (metSince ?? Date.now()) : null;
        // A text that should be gone may show up only a moment after the page loads.
        if (metSince !== null && (wait.text || last || Date.now() - metSince >= TEXT_GONE_QUIET_MS)) {
          const yaml = await this.snapshotYaml();
          page = await this.readPageText(wait);
          if (page.unmet === null) {
            return { type: "snapshot", url: page.url, title: page.title, yaml, textMatched: true };
          }
          metSince = null;
        }
        if (last) {
          return {
            type: "snapshot",
            url: page.url,
            title: page.title,
            yaml: await this.snapshotYaml(),
            textMatched: false,
            note: `Waited ${timeoutSec}s without success for ${page.unmet}. This is the page as it is now.`,
          };
        }
      } catch (err) {
        // Another page may just be taking this one's place.
        if (last || !(err instanceof BrowsishToolError)) throw err;
        metSince = null;
      }
      await new Promise((resolve) => setTimeout(resolve, TEXT_POLL_INTERVAL_MS));
    }
  }

  /**
   * Reads at one moment which page there is and what of `wait` it lacks, if anything. Browsish's own
   * wait tool takes one text at a time, so it cannot tell whether a page meets both.
   */
  private async readPageText({ text, textGone }: TextWait): Promise<{ unmet: string | null; url: string; title: string }> {
    const res = await this.callTool("browser_evaluate", {
      function: `() => {
        const shown = document.body?.innerText ?? "";
        const has = (needle) => needle !== null && shown.includes(needle);
        return {
          shows: has(${JSON.stringify(text ?? null)}),
          stillShows: has(${JSON.stringify(textGone ?? null)}),
          url: location.href,
          title: document.title,
        };
      }`,
    });
    if (res.isError) throw new BrowsishToolError(extractText(res) || "Evaluation failed");
    const read = PageTextReadingSchema.safeParse(JSON.parse(extractEvaluateValueJson(extractText(res))));
    if (!read.success) throw new BrowsishToolError("Browsish did not report the page's text");
    const { shows, stillShows, url, title } = read.data;
    if (stillShows) return { unmet: `text to disappear: "${textGone}"`, url, title };
    return { unmet: text && !shows ? `text to appear: "${text}"` : null, url, title };
  }

  private async snapshotYaml(): Promise<string> {
    const res = await this.callTool("browser_snapshot", {});
    if (res.isError) throw new BrowsishToolError(extractText(res) || "Snapshot failed");
    return extractSnapshotYaml(extractText(res));
  }

  private async dispatchTabCommand(
    command: TabCommand,
    tab?: BrowsishTabSummary,
  ): Promise<TabCommandResult | CommandError> {
    const fallbackUrl = tab?.url || "about:blank";
    const fallbackTitle = tab?.title || fallbackUrl;

    const actionSnapshot = (text: string, fallbackNote: string): TabCommandResult => ({
      type: "snapshot",
      url: fallbackUrl,
      title: fallbackTitle,
      yaml: extractSnapshotYaml(text),
      ...(text ? {} : { note: fallbackNote }),
    });

    switch (command.type) {
      case "browser_snapshot": {
        const res = await this.callTool("browser_snapshot", {});
        const text = extractText(res);
        if (res.isError) return { code: "EXECUTION_FAILED", message: text || "Snapshot failed" };
        const yaml = filterSnapshotYaml(
          extractSnapshotYaml(text),
          command.onlyInteractive,
          command.includePatterns,
        );
        return {
          type: "snapshot",
          url: fallbackUrl,
          title: fallbackTitle,
          yaml,
        };
      }

      case "browser_click": {
        const res = await this.callTool("browser_click", {
          element: command.element,
          ref: command.ref,
          ...(command.doubleClick ? { doubleClick: true } : {}),
        });
        const text = extractText(res);
        if (res.isError) return { code: "EXECUTION_FAILED", message: text || "Click failed" };
        return actionSnapshot(text, `Clicked ${command.element}`);
      }

      case "browser_hover": {
        const res = await this.callTool("browser_hover", {
          element: command.element,
          ref: command.ref,
        });
        const text = extractText(res);
        if (res.isError) return { code: "EXECUTION_FAILED", message: text || "Hover failed" };
        return actionSnapshot(text, `Hovered ${command.element}`);
      }

      case "browser_drag": {
        const res = await this.callTool("browser_drag", {
          startElement: command.startElement,
          startRef: command.startRef,
          endElement: command.endElement,
          endRef: command.endRef,
        });
        const text = extractText(res);
        if (res.isError) return { code: "EXECUTION_FAILED", message: text || "Drag failed" };
        return actionSnapshot(text, `Dragged ${command.startElement} to ${command.endElement}`);
      }

      case "browser_select_option": {
        const res = await this.callTool("browser_select_option", {
          element: command.element,
          ref: command.ref,
          values: command.values,
        });
        const text = extractText(res);
        if (res.isError) return { code: "EXECUTION_FAILED", message: text || "Select option failed" };
        return actionSnapshot(text, `Selected option in ${command.element}`);
      }

      case "browser_type": {
        const res = await this.callTool("browser_type", {
          element: command.element,
          ref: command.ref,
          text: command.text,
          ...(command.submit ? { submit: true } : {}),
          ...(command.slowly ? { slowly: true } : {}),
        });
        const text = extractText(res);
        if (res.isError) return { code: "EXECUTION_FAILED", message: text || "Type failed" };
        return actionSnapshot(text, `Typed into ${command.element}`);
      }

      case "browser_press_key": {
        const res = await this.callTool("browser_press_key", { key: command.key });
        const text = extractText(res);
        if (res.isError) return { code: "EXECUTION_FAILED", message: text || "Key press failed" };
        return actionSnapshot(text, `Pressed ${command.key}`);
      }

      case "browser_navigate": {
        const res = await this.callTool("browser_navigate", { url: command.url });
        const text = extractText(res);
        if (res.isError) return { code: "EXECUTION_FAILED", message: text || "Navigation failed" };
        const yaml = extractSnapshotYaml(text);
        return {
          type: "snapshot",
          url: command.url,
          title: fallbackTitle,
          yaml,
        };
      }

      case "browser_navigate_back": {
        const res = await this.callTool("browser_navigate_back", {});
        const text = extractText(res);
        if (res.isError) return { code: "EXECUTION_FAILED", message: text || "Navigate back failed" };
        return {
          type: "snapshot",
          url: fallbackUrl,
          title: fallbackTitle,
              yaml: extractSnapshotYaml(text),
        };
      }

      case "browser_navigate_forward": {
        const res = await this.callTool("browser_run_code_unsafe", {
          code: "async (page) => { await page.goForward(); return { url: page.url(), title: await page.title() }; }",
        });
        const text = extractText(res);
        if (res.isError) return { code: "EXECUTION_FAILED", message: text || "Navigate forward failed" };
        const snap = await this.callTool("browser_snapshot", {});
        const snapText = extractText(snap);
        if (snap.isError) return { code: "EXECUTION_FAILED", message: snapText || "Snapshot failed" };
        return {
          type: "snapshot",
          url: fallbackUrl,
          title: fallbackTitle,
          yaml: extractSnapshotYaml(snapText),
        };
      }

      case "browser_take_screenshot": {
        const format = command.raw ? "png" : "jpeg";
        const res = await this.callTool("browser_take_screenshot", {
          type: format,
          ...(command.ref ? { ref: command.ref, element: command.element ?? `element ${command.ref}` } : {}),
        });
        if (res.isError) {
          return { code: "EXECUTION_FAILED", message: extractText(res) || "Screenshot failed" };
        }
        const img = extractImage(res);
        if (!img) {
          return { code: "EXECUTION_FAILED", message: "Browsish screenshot response contained no image data" };
        }
        return {
          type: "screenshot",
          mimeType: img.mimeType,
          base64: img.data,
          ...(command.ref ? { ref: command.ref } : {}),
        };
      }

      case "browser_wait_for": {
        const res = await this.callTool("browser_wait_for", {
          ...(command.time !== undefined ? { time: command.time } : {}),
          ...(command.text !== undefined ? { text: command.text } : {}),
          ...(command.textGone !== undefined ? { textGone: command.textGone } : {}),
        });
        const text = extractText(res);
        if (res.isError) return { code: "EXECUTION_FAILED", message: text || "Wait failed" };
        return actionSnapshot(text, "Wait completed");
      }

      case "browser_evaluate": {
        const res = await this.callTool("browser_evaluate", {
          function: command.function,
          ...(command.ref ? { ref: command.ref, element: command.element ?? `element ${command.ref}` } : {}),
        });
        const text = extractText(res);
        if (res.isError) return { code: "EXECUTION_FAILED", message: text || "Evaluation failed" };
        return {
          type: "evaluate",
          valueJson: extractEvaluateValueJson(text),
        };
      }

      case "browser_done": {
        return {
          type: "done",
        };
      }

      default:
        return {
          code: "INVALID_COMMAND",
          message: `Unsupported Browsish tab command: ${(command as { type: string }).type}`,
        };
    }
  }
}
