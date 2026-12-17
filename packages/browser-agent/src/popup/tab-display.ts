/** Pure helpers for describing tabs in the popup. */

export function isScriptableUrl(url?: string): boolean {
  if (!url) return false;
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** Host for web pages, scheme name (e.g. "chrome") for browser pages, "" if unparseable. */
export function formatHost(url?: string): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.host;
    return parsed.protocol.replace(/:$/, "");
  } catch {
    return "";
  }
}

export interface Monogram {
  letter: string;
  /** Stable hue in degrees, derived from the host. */
  hue: number;
}

/** Fallback icon when a tab has no loadable favicon. */
export function monogramFor(url?: string): Monogram {
  const host = formatHost(url).replace(/^www\./, "");
  const letter = host.match(/[a-z0-9]/i)?.[0]?.toUpperCase() ?? "?";
  let hash = 0;
  for (const ch of host) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return { letter, hue: hash % 360 };
}
