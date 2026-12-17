import { describe, expect, it } from "vitest";
import { delegationResourcesFor, hasDelegatedResource } from "../src/delegation";

describe("Bouncer cross-app delegation helpers", () => {
  it("returns distinct public https target origins", () => {
    expect(delegationResourcesFor("https://loopin.semistrict.com", "https://browsish.semistrict.com/")).toEqual([
      "https://browsish.semistrict.com",
    ]);
    expect(delegationResourcesFor("https://browsish.semistrict.com", "https://loopin.semistrict.com")).toEqual([
      "https://loopin.semistrict.com",
    ]);
  });

  it("excludes self-origin and mismatched loopback/https pairs", () => {
    expect(delegationResourcesFor("https://loopin.semistrict.com", "https://loopin.semistrict.com")).toEqual([]);
    expect(delegationResourcesFor("http://127.0.0.1:8787", "https://browsish.semistrict.com")).toEqual([]);
    expect(delegationResourcesFor("https://loopin.semistrict.com", "http://127.0.0.1:8788")).toEqual([]);
    expect(delegationResourcesFor("https://loopin.semistrict.com:8443", "https://browsish.semistrict.com")).toEqual(
      [],
    );
  });

  it("allows distinct loopback dev origin pairs", () => {
    expect(delegationResourcesFor("http://127.0.0.1:8787", "http://127.0.0.1:8788")).toEqual([
      "http://127.0.0.1:8788",
    ]);
    expect(delegationResourcesFor("http://localhost:8787", "http://127.0.0.1:8788")).toEqual([
      "http://127.0.0.1:8788",
    ]);
  });

  it("matches normalized delegated origins", () => {
    expect(hasDelegatedResource(["https://browsish.semistrict.com"], "https://browsish.semistrict.com/")).toBe(true);
    expect(hasDelegatedResource(["https://browsish.semistrict.com"], "https://other.example.com")).toBe(false);
    expect(hasDelegatedResource(undefined, "https://browsish.semistrict.com")).toBe(false);
  });
});
