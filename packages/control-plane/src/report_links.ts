// Signed links to a problem report's files (reports.ts): what the admin MCP tools hand an agent,
// so it can fetch screenshots and load a recording into a replay viewer without a session.

import { REPORT_FILE_TTL_SEC, signReportFileToken, verifyReportFileToken } from "./auth.ts";
import type { SignedDownload } from "./r2_download.ts";
import {
  isReportFileName,
  isActiveReport,
  reportExpiresAt,
  REPORT_FILES,
  reportFileKey,
  type ReportFileName,
} from "./reports.ts";

export const REPORT_FILE_PATH = "/api/report-files/";

export async function reportFileUrl(
  secret: string,
  origin: string,
  reportId: string,
  name: ReportFileName,
): Promise<string> {
  const token = await signReportFileToken(secret, {
    reportId,
    name,
    exp: Math.min(Math.floor(reportExpiresAt(reportId) / 1000), Math.floor(Date.now() / 1000) + REPORT_FILE_TTL_SEC),
  });
  return `${origin}${REPORT_FILE_PATH}${token}`;
}

/** The file a report file link's `token` names, or null when it is not a valid link. */
export async function resolveReportFileLink(
  secret: string,
  token: string,
): Promise<SignedDownload | null> {
  const payload = await verifyReportFileToken(secret, token);
  if (!payload || !isActiveReport(payload.reportId) || !isReportFileName(payload.name)) return null;
  return {
    key: reportFileKey(payload.reportId, payload.name),
    contentType: REPORT_FILES[payload.name].contentType,
    filename: `${payload.reportId}-${payload.name}`,
    attachment: payload.name === "page.mhtml",
  };
}
