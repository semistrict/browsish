import { REPORTS_PER_HOUR_PER_USER, type CreateProblemReportResponse, type ListProblemReportsResponse, type ProblemReportDetail } from "@loopin/protocol";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAppHandler } from "../src/index";
import { createTestBouncerIdentity, postJson } from "./bouncer-identity";

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

function mcpRequest(token: string, body: unknown): Request<unknown, IncomingRequestCfProperties> {
  return new Request(`${env.BOUNCER_ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  }) as Request<unknown, IncomingRequestCfProperties>;
}

async function signInCookie(
  handler: ExportedHandler<Env>,
  bouncer: Awaited<ReturnType<typeof createTestBouncerIdentity>>,
  sub: string,
  extraClaims?: Record<string, unknown>,
): Promise<string> {
  const startRes = await handler.fetch!(postJson("/auth/device/start", {}), env, ctx);
  const start = (await startRes.json()) as { user_code: string; device_token: string };
  bouncer.approveDevice(start.user_code, sub, extraClaims);
  const pollRes = await handler.fetch!(
    postJson("/auth/device/poll", { device_token: start.device_token }),
    env,
    ctx,
  );
  expect(pollRes.status).toBe(200);
  const setCookie = pollRes.headers.get("Set-Cookie");
  expect(setCookie).toBeTruthy();
  return setCookie!.split(";")[0]!;
}

describe("problem reporting API, hosted MCP, and /admin/reports", () => {
  it("accepts authenticated reports, enforces admin-only triage, and round-trips chunked attachments", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });

    const userToken = bouncer.issueOpaqueAccessToken("usr_reporter", env.BOUNCER_ORIGIN);
    const adminToken = bouncer.issueOpaqueAccessToken("usr_admin", env.BOUNCER_ORIGIN, {
      app_role: "admin",
    });

    // Unauthenticated POST is rejected.
    const unauth = await handler.fetch!(
      postJson("/reports", { summary: "Unauth", source: "cli" }),
      env,
      ctx,
    );
    expect(unauth.status).toBe(401);

    // Regular user submits a diagnostics-only report.
    const createDiagRes = await handler.fetch!(
      postJson(
        "/reports",
        {
          summary: "browser_type fails on rich editors",
          details: "Steps to reproduce...",
          source: "cli",
          diagnostics: {
            cliVersion: "0.3.1",
            os: "darwin arm64",
            command: "type",
            errorCode: "EXECUTION_FAILED",
            browsers: [{ prefix: "k", name: "Chrome", authMode: "bouncer-cert", online: true }],
          },
        },
        { Authorization: `Bearer ${userToken}` },
      ),
      env,
      ctx,
    );
    expect(createDiagRes.status).toBe(201);
    const createdDiag = (await createDiagRes.json()) as CreateProblemReportResponse;
    expect(createdDiag.reference).toMatch(/^R-[A-Z0-9]{8}$/);
    expect(createdDiag.attachmentsIncluded).toEqual([]);

    // Regular user submits an opt-in report with large snapshot & screenshot (>256 KB chunk boundary).
    const bigSnapshot = `${"- button \"Submit\" [ref=e1]\n".repeat(12_000)}`.slice(0, 180_000);
    const pngBase64 = btoa("fake-png-bytes-1234567890".repeat(40));
    const createAttRes = await handler.fetch!(
      postJson(
        "/reports",
        {
          summary: "Snapshot misses shadow DOM",
          source: "cli",
          attachments: {
            tabUrl: "https://example.com/app",
            tabTitle: "Example App",
            tabShareId: "k3",
            snapshotYaml: bigSnapshot,
            screenshot: { mimeType: "image/png", base64: pngBase64 },
          },
        },
        { Authorization: `Bearer ${userToken}` },
      ),
      env,
      ctx,
    );
    expect(createAttRes.status).toBe(201);
    const createdAtt = (await createAttRes.json()) as CreateProblemReportResponse;
    expect(createdAtt.attachmentsIncluded).toEqual(["tab_url", "snapshot", "screenshot"]);

    // Regular user cannot list, read, or update reports.
    for (const [method, path] of [
      ["GET", "/reports"],
      ["GET", `/reports/${createdAtt.reference}`],
      ["GET", `/reports/${createdAtt.reference}/screenshot`],
      ["PATCH", `/reports/${createdAtt.reference}`],
    ] as const) {
      const res = await handler.fetch!(
        new Request(`${env.BOUNCER_ORIGIN}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${userToken}`,
            ...(method === "PATCH" ? { "Content-Type": "application/json" } : {}),
          },
          body: method === "PATCH" ? JSON.stringify({ status: "resolved" }) : undefined,
        }),
        env,
        ctx,
      );
      expect(res.status).toBe(403);
    }

    // Admin lists open reports, paginated.
    const page1Res = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/reports?status=open&limit=1`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      env,
      ctx,
    );
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as ListProblemReportsResponse;
    expect(page1.reports).toHaveLength(1);
    expect(page1.nextCursor).toBeTruthy();

    const page2Res = await handler.fetch!(
      new Request(
        `${env.BOUNCER_ORIGIN}/reports?status=open&limit=10&cursor=${encodeURIComponent(page1.nextCursor!)}`,
        { headers: { Authorization: `Bearer ${adminToken}` } },
      ),
      env,
      ctx,
    );
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as ListProblemReportsResponse;
    expect(page2.reports.length).toBeGreaterThanOrEqual(1);

    // Admin fetches report by lowercase reference, with and without inline screenshot.
    const detailRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/reports/${createdAtt.reference.toLowerCase()}?includeScreenshot=1`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      env,
      ctx,
    );
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as ProblemReportDetail;
    expect(detail.id).toBe(createdAtt.id);
    expect(detail.attachments.tabUrl).toBe("https://example.com/app");
    expect(detail.attachments.snapshotYaml).toBe(bigSnapshot);
    expect(detail.attachments.screenshot?.base64).toBe(pngBase64);

    // Admin fetches raw screenshot bytes.
    const shotRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/reports/${createdAtt.reference}/screenshot`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      env,
      ctx,
    );
    expect(shotRes.status).toBe(200);
    expect(shotRes.headers.get("Content-Type")).toBe("image/png");
    expect(shotRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(new TextDecoder().decode(await shotRes.arrayBuffer())).toBe(
      "fake-png-bytes-1234567890".repeat(40),
    );

    // Admin resolves and then reopens the report.
    const resolveRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/reports/${createdAtt.reference}`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ status: "resolved", resolutionNote: "Fixed shadow DOM traversal" }),
      }),
      env,
      ctx,
    );
    expect(resolveRes.status).toBe(200);
    const resolvedBody = (await resolveRes.json()) as { report: { status: string; resolvedBy: string; resolutionNote: string } };
    expect(resolvedBody.report.status).toBe("resolved");
    expect(resolvedBody.report.resolvedBy).toBe("usr_admin");
    expect(resolvedBody.report.resolutionNote).toBe("Fixed shadow DOM traversal");
  });

  it("rate-limits excessive submissions per user", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
    const spammer = bouncer.issueOpaqueAccessToken("usr_rate_limit_test", env.BOUNCER_ORIGIN);

    for (let i = 0; i < REPORTS_PER_HOUR_PER_USER; i++) {
      const res = await handler.fetch!(
        postJson("/reports", { summary: `Report ${i}`, source: "cli" }, { Authorization: `Bearer ${spammer}` }),
        env,
        ctx,
      );
      expect(res.status).toBe(201);
    }

    const blocked = await handler.fetch!(
      postJson("/reports", { summary: "One too many", source: "cli" }, { Authorization: `Bearer ${spammer}` }),
      env,
      ctx,
    );
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
  });

  it("exposes report_problem to all hosted MCP users and admin tools only to admins", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });

    const memberMcpToken = bouncer.signAccessToken("usr_mcp_member");
    const adminMcpToken = bouncer.signAccessToken("usr_mcp_admin", "user", { app_role: "admin" });

    const memberToolsRes = await handler.fetch!(
      mcpRequest(memberMcpToken, { jsonrpc: "2.0", id: 1, method: "tools/list" }),
      env,
      ctx,
    );
    const memberToolsJson = (await memberToolsRes.json()) as { result: { tools: Array<{ name: string }> } };
    const memberNames = memberToolsJson.result.tools.map((t) => t.name);
    expect(memberNames).toContain("report_problem");
    expect(memberNames).not.toContain("loopin_list_reports");

    const submitRes = await handler.fetch!(
      mcpRequest(memberMcpToken, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "report_problem",
          arguments: { summary: "Hosted MCP timeout", errorCode: "TIMEOUT" },
        },
      }),
      env,
      ctx,
    );
    const submitJson = (await submitRes.json()) as {
      result: { structuredContent: CreateProblemReportResponse };
    };
    const ref = submitJson.result.structuredContent.reference;
    expect(ref).toMatch(/^R-[A-Z0-9]{8}$/);
    expect(submitJson.result.structuredContent.attachmentsIncluded).toEqual([]);

    const adminToolsRes = await handler.fetch!(
      mcpRequest(adminMcpToken, { jsonrpc: "2.0", id: 3, method: "tools/list" }),
      env,
      ctx,
    );
    const adminToolsJson = (await adminToolsRes.json()) as { result: { tools: Array<{ name: string }> } };
    const adminNames = adminToolsJson.result.tools.map((t) => t.name);
    expect(adminNames).toEqual(
      expect.arrayContaining([
        "report_problem",
        "loopin_list_reports",
        "loopin_get_report",
        "loopin_update_report",
      ]),
    );

    const getRes = await handler.fetch!(
      mcpRequest(adminMcpToken, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "loopin_get_report", arguments: { report: ref } },
      }),
      env,
      ctx,
    );
    const getJson = (await getRes.json()) as { result: { content: Array<{ type: string; text?: string }> } };
    const detailPayload = JSON.parse(getJson.result.content[0]!.text!) as {
      source: string;
      untrusted_reporter_content: { summary: string };
    };
    expect(detailPayload.source).toBe("mcp-hosted");
    expect(detailPayload.untrusted_reporter_content.summary).toBe("Hosted MCP timeout");
  });

  it("protects /admin/reports with Bouncer cookie sessions, escapes XSS, and blocks cross-origin POSTs", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });

    // Unauthenticated visitor is redirected to /auth/login.
    const unauth = await handler.fetch!(new Request(`${env.BOUNCER_ORIGIN}/admin/reports`), env, ctx);
    expect(unauth.status).toBe(302);
    expect(unauth.headers.get("Location")).toBe("/auth/login?return_to=%2Fadmin%2Freports");

    // Signed-in non-admin gets 403.
    const memberCookie = await signInCookie(handler, bouncer, "usr_web_member");
    const forbidden = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/admin/reports`, { headers: { Cookie: memberCookie } }),
      env,
      ctx,
    );
    expect(forbidden.status).toBe(403);

    // Submit a report containing HTML/script tags.
    const reporterToken = bouncer.issueOpaqueAccessToken("usr_xss_reporter", env.BOUNCER_ORIGIN);
    const createdRes = await handler.fetch!(
      postJson(
        "/reports",
        {
          summary: "<script>alert(1)</script> bug",
          details: "<img src=x onerror=alert(2)>",
          source: "cli",
        },
        { Authorization: `Bearer ${reporterToken}` },
      ),
      env,
      ctx,
    );
    const created = (await createdRes.json()) as CreateProblemReportResponse;

    // Admin sees escaped list and detail pages.
    const adminCookie = await signInCookie(handler, bouncer, "usr_web_admin", { app_role: "admin" });
    const listRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/admin/reports`, { headers: { Cookie: adminCookie } }),
      env,
      ctx,
    );
    expect(listRes.status).toBe(200);
    const listHtml = await listRes.text();
    expect(listHtml).toContain(created.reference);
    expect(listHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt; bug");
    expect(listHtml).not.toContain("<script>alert(1)</script>");

    // Reference lookup jumps straight to the report detail page.
    const lookupRes = await handler.fetch!(
      new Request(
        `${env.BOUNCER_ORIGIN}/admin/reports?ref=${encodeURIComponent(created.reference.toLowerCase())}`,
        { headers: { Cookie: adminCookie } },
      ),
      env,
      ctx,
    );
    expect(lookupRes.status).toBe(302);
    expect(lookupRes.headers.get("Location")).toBe(`/admin/reports/${created.id}`);

    const detailRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/admin/reports/${created.id}`, {
        headers: { Cookie: adminCookie },
      }),
      env,
      ctx,
    );
    expect(detailRes.status).toBe(200);
    const detailHtml = await detailRes.text();
    expect(detailHtml).toContain("&lt;img src=x onerror=alert(2)&gt;");
    expect(detailHtml).toContain("Download JSON");

    // Admin can download the full report JSON from the webapp.
    const jsonDownloadRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/admin/reports/${created.id}?format=json`, {
        headers: { Cookie: adminCookie },
      }),
      env,
      ctx,
    );
    expect(jsonDownloadRes.status).toBe(200);
    expect(jsonDownloadRes.headers.get("Content-Disposition")).toContain(`${created.reference}.json`);
    const downloaded = (await jsonDownloadRes.json()) as ProblemReportDetail;
    expect(downloaded.id).toBe(created.id);

    // Cross-origin POST is rejected (CSRF protection).
    const crossOriginForm = new FormData();
    crossOriginForm.set("status", "resolved");
    const csrfBlocked = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/admin/reports/${created.id}`, {
        method: "POST",
        headers: { Cookie: adminCookie, Origin: "https://evil.example" },
        body: crossOriginForm,
      }),
      env,
      ctx,
    );
    expect(csrfBlocked.status).toBe(403);

    // Same-origin POST resolves the report and redirects back.
    const sameOriginForm = new FormData();
    sameOriginForm.set("status", "resolved");
    sameOriginForm.set("resolutionNote", "Resolved from admin UI");
    const postOk = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/admin/reports/${created.id}`, {
        method: "POST",
        headers: { Cookie: adminCookie, Origin: env.BOUNCER_ORIGIN },
        body: sameOriginForm,
      }),
      env,
      ctx,
    );
    expect(postOk.status).toBe(303);
    expect(postOk.headers.get("Location")).toBe(`/admin/reports/${created.id}`);
  });
});
