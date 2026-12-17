/** Which Chromium-based browser runs the extension, from its user-agent hints. */
export function detectBrowserName(): string {
  const nav = globalThis.navigator as Navigator & {
    brave?: unknown;
    userAgentData?: { brands?: Array<{ brand: string }> };
  };
  if (nav?.brave) return "Brave";
  const brands = nav?.userAgentData?.brands?.map((b) => b.brand.toLowerCase()) ?? [];
  if (brands.some((b) => b.includes("brave"))) return "Brave";
  if (brands.some((b) => b.includes("edge"))) return "Edge";
  if (brands.some((b) => b.includes("opera"))) return "Opera";
  if (brands.some((b) => b.includes("vivaldi"))) return "Vivaldi";
  if (brands.some((b) => b.includes("google chrome"))) return "Chrome";

  const ua = nav?.userAgent ?? "";
  if (ua.includes("Edg/")) return "Edge";
  if (ua.includes("OPR/")) return "Opera";
  if (ua.includes("Vivaldi/")) return "Vivaldi";
  if (ua.includes("Chrome/")) return "Chrome";
  return "Chromium";
}
