import { describe, expect, it, vi } from "vitest";
import { collectBrowserInventory, sharedOnlyInventory } from "../src/inventory";

const peers = [
  { browserPrefix: "k", browserName: "Chrome" },
  { browserPrefix: "d", browserName: "Loopin" },
];

describe("browser inventory", () => {
  it("isolates failures, deduplicates live hosts and discards stale paused metadata on legacy browsers", async () => {
    const report = await collectBrowserInventory(peers, undefined, async ({ browserPrefix }) => {
      if (browserPrefix === "d") throw new Error("Disconnected");
      return sharedOnlyInventory([
        { shareId: "k1", activeTabGranted: true, url: "https://site.test/page" },
        { shareId: "k2", activeTabGranted: true, url: "https://site.test/other" },
        { shareId: "k3", activeTabGranted: false, url: "https://paused.test/", title: "Previous" },
      ]);
    });
    expect(report.browsers[0]).toMatchObject({
      ok: true, liveDomains: ["site.test"], grantedOrigins: null, recentlyClosed: null,
    });
    expect(JSON.stringify(report)).not.toMatch(/paused\.test|Previous/);
    expect(report.browsers[1]).toEqual({ ...peers[1], ok: false, error: "Disconnected" });
  });

  it("queries only the requested browser and never substitutes another", async () => {
    const read = vi.fn(async () => sharedOnlyInventory([]));
    await collectBrowserInventory(peers, "d", read);
    await expect(collectBrowserInventory(peers, "x", read)).rejects.toThrow("unavailable");
    expect(read.mock.calls).toEqual([[peers[1]]]);
  });
});
