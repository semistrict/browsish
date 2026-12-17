import { DurableObject } from "cloudflare:workers";
import {
  listIncludedAttachments,
  normalizeReportIdentifier,
  ProblemReportDiagnosticsSchema,
  REPORTS_PER_HOUR_PER_USER,
  type CreateProblemReportRequest,
  type CreateProblemReportResponse,
  type ListProblemReportsResponse,
  type ProblemReportAttachmentsDetail,
  type ProblemReportDetail,
  type ProblemReportDiagnostics,
  type ProblemReportSource,
  type ProblemReportStatus,
  type ProblemReportStatusFilter,
  type ProblemReportSummary,
  type UpdateProblemReportRequest,
} from "@loopin/protocol";

const REF_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const CHUNK_CHARS = 256 * 1024;
const ONE_HOUR_MS = 60 * 60 * 1000;
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;

interface ReportRow {
  id: string;
  reference: string;
  status: string;
  created_at_ms: number;
  updated_at_ms: number;
  source: string;
  summary: string;
  details: string | null;
  reporter_sub: string;
  diagnostics_json: string;
  tab_url: string | null;
  tab_title: string | null;
  tab_share_id: string | null;
  has_snapshot: number;
  has_screenshot: number;
  screenshot_mime: string | null;
  screenshot_bytes: number | null;
  resolved_at_ms: number | null;
  resolved_by: string | null;
  resolution_note: string | null;
  [key: string]: SqlStorageValue;
}

interface ChunkRow {
  data: string;
  [key: string]: SqlStorageValue;
}

function randomFromAlphabet(alphabet: string, length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += alphabet[bytes[i]! % alphabet.length];
  }
  return out;
}

function generateReportId(): string {
  return `rep_${randomFromAlphabet(ID_ALPHABET, 16)}`;
}

function generateReportReference(): string {
  return `R-${randomFromAlphabet(REF_ALPHABET, 8)}`;
}

function base64ByteLength(b64: string): number {
  const len = b64.length;
  if (len === 0) return 0;
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

function encodeCursor(createdAtMs: number, id: string): string {
  return btoa(`${createdAtMs}:${id}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string): { createdAtMs: number; id: string } | null {
  try {
    const padded = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const decoded = atob(padded);
    const sep = decoded.indexOf(":");
    if (sep <= 0) return null;
    const createdAtMs = Number(decoded.slice(0, sep));
    const id = decoded.slice(sep + 1);
    if (!Number.isSafeInteger(createdAtMs) || !id) return null;
    return { createdAtMs, id };
  } catch {
    return null;
  }
}

function parseDiagnostics(json: string): ProblemReportDiagnostics {
  try {
    const parsed = ProblemReportDiagnosticsSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

function rowToSummary(row: ReportRow): ProblemReportSummary {
  const diagnostics = parseDiagnostics(row.diagnostics_json);
  const browserNames = (diagnostics.browsers ?? []).map((b) => b.name);
  return {
    id: row.id,
    reference: row.reference,
    status: (row.status === "resolved" ? "resolved" : "open") as ProblemReportStatus,
    createdAt: new Date(row.created_at_ms).toISOString(),
    updatedAt: new Date(row.updated_at_ms).toISOString(),
    source: row.source as ProblemReportSource,
    summary: row.summary,
    reporterSub: row.reporter_sub,
    cliVersion: diagnostics.cliVersion ?? null,
    os: diagnostics.os ?? null,
    command: diagnostics.command ?? null,
    errorCode: diagnostics.errorCode ?? null,
    browserNames,
    hasUrl: Boolean(row.tab_url || row.tab_title || row.tab_share_id),
    hasSnapshot: row.has_snapshot === 1,
    hasScreenshot: row.has_screenshot === 1,
    resolvedAt: row.resolved_at_ms === null ? null : new Date(row.resolved_at_ms).toISOString(),
    resolvedBy: row.resolved_by,
    resolutionNote: row.resolution_note,
  };
}

export type CreateReportResult =
  | { ok: true; report: CreateProblemReportResponse }
  | { ok: false; code: "rate_limited"; retryAfterSec: number };

export class ReportsDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS reports (
          id TEXT PRIMARY KEY,
          reference TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          source TEXT NOT NULL,
          summary TEXT NOT NULL,
          details TEXT,
          reporter_sub TEXT NOT NULL,
          diagnostics_json TEXT NOT NULL,
          tab_url TEXT,
          tab_title TEXT,
          tab_share_id TEXT,
          has_snapshot INTEGER NOT NULL DEFAULT 0,
          has_screenshot INTEGER NOT NULL DEFAULT 0,
          screenshot_mime TEXT,
          screenshot_bytes INTEGER,
          resolved_at_ms INTEGER,
          resolved_by TEXT,
          resolution_note TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_reports_created
          ON reports (created_at_ms DESC, id DESC);

        CREATE INDEX IF NOT EXISTS idx_reports_status_created
          ON reports (status, created_at_ms DESC, id DESC);

        CREATE TABLE IF NOT EXISTS report_chunks (
          report_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          seq INTEGER NOT NULL,
          data TEXT NOT NULL,
          PRIMARY KEY (report_id, kind, seq)
        );

        CREATE TABLE IF NOT EXISTS report_rate_limits (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          reporter_sub TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_rate_limits_sub_time
          ON report_rate_limits (reporter_sub, created_at_ms);
      `);
    });
  }

  private writeChunks(reportId: string, kind: "snapshot" | "screenshot", payload: string): void {
    for (let offset = 0, seq = 0; offset < payload.length; offset += CHUNK_CHARS, seq++) {
      this.ctx.storage.sql.exec(
        "INSERT INTO report_chunks (report_id, kind, seq, data) VALUES (?, ?, ?, ?)",
        reportId,
        kind,
        seq,
        payload.slice(offset, offset + CHUNK_CHARS),
      );
    }
  }

  private readChunks(reportId: string, kind: "snapshot" | "screenshot"): string | undefined {
    const rows = this.ctx.storage.sql
      .exec<ChunkRow>(
        "SELECT data FROM report_chunks WHERE report_id = ? AND kind = ? ORDER BY seq ASC",
        reportId,
        kind,
      )
      .toArray();
    if (rows.length === 0) return undefined;
    return rows.map((r) => r.data).join("");
  }

  private findReportRow(idOrRef: string): ReportRow | null {
    const normalized = normalizeReportIdentifier(idOrRef);
    if (!normalized) return null;
    const rows = normalized.startsWith("R-")
      ? this.ctx.storage.sql
          .exec<ReportRow>("SELECT * FROM reports WHERE reference = ? LIMIT 1", normalized)
          .toArray()
      : this.ctx.storage.sql
          .exec<ReportRow>("SELECT * FROM reports WHERE id = ? LIMIT 1", normalized)
          .toArray();
    return rows[0] ?? null;
  }

  async createReport(
    reporterSub: string,
    input: CreateProblemReportRequest,
  ): Promise<CreateReportResult> {
    const now = Date.now();
    const windowStart = now - ONE_HOUR_MS;

    // Prune stale rate-limit rows globally so the table stays tiny.
    this.ctx.storage.sql.exec("DELETE FROM report_rate_limits WHERE created_at_ms < ?", windowStart);

    const recent = this.ctx.storage.sql
      .exec<{ created_at_ms: number }>(
        "SELECT created_at_ms FROM report_rate_limits WHERE reporter_sub = ? AND created_at_ms >= ? ORDER BY created_at_ms ASC",
        reporterSub,
        windowStart,
      )
      .toArray();

    if (recent.length >= REPORTS_PER_HOUR_PER_USER) {
      const oldest = recent[0]!.created_at_ms;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + ONE_HOUR_MS - now) / 1000));
      return { ok: false, code: "rate_limited", retryAfterSec };
    }

    const diagnostics = input.diagnostics ?? {};
    const attachments = input.attachments;
    const details = input.details && input.details.length > 0 ? input.details : null;
    const hasSnapshot = Boolean(attachments?.snapshotYaml);
    const hasScreenshot = Boolean(attachments?.screenshot);
    const screenshotMime = attachments?.screenshot?.mimeType ?? null;
    const screenshotBytes = attachments?.screenshot
      ? base64ByteLength(attachments.screenshot.base64)
      : null;

    let id = generateReportId();
    let reference = generateReportReference();
    let inserted = false;

    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        this.ctx.storage.sql.exec(
          `INSERT INTO reports (
            id, reference, status, created_at_ms, updated_at_ms, source,
            summary, details, reporter_sub, diagnostics_json,
            tab_url, tab_title, tab_share_id,
            has_snapshot, has_screenshot, screenshot_mime, screenshot_bytes
          ) VALUES (?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          reference,
          now,
          now,
          input.source,
          input.summary,
          details,
          reporterSub,
          JSON.stringify(diagnostics),
          attachments?.tabUrl ?? null,
          attachments?.tabTitle ?? null,
          attachments?.tabShareId ?? null,
          hasSnapshot ? 1 : 0,
          hasScreenshot ? 1 : 0,
          screenshotMime,
          screenshotBytes,
        );
        inserted = true;
        break;
      } catch {
        id = generateReportId();
        reference = generateReportReference();
      }
    }

    if (!inserted) {
      throw new Error("Could not allocate a unique report identifier");
    }

    if (attachments?.snapshotYaml) {
      this.writeChunks(id, "snapshot", attachments.snapshotYaml);
    }
    if (attachments?.screenshot) {
      this.writeChunks(id, "screenshot", attachments.screenshot.base64);
    }

    this.ctx.storage.sql.exec(
      "INSERT INTO report_rate_limits (reporter_sub, created_at_ms) VALUES (?, ?)",
      reporterSub,
      now,
    );

    return {
      ok: true,
      report: {
        id,
        reference,
        status: "open",
        createdAt: new Date(now).toISOString(),
        attachmentsIncluded: listIncludedAttachments(attachments),
      },
    };
  }

  async listReports(
    options: { status?: ProblemReportStatusFilter; limit?: number; cursor?: string } = {},
  ): Promise<ListProblemReportsResponse> {
    const status = options.status ?? "open";
    const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(options.limit ?? DEFAULT_LIMIT)));
    const decodedCursor = options.cursor ? decodeCursor(options.cursor) : null;

    const conditions: string[] = [];
    const params: SqlStorageValue[] = [];

    if (status !== "all") {
      conditions.push("status = ?");
      params.push(status);
    }
    if (decodedCursor) {
      conditions.push("(created_at_ms < ? OR (created_at_ms = ? AND id < ?))");
      params.push(decodedCursor.createdAtMs, decodedCursor.createdAtMs, decodedCursor.id);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.ctx.storage.sql
      .exec<ReportRow>(
        `SELECT * FROM reports ${where} ORDER BY created_at_ms DESC, id DESC LIMIT ?`,
        ...params,
        limit + 1,
      )
      .toArray();

    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const last = slice.at(-1);
    const nextCursor = hasMore && last ? encodeCursor(last.created_at_ms, last.id) : null;

    return {
      reports: slice.map(rowToSummary),
      nextCursor,
    };
  }

  async getReport(
    idOrRef: string,
    options: { includeScreenshot?: boolean } = {},
  ): Promise<ProblemReportDetail | null> {
    const row = this.findReportRow(idOrRef);
    if (!row) return null;

    const summary = rowToSummary(row);
    const diagnostics = parseDiagnostics(row.diagnostics_json);
    const attachments: ProblemReportAttachmentsDetail = {};
    if (row.tab_url) attachments.tabUrl = row.tab_url;
    if (row.tab_title) attachments.tabTitle = row.tab_title;
    if (row.tab_share_id) attachments.tabShareId = row.tab_share_id;
    if (row.has_snapshot === 1) {
      const yaml = this.readChunks(row.id, "snapshot");
      if (yaml !== undefined) attachments.snapshotYaml = yaml;
    }
    if (row.has_screenshot === 1 && row.screenshot_mime) {
      const mimeType = row.screenshot_mime === "image/jpeg" ? "image/jpeg" : "image/png";
      const base64 = options.includeScreenshot ? this.readChunks(row.id, "screenshot") : undefined;
      attachments.screenshot = {
        mimeType,
        sizeBytes: row.screenshot_bytes ?? 0,
        ...(base64 !== undefined ? { base64 } : {}),
      };
    }

    return {
      ...summary,
      details: row.details,
      diagnostics,
      attachments,
    };
  }

  async getReportScreenshot(
    idOrRef: string,
  ): Promise<{ mimeType: "image/png" | "image/jpeg"; base64: string; sizeBytes: number } | null> {
    const row = this.findReportRow(idOrRef);
    if (!row || row.has_screenshot !== 1 || !row.screenshot_mime) return null;
    const base64 = this.readChunks(row.id, "screenshot");
    if (!base64) return null;
    return {
      mimeType: row.screenshot_mime === "image/jpeg" ? "image/jpeg" : "image/png",
      base64,
      sizeBytes: row.screenshot_bytes ?? base64ByteLength(base64),
    };
  }

  async updateReport(
    idOrRef: string,
    actorSub: string,
    update: UpdateProblemReportRequest,
  ): Promise<ProblemReportSummary | null> {
    const row = this.findReportRow(idOrRef);
    if (!row) return null;

    const now = Date.now();
    const note =
      update.resolutionNote !== undefined
        ? update.resolutionNote.length > 0
          ? update.resolutionNote
          : null
        : row.resolution_note;

    if (update.status === "resolved") {
      this.ctx.storage.sql.exec(
        `UPDATE reports
         SET status = 'resolved', updated_at_ms = ?, resolved_at_ms = ?, resolved_by = ?, resolution_note = ?
         WHERE id = ?`,
        now,
        now,
        actorSub,
        note,
        row.id,
      );
    } else {
      this.ctx.storage.sql.exec(
        `UPDATE reports
         SET status = 'open', updated_at_ms = ?, resolved_at_ms = NULL, resolved_by = NULL, resolution_note = ?
         WHERE id = ?`,
        now,
        note,
        row.id,
      );
    }

    const updated = this.findReportRow(row.id);
    return updated ? rowToSummary(updated) : null;
  }
}
