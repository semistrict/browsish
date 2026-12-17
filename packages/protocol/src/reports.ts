import { z } from "zod";

export const PROBLEM_REPORT_SOURCES = ["cli", "mcp-stdio", "mcp-hosted"] as const;
export const ProblemReportSourceSchema = z.enum(PROBLEM_REPORT_SOURCES);
export type ProblemReportSource = z.infer<typeof ProblemReportSourceSchema>;

export const PROBLEM_REPORT_STATUSES = ["open", "resolved"] as const;
export const ProblemReportStatusSchema = z.enum(PROBLEM_REPORT_STATUSES);
export type ProblemReportStatus = z.infer<typeof ProblemReportStatusSchema>;

export const ProblemReportStatusFilterSchema = z.enum(["open", "resolved", "all"]);
export type ProblemReportStatusFilter = z.infer<typeof ProblemReportStatusFilterSchema>;

export const MAX_REPORT_SUMMARY_CHARS = 200;
export const MAX_REPORT_DETAILS_CHARS = 20_000;
export const MAX_REPORT_ERROR_MESSAGE_CHARS = 2_000;
export const MAX_REPORT_SNAPSHOT_CHARS = 200_000;
export const MAX_REPORT_SCREENSHOT_BASE64_CHARS = 5_500_000;
export const MAX_REPORT_RESOLUTION_NOTE_CHARS = 4_000;
export const MAX_REPORT_BODY_BYTES = 6 * 1024 * 1024;
export const REPORTS_PER_HOUR_PER_USER = 20;

/** Safe per-browser metadata collected automatically (no URLs, titles, or page content). */
export const ProblemReportBrowserInfoSchema = z.object({
  prefix: z.string().min(1).max(8),
  name: z.string().min(1).max(128),
  authMode: z.enum(["bouncer-cert", "manual-pair", "hosted"]).optional(),
  evaluationApi: z.string().max(64).optional(),
  extensionVersion: z.string().max(32).optional(),
  online: z.boolean().optional(),
});
export type ProblemReportBrowserInfo = z.infer<typeof ProblemReportBrowserInfoSchema>;

/** Safe diagnostic metadata included by default; contains no page URLs, titles, snapshots, or screenshots. */
export const ProblemReportDiagnosticsSchema = z.object({
  cliVersion: z.string().max(32).optional(),
  nodeVersion: z.string().max(32).optional(),
  os: z.string().max(128).optional(),
  origin: z.string().max(256).optional(),
  authMode: z.enum(["bouncer-cert", "session-token", "hosted-oauth", "none"]).optional(),
  sessionName: z.string().max(64).optional(),
  command: z.string().max(64).optional(),
  errorCode: z.string().max(64).optional(),
  errorMessage: z.string().max(MAX_REPORT_ERROR_MESSAGE_CHARS).optional(),
  browsers: z.array(ProblemReportBrowserInfoSchema).max(32).optional(),
});
export type ProblemReportDiagnostics = z.infer<typeof ProblemReportDiagnosticsSchema>;

export const ProblemReportScreenshotInputSchema = z.object({
  mimeType: z.enum(["image/png", "image/jpeg"]),
  base64: z
    .string()
    .min(1)
    .max(MAX_REPORT_SCREENSHOT_BASE64_CHARS)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/, "Screenshot must be valid base64"),
});
export type ProblemReportScreenshotInput = z.infer<typeof ProblemReportScreenshotInputSchema>;

/** Strictly opt-in page context attached only when the user or agent explicitly requests it. */
export const ProblemReportAttachmentsInputSchema = z.object({
  tabUrl: z.string().max(4096).optional(),
  tabTitle: z.string().max(512).optional(),
  tabShareId: z.string().max(32).optional(),
  snapshotYaml: z.string().max(MAX_REPORT_SNAPSHOT_CHARS).optional(),
  screenshot: ProblemReportScreenshotInputSchema.optional(),
});
export type ProblemReportAttachmentsInput = z.infer<typeof ProblemReportAttachmentsInputSchema>;

export const CreateProblemReportRequestSchema = z.object({
  summary: z.string().trim().min(1, "Summary is required").max(MAX_REPORT_SUMMARY_CHARS),
  details: z.string().trim().max(MAX_REPORT_DETAILS_CHARS).optional(),
  source: ProblemReportSourceSchema,
  diagnostics: ProblemReportDiagnosticsSchema.optional(),
  attachments: ProblemReportAttachmentsInputSchema.optional(),
});
export type CreateProblemReportRequest = z.infer<typeof CreateProblemReportRequestSchema>;

export const ProblemReportAttachmentKindSchema = z.enum(["tab_url", "snapshot", "screenshot"]);
export type ProblemReportAttachmentKind = z.infer<typeof ProblemReportAttachmentKindSchema>;

export const CreateProblemReportResponseSchema = z.object({
  id: z.string().min(1),
  reference: z.string().min(1),
  status: ProblemReportStatusSchema,
  createdAt: z.string().min(1),
  attachmentsIncluded: z.array(ProblemReportAttachmentKindSchema),
});
export type CreateProblemReportResponse = z.infer<typeof CreateProblemReportResponseSchema>;

export const ProblemReportSummarySchema = z.object({
  id: z.string().min(1),
  reference: z.string().min(1),
  status: ProblemReportStatusSchema,
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  source: ProblemReportSourceSchema,
  summary: z.string().min(1),
  reporterSub: z.string().min(1),
  cliVersion: z.string().nullable(),
  os: z.string().nullable(),
  command: z.string().nullable(),
  errorCode: z.string().nullable(),
  browserNames: z.array(z.string()),
  hasUrl: z.boolean(),
  hasSnapshot: z.boolean(),
  hasScreenshot: z.boolean(),
  resolvedAt: z.string().nullable(),
  resolvedBy: z.string().nullable(),
  resolutionNote: z.string().nullable(),
});
export type ProblemReportSummary = z.infer<typeof ProblemReportSummarySchema>;

export const ProblemReportAttachmentsDetailSchema = z.object({
  tabUrl: z.string().optional(),
  tabTitle: z.string().optional(),
  tabShareId: z.string().optional(),
  snapshotYaml: z.string().optional(),
  screenshot: z
    .object({
      mimeType: z.enum(["image/png", "image/jpeg"]),
      sizeBytes: z.number().int().nonnegative(),
      base64: z.string().optional(),
    })
    .optional(),
});
export type ProblemReportAttachmentsDetail = z.infer<typeof ProblemReportAttachmentsDetailSchema>;

export const ProblemReportDetailSchema = ProblemReportSummarySchema.extend({
  details: z.string().nullable(),
  diagnostics: ProblemReportDiagnosticsSchema,
  attachments: ProblemReportAttachmentsDetailSchema,
});
export type ProblemReportDetail = z.infer<typeof ProblemReportDetailSchema>;

export const ListProblemReportsResponseSchema = z.object({
  reports: z.array(ProblemReportSummarySchema),
  nextCursor: z.string().nullable(),
});
export type ListProblemReportsResponse = z.infer<typeof ListProblemReportsResponseSchema>;

export const UpdateProblemReportRequestSchema = z.object({
  status: ProblemReportStatusSchema,
  resolutionNote: z.string().trim().max(MAX_REPORT_RESOLUTION_NOTE_CHARS).optional(),
});
export type UpdateProblemReportRequest = z.infer<typeof UpdateProblemReportRequestSchema>;

export const UpdateProblemReportResponseSchema = z.object({
  report: ProblemReportSummarySchema,
});
export type UpdateProblemReportResponse = z.infer<typeof UpdateProblemReportResponseSchema>;

const REPORT_REF_PATTERN = /^R-[A-Z0-9]{6,12}$/i;
const REPORT_ID_PATTERN = /^rep_[a-z0-9]{12,40}$/;

/** Normalizes a report reference (`R-...`) or internal ID (`rep_...`), or returns null if invalid. */
export function normalizeReportIdentifier(raw: string): string | null {
  const trimmed = raw.trim();
  if (REPORT_REF_PATTERN.test(trimmed)) return trimmed.toUpperCase();
  if (REPORT_ID_PATTERN.test(trimmed)) return trimmed;
  return null;
}

/** Lists which opt-in page attachments are present on a report payload. */
export function listIncludedAttachments(
  attachments?: ProblemReportAttachmentsInput | null,
): ProblemReportAttachmentKind[] {
  if (!attachments) return [];
  const kinds: ProblemReportAttachmentKind[] = [];
  if (attachments.tabUrl || attachments.tabTitle || attachments.tabShareId) {
    kinds.push("tab_url");
  }
  if (attachments.snapshotYaml) {
    kinds.push("snapshot");
  }
  if (attachments.screenshot) {
    kinds.push("screenshot");
  }
  return kinds;
}
