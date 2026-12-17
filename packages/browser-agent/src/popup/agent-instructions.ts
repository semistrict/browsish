export function buildTabShareUrl(backendUrl: string, shareId: string): string {
  return `${backendUrl.replace(/\/+$/, "")}/tab/${shareId}`;
}

export function buildTabShareMessage(backendUrl: string, shareId: string): string {
  return `User has shared tab ${buildTabShareUrl(backendUrl, shareId)}`;
}
