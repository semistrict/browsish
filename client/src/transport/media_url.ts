/**
 * The URL of a page's stream `name`, which lies next to its `/ws` endpoint and takes the same
 * parameters but for those of the connection itself, and `params`. Null for surfaces.
 */
export function siblingStreamUrl(
  rawWsUrl: string,
  name: "media-stream" | "image-stream",
  params: Record<string, string> = {},
): string | null {
  try {
    const parsed = new URL(rawWsUrl);
    if (parsed.searchParams.get("media_split") === "0") return null;
    if (parsed.pathname.endsWith("/ws/surface")) return null;
    if (!parsed.pathname.endsWith("/ws")) return null;
    parsed.protocol = parsed.protocol === "wss:" ? "https:" : "http:";
    parsed.pathname = `${parsed.pathname.slice(0, -3)}/${name}`;
    if (name === "media-stream" && parsed.searchParams.get("audio_split") === "1") {
      parsed.searchParams.set("lane", "video");
    }
    for (const own of ["audio_split", "media_split", "viewer_id", "session"]) parsed.searchParams.delete(own);
    for (const [key, value] of Object.entries(params)) parsed.searchParams.set(key, value);
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * The `/ws` URL to connect to, telling the server how this client can take what it sends:
 * `imagesKey` names the image stream it will open.
 */
export function viewerSocketUrl(
  rawWsUrl: string,
  takes: { mediaSplit: boolean; imagesKey: string | null },
): string {
  try {
    const parsed = new URL(rawWsUrl);
    if (takes.mediaSplit) parsed.searchParams.set("media_split", "1");
    if (takes.imagesKey) parsed.searchParams.set("images", takes.imagesKey);
    parsed.searchParams.set("patches", "1");
    parsed.searchParams.set("typing", "1");
    return parsed.toString();
  } catch {
    return rawWsUrl;
  }
}
