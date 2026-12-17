/**
 * Helpers for Bouncer cross-app delegation (`trusted_clients` + `additional_resources` + RFC 8693
 * token exchange) shared between Loopin and Browsish.
 */

export const DEFAULT_LOOPIN_ORIGIN = "https://loopin.semistrict.com" as const;

function parseOrigin(raw: string | undefined | null): URL | null {
  if (!raw || !raw.trim()) return null;
  try {
    const url = new URL(raw.trim());
    if (url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

function isPublicHttpsOrigin(url: URL): boolean {
  return url.protocol === "https:" && url.port === "";
}

function isLoopbackDevOrigin(url: URL): boolean {
  return (
    url.protocol === "http:" &&
    url.port !== "" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1")
  );
}

/**
 * Returns `[normalizedTargetOrigin]` when `targetOrigin` is a valid Bouncer cross-app delegation
 * target for `primaryOrigin` (both public `https://` on default port 443 and distinct, or both
 * loopback dev `http://` origins and distinct), else `[]`.
 */
export function delegationResourcesFor(
  primaryOrigin: string | undefined | null,
  targetOrigin: string | undefined | null,
): string[] {
  const primary = parseOrigin(primaryOrigin);
  const target = parseOrigin(targetOrigin);
  if (!primary || !target || primary.origin === target.origin) return [];
  if (isPublicHttpsOrigin(primary) && isPublicHttpsOrigin(target)) {
    return [target.origin];
  }
  if (isLoopbackDevOrigin(primary) && isLoopbackDevOrigin(target)) {
    return [target.origin];
  }
  return [];
}

/** Whether `resources` includes the normalized origin of `targetOrigin`. */
export function hasDelegatedResource(
  resources: readonly string[] | undefined | null,
  targetOrigin: string | undefined | null,
): boolean {
  if (!resources || resources.length === 0) return false;
  const target = parseOrigin(targetOrigin);
  if (!target) return false;
  return resources.some((entry) => parseOrigin(entry)?.origin === target.origin);
}
