import { z } from "zod";
import { ConnectedBrowserSchema, type ConnectedBrowser } from "./browsers";

export const RECENT_TAB_LIMIT = 20;

const TabLabelSchema = z.object({
  title: z.string().optional(),
  url: z.string().optional(),
  agent: z.string().optional(),
});

export const ClosedTabSchema = TabLabelSchema.extend({
  closedAt: z.number().int().nonnegative().max(8.64e15),
});
export type ClosedTab = z.infer<typeof ClosedTabSchema>;

// A window position helps the user find a private tab without giving the agent a
// share ID, URL or title. Only live shares can carry page metadata.
const OpenTabSchema = z.object({
  windowId: z.number().int().optional(),
  position: z.number().int().positive().optional(),
  active: z.boolean().optional(),
});
const SharedTabSchema = OpenTabSchema.extend({ shareId: z.string().min(2), agent: z.string().optional() });

export const BrowserInventoryResultSchema = z.object({
  type: z.literal("browser_inventory"),
  siteAccess: z.enum(["per-site", "permanent", "unknown"]),
  grantedOrigins: z.array(z.string()).nullable(),
  openTabs: z.array(z.discriminatedUnion("access", [
    OpenTabSchema.extend({ access: z.literal("unshared") }),
    SharedTabSchema.extend({ access: z.literal("paused"), requestedSite: z.string().optional() }),
    SharedTabSchema.extend({ access: z.literal("live"), ...TabLabelSchema.shape }),
  ])),
  recentlyClosed: z.array(ClosedTabSchema).max(RECENT_TAB_LIMIT).nullable(),
});
export type BrowserInventoryResult = z.infer<typeof BrowserInventoryResultSchema>;

export const BrowserInventoryReportSchema = z.object({
  browsers: z.array(z.discriminatedUnion("ok", [
    ConnectedBrowserSchema.extend({
      ok: z.literal(true),
      ...BrowserInventoryResultSchema.omit({ type: true }).shape,
      liveDomains: z.array(z.string()),
    }),
    ConnectedBrowserSchema.extend({ ok: z.literal(false), error: z.string() }),
  ])),
});
export type BrowserInventoryReport = z.infer<typeof BrowserInventoryReportSchema>;

/** Older agents can still list shares. Unknown grants and history must not look empty. */
export function sharedOnlyInventory(tabs: readonly {
  shareId: string; windowId?: number; agent?: string; activeTabGranted: boolean; url?: string; title?: string;
}[]): BrowserInventoryResult {
  return {
    type: "browser_inventory",
    siteAccess: "unknown",
    grantedOrigins: null,
    recentlyClosed: null,
    openTabs: tabs.map(({ shareId, windowId, agent, activeTabGranted, url, title }) =>
      activeTabGranted
        ? { access: "live", shareId, windowId, agent, url, title }
        : { access: "paused", shareId, windowId, agent }),
  };
}

/** Scope before dispatch. One disconnected browser must not hide the other reports. */
export async function collectBrowserInventory<T extends ConnectedBrowser>(
  connected: readonly T[],
  prefix: string | undefined,
  read: (browser: T) => Promise<BrowserInventoryResult>,
): Promise<BrowserInventoryReport> {
  const selected = connected.filter((browser) => prefix === undefined || browser.browserPrefix === prefix);
  if (prefix !== undefined && !selected.length) throw new Error(`Browser '${prefix}' is unavailable.`);
  const browsers = await Promise.all(selected.map(async (browser) => {
    const { browserName, browserPrefix, evaluationApi } = browser;
    try {
      const { openTabs, siteAccess, grantedOrigins, recentlyClosed } = await read(browser);
      const domains = new Set<string>();
      for (const tab of openTabs) {
        if (tab.access !== "live" || !tab.url || !URL.canParse(tab.url)) continue;
        const url = new URL(tab.url);
        if (url.protocol === "http:" || url.protocol === "https:") domains.add(url.hostname);
      }
      return {
        browserName, browserPrefix, evaluationApi, ok: true as const, siteAccess, grantedOrigins,
        liveDomains: [...domains].sort(), openTabs, recentlyClosed,
      };
    } catch (err) {
      return { browserName, browserPrefix, evaluationApi, ok: false as const, error: err instanceof Error ? err.message : String(err) };
    }
  }));
  return { browsers };
}
