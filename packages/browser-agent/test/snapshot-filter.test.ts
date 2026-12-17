import { describe, expect, it } from "vitest";
import { filterPlaywrightSnapshot } from "../src/page/snapshot-filter";

describe("Playwright-MCP SnapshotFilter", () => {
  const sampleYaml = [
    "- banner:",
    '  - heading "Flamingo Console" [level=1]',
    '  - link "Sign out" [ref=e1]:',
    "    - /url: /auth/logout",
    "- main:",
    '  - paragraph: Welcome back',
    '  - textbox "my-app-db" [ref=e2]',
    '  - generic [ref=e3] [cursor=pointer]: Quick action',
  ].join("\n");

  it("keeps hierarchy while filtering to interactive + pointer-cursor elements", () => {
    const filtered = filterPlaywrightSnapshot(sampleYaml, { onlyInteractive: true });
    expect(filtered).toContain("- banner:");
    expect(filtered).toContain('link "Sign out" [ref=e1]');
    expect(filtered).toContain('textbox "my-app-db" [ref=e2]');
    expect(filtered).toContain("[cursor=pointer]");
    expect(filtered).not.toContain('heading "Flamingo Console"');
    expect(filtered).not.toContain("Welcome back");
  });

  it("filters by includePatterns", () => {
    const filtered = filterPlaywrightSnapshot(sampleYaml, { includePatterns: ["textbox"] });
    expect(filtered).toContain("- main:");
    expect(filtered).toContain('textbox "my-app-db" [ref=e2]');
    expect(filtered).not.toContain('link "Sign out"');
  });
});
