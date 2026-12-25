import type { TabGrant } from "@loopin/protocol";
import type { BrowserPlatform } from "../platform";
import { originMatchesPattern } from "../site-access";

/**
 * Reads the browser's saved grants, and returns what lets loopin into a page at a given URL. Ask
 * only about pages loopin can read now. The answer is `undefined` where the host cannot tell.
 */
export async function readTabGrants(
  platform: Pick<BrowserPlatform, "tabAccess" | "tabs">,
): Promise<(url: string | undefined) => TabGrant | undefined> {
  if (platform.tabAccess === "permanent") return () => "permanent";
  const patterns = await platform.tabs.grantedOrigins?.();
  return (url) => {
    if (!patterns || !url) return undefined;
    return patterns.some((pattern) => originMatchesPattern(url, pattern)) ? "saved" : "temporary";
  };
}
