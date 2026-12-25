import { describe, expect, it } from "vitest";
import { grantsForSite, isOnHosts } from "../src/site-access";

describe("grantsForSite", () => {
  it("counts the grant of the www. or apex host, which the popup saves together, as the site's own", () => {
    const pair = ["*://example.com/*", "*://www.example.com/*"];
    const others = ["*://app.example.com/*", "*://example.org/*", "https://notexample.com/*"];
    for (const site of ["https://example.com", "https://www.example.com/path?q=1"]) {
      expect(grantsForSite(site, [...pair, ...others])).toMatchObject({ own: pair, wider: [] });
    }
    expect(grantsForSite("https://app.example.com", [...pair, ...others]).own).toEqual(["*://app.example.com/*"]);
  });

  it("matches a grant whatever its scheme or port, as Chrome ignores the port", () => {
    const own = ["http://localhost:3000/*", "https://localhost/*"];
    expect(grantsForSite("http://localhost:8080/", own)).toEqual({ hosts: ["localhost"], own, wider: [] });
  });

  it.each(["*://*/*", "<all_urls>", "https://*/*", "*://*.example.com/*"])("sees that %s also covers other sites", (pattern) => {
    expect(grantsForSite("https://app.example.com", [pattern, "*://app.example.com/*"]))
      .toMatchObject({ own: ["*://app.example.com/*"], wider: [pattern] });
  });

  it("treats a host with a trailing dot as the same host, and gives the grants back as they are", () => {
    const pair = ["*://example.com/*", "*://www.example.com./*"];
    expect(grantsForSite("https://example.com./", pair).own).toEqual(pair);
    expect(grantsForSite("https://app.example.com.", ["*://*.example.com/*"]).wider).toEqual(["*://*.example.com/*"]);
    const { hosts } = grantsForSite("https://example.com", []);
    expect(isOnHosts("https://example.com./page", hosts)).toBe(true);
    expect(isOnHosts("https://app.example.com/", hosts)).toBe(false);
    expect(isOnHosts(undefined, hosts)).toBe(false);
  });

  it("keeps hosts under a shared suffix apart", () => {
    expect(grantsForSite("https://a.github.io", ["*://b.github.io/*", "*://github.io/*"]))
      .toMatchObject({ own: [], wider: [] });
  });

  it.each(["https://*.example.com", "file:///etc", "https://"])("refuses %s, which is not one website", (site) => {
    expect(() => grantsForSite(site, [])).toThrow();
  });
});
