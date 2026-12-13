export interface TabShareOptions {
  e2eeOnly?: boolean;
}

export function buildTabShareUrl(
  backendUrl: string,
  shareId: string,
  options: TabShareOptions = {},
): string {
  const base = `${backendUrl.replace(/\/+$/, "")}/tab/${shareId}`;
  return options.e2eeOnly !== false ? `${base}?e2ee=1` : base;
}

export function buildTabShareMessage(
  backendUrl: string,
  shareId: string,
  options: TabShareOptions = {},
): string {
  return `User has shared tab ${buildTabShareUrl(backendUrl, shareId, options)}`;
}
