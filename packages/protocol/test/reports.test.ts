import { describe, expect, it } from "vitest";
import {
  CreateProblemReportRequestSchema,
  listIncludedAttachments,
  normalizeReportIdentifier,
  UpdateProblemReportRequestSchema,
} from "../src/reports";

describe("problem report schemas", () => {
  it("validates minimal diagnostics-only reports and rejects empty summaries", () => {
    const ok = CreateProblemReportRequestSchema.safeParse({
      summary: "  loopin type fails in contenteditable  ",
      source: "cli",
    });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.summary).toBe("loopin type fails in contenteditable");
    }

    const empty = CreateProblemReportRequestSchema.safeParse({
      summary: "   ",
      source: "cli",
    });
    expect(empty.success).toBe(false);
  });

  it("validates opt-in screenshot base64 and lists included attachment kinds", () => {
    const bad = CreateProblemReportRequestSchema.safeParse({
      summary: "Broken screenshot",
      source: "mcp-stdio",
      attachments: {
        screenshot: { mimeType: "image/png", base64: "not valid base64!!!" },
      },
    });
    expect(bad.success).toBe(false);

    expect(listIncludedAttachments(undefined)).toEqual([]);
    expect(
      listIncludedAttachments({
        tabUrl: "https://example.com/",
        snapshotYaml: "- button",
        screenshot: { mimeType: "image/png", base64: "AQID" },
      }),
    ).toEqual(["tab_url", "snapshot", "screenshot"]);
  });

  it("normalizes report references and internal IDs", () => {
    expect(normalizeReportIdentifier(" r-ab23cd45 ")).toBe("R-AB23CD45");
    expect(normalizeReportIdentifier("rep_abc123def4567890")).toBe("rep_abc123def4567890");
    expect(normalizeReportIdentifier("../etc/passwd")).toBeNull();
    expect(normalizeReportIdentifier("R-1")).toBeNull();
  });

  it("validates status updates", () => {
    expect(
      UpdateProblemReportRequestSchema.safeParse({ status: "resolved", resolutionNote: "Fixed in 0.4.0" }).success,
    ).toBe(true);
    expect(UpdateProblemReportRequestSchema.safeParse({ status: "closed" }).success).toBe(false);
  });
});
