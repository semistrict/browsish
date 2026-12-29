import { describe, expect, it } from "vitest";
import { filterPlaywrightSnapshot, pruneSnapshotNoise } from "../src/page/snapshot-filter";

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

  it("filters by includePatterns and retains matched container subtrees", () => {
    const tableYaml = [
      "- table:",
      '  - row "eu-west-payments-02 eu-west Standby":',
      '    - cell "Configure Remove":',
      '      - button "Configure" [ref=e10]',
      '      - button "Remove" [ref=e11]',
      '  - row "us-east-auth-01 us-east Active":',
      '    - cell "Configure Remove":',
      '      - button "Configure" [ref=e12]',
    ].join("\n");

    const filtered = filterPlaywrightSnapshot(tableYaml, { includePatterns: ["eu-west-payments-02"] });
    expect(filtered).toContain('row "eu-west-payments-02 eu-west Standby"');
    expect(filtered).toContain('button "Configure" [ref=e10]');
    expect(filtered).toContain('button "Remove" [ref=e11]');
    expect(filtered).not.toContain("us-east-auth-01");
  });

  it("prunes empty structural wrappers in compact mode and enforces depth", () => {
    const noisy = [
      "- main:",
      "  - generic:",
      "    - group:",
      '      - button "Save" [ref=e1]',
      "  - generic:",
      "    - generic",
      "  - table:",
      "    - rowgroup:",
      '      - row "Row 1":',
      '        - cell "Edit":',
      '          - button "Edit" [ref=e2] [hint="in:Row 1"]',
    ].join("\n");

    const compact = filterPlaywrightSnapshot(noisy, { onlyInteractive: true, compact: true });
    expect(compact).toContain('button "Save" [ref=e1]');
    expect(compact).toContain('button "Edit" [ref=e2] [hint="in:Row 1"]');
    expect(compact).not.toContain("- generic");
    expect(compact).not.toContain("- rowgroup");
    expect(compact).not.toContain("- cell");

    const shallow = filterPlaywrightSnapshot(noisy, { compact: true, depth: 1 });
    expect(shallow).toContain("- main:");
    expect(shallow).toContain('button "Save" [ref=e1]');
    expect(shallow).not.toContain('button "Edit"');
  });

  it("prunes redundant plain table cells whose text is already in the parent row", () => {
    const rawTable = [
      "- table:",
      "  - rowgroup:",
      '    - row "STR-214 eu-west HA GA $380":',
      '      - cell "STR-214" [ref=e1]',
      '      - cell "eu-west" [ref=e2]',
      '      - cell "HA" [ref=e3]',
      '      - cell "GA" [ref=e4]',
      '      - cell "$380" [ref=e5]',
      '    - row "STR-215 eu-west Edit":',
      '      - cell "STR-215" [ref=e6]',
      '      - cell "Edit":',
      '        - button "Edit" [ref=e7]',
    ].join("\n");

    const pruned = pruneSnapshotNoise(rawTable);
    expect(pruned).toContain('- row "STR-214 eu-west HA GA $380"');
    expect(pruned).not.toContain('cell "STR-214"');
    expect(pruned).not.toContain('cell "$380"');
    expect(pruned).toContain('button "Edit" [ref=e7]');
  });
});
