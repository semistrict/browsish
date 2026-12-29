import { describe, expect, it } from "vitest";
import { compactSnapshotYaml, diffSnapshotYaml } from "../src/tabs/snapshot-diff";

describe("compactSnapshotYaml", () => {
  it("returns snapshots within budget unchanged", () => {
    const yaml = '- heading "Hello"\n- button "Go" [ref=e1]';
    expect(compactSnapshotYaml(yaml, 1000)).toEqual({ yaml, compacted: false });
  });

  it("collapses long repetitive sibling runs while preserving protected landmarks and dialogs", () => {
    const cards = Array.from({ length: 120 }, (_, i) => [
      `  - article:`,
      `    - heading "Product ${i + 1}"`,
      `    - paragraph: Precision engineered hardware unit with extended telemetry and warranty coverage #${i + 1}`,
      `    - button "Select Product ${i + 1}" [ref=e${100 + i}]`,
    ].join("\n"));
    const yaml = [
      '- navigation "Main":',
      '  - link "Deals" [ref=e1]',
      '- main:',
      ...cards,
      '- dialog "Checkout":',
      '  - button "Complete Order" [ref=e999]',
    ].join("\n");

    expect(yaml.length).toBeGreaterThan(18_000);
    const res = compactSnapshotYaml(yaml, 18_000);
    expect(res.compacted).toBe(true);
    expect(res.yaml.length).toBeLessThanOrEqual(18_000);
    expect(res.yaml).toContain('link "Deals" [ref=e1]');
    expect(res.yaml).toContain('button "Complete Order" [ref=e999]');
    expect(res.yaml).toContain("more article items omitted");
  });
});

describe("diffSnapshotYaml", () => {
  it("reports no page changes when snapshots are identical", () => {
    const yaml = '- heading "Title"\n- button "Save" [ref=e1]';
    const res = diffSnapshotYaml(yaml, yaml);
    expect(res.isDiff).toBe(true);
    expect(res.unchanged).toBe(true);
    expect(res.yaml).toContain("no page changes");
  });

  it("emits only changed checkbox and newly opened dialog with ancestor context", () => {
    const baseCards = Array.from({ length: 40 }, (_, i) => `  - article: Card ${i + 1} [ref=e${i + 10}]`);
    const prev = [
      '- main:',
      '  - checkbox "Agree" [ref=e1]',
      ...baseCards,
    ].join("\n");
    const next = [
      '- main:',
      '  - checkbox "Agree" [checked] [ref=e1]',
      ...baseCards,
      '- dialog "Confirm":',
      '  - button "Complete Order" [ref=e200]',
    ].join("\n");

    const res = diffSnapshotYaml(prev, next);
    expect(res.isDiff).toBe(true);
    expect(res.unchanged).toBe(false);
    expect(res.yaml).toContain("@@ line ");
    expect(res.yaml).toContain('-   - checkbox "Agree" [ref=e1]');
    expect(res.yaml).toContain('+   - checkbox "Agree" [checked] [ref=e1]');
    expect(res.yaml).toContain('dialog "Confirm"');
    expect(res.yaml).toContain('button "Complete Order" [ref=e200]');
    expect(res.yaml).not.toContain("Card 15");
    expect(res.yaml.length).toBeLessThan(prev.length / 3);
  });

  it("falls back to full snapshot when the majority of the page changes", () => {
    const prev = Array.from({ length: 20 }, (_, i) => `- row "Compute ${i}" [ref=e${i}]`).join("\n");
    const next = Array.from({ length: 20 }, (_, i) => `- row "Storage ${i}" [ref=e${100 + i}]`).join("\n");
    const res = diffSnapshotYaml(prev, next);
    expect(res.isDiff).toBe(false);
    expect(res.yaml).toBe(next);
  });
});
