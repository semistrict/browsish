/** Derives the sibling HTTP/3 `/media-stream` URL for a page `/ws` endpoint, or null for surfaces. */
export function deriveMediaStreamUrl(rawWsUrl: string): string | null {
  try {
    const parsed = new URL(rawWsUrl);
    if (parsed.searchParams.get("media_split") === "0") return null;
    if (parsed.pathname.endsWith("/ws/surface")) return null;
    if (!parsed.pathname.endsWith("/ws")) return null;
    parsed.protocol = parsed.protocol === "wss:" ? "https:" : "http:";
    parsed.pathname = `${parsed.pathname.slice(0, -3)}/media-stream`;
    parsed.searchParams.delete("media_split");
    parsed.searchParams.delete("viewer_id");
    parsed.searchParams.delete("session");
    return parsed.toString();
  } catch {
    return null;
  }
}

/** The `/ws` URL to connect to, telling the server how this client can take what it sends. */
export function viewerSocketUrl(rawWsUrl: string, takes: { mediaSplit: boolean }): string {
  try {
    const parsed = new URL(rawWsUrl);
    if (takes.mediaSplit) parsed.searchParams.set("media_split", "1");
    parsed.searchParams.set("patches", "1");
    return parsed.toString();
  } catch {
    return rawWsUrl;
  }
}
