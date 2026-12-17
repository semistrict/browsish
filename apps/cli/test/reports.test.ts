import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  EncryptedRpcRequestSchema,
  RelaySendRequestSchema,
  SANDBOX_API_ID,
  formatTabShareId,
  generateBrowserIdentity,
  generateCliIdentity,
  openRpcRequestEnvelope,
  sealRpcResponseEnvelope,
  type CreateProblemReportRequest,
  type ProblemReportDetail,
  type ProblemReportSummary,
  type RelaySendResponse,
} from "@loopin/protocol";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli";
import { LoopinRelayClient } from "../src/client";
import { createMemoryConfigStore } from "../src/config";
import { createLocalE2eeMcpServer } from "../src/mcp-stdio";

async function createReportTestHarness(options: { isAdmin?: boolean; browserOnline?: boolean } = {}) {
  const browserPrefix = "k";
  const browserIdentity = await generateBrowserIdentity();
  const cliIdentity = await generateCliIdentity();
  const browserOnline = options.browserOnline ?? true;

  const submitted: CreateProblemReportRequest[] = [];
  const reports = new Map<string, ProblemReportDetail>();
  let counter = 0;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? "GET").toUpperCase();

    if (url.pathname === "/relay/peers") {
      return Response.json({
        peers: browserOnline
          ? [{ browserPrefix, connectionId: "conn_1", evaluationApi: SANDBOX_API_ID }]
          : [],
      });
    }

    if (url.pathname === "/relay/send") {
      const req = RelaySendRequestSchema.parse(JSON.parse(String(init?.body ?? "")));
      const opened = await openRpcRequestEnvelope({
        envelope: req.envelope,
        browserIdentity,
        cliSignPublicKey: cliIdentity.signPublicKey,
        expectedSenderKeyId: cliIdentity.keyId,
      });
      const rpc = EncryptedRpcRequestSchema.parse(opened.payload);
      let payload: unknown;
      if (rpc.type === "tabs:list") {
        payload = {
          type: "tabs:list",
          browserPrefix,
          browserName: "Chrome",
          tabs: [
            {
              tabId: 7,
              shareId: formatTabShareId(browserPrefix, 7),
              title: "Private Bank",
              url: "https://bank.example/account?secret=1",
              activeTabGranted: true,
            },
          ],
        };
      } else if (rpc.type === "tab:command" && rpc.command.type === "browser_snapshot") {
        payload = {
          type: "tab:command:result",
          tabId: 7,
          shareId: formatTabShareId(browserPrefix, 7),
          result: {
            type: "snapshot",
            url: "https://bank.example/account?secret=1",
            title: "Private Bank",
            yaml: '- heading "Account" [ref=e1]',
          },
        };
      } else if (rpc.type === "tab:command" && rpc.command.type === "browser_take_screenshot") {
        payload = {
          type: "tab:command:result",
          tabId: 7,
          shareId: formatTabShareId(browserPrefix, 7),
          result: {
            type: "screenshot",
            mimeType: "image/png",
            base64: Buffer.from("png-data").toString("base64"),
          },
        };
      }
      const responseEnvelope = await sealRpcResponseEnvelope({
        envelopeId: req.envelope.envelopeId,
        browserIdentity,
        cliKeyId: cliIdentity.keyId,
        kemCiphertextHashB64u: opened.kemCiphertextHashB64u,
        responseKey: opened.responseKey,
        payload,
      });
      return Response.json({ ok: true, envelope: responseEnvelope } satisfies RelaySendResponse);
    }

    if (url.pathname === "/reports" && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "")) as CreateProblemReportRequest;
      submitted.push(body);
      counter += 1;
      const id = `rep_000000000000000${counter}`;
      const reference = `R-TEST000${counter}`;
      const now = "2026-12-17T02:00:00.000Z";
      const attachmentsIncluded: Array<"tab_url" | "snapshot" | "screenshot"> = [];
      if (body.attachments?.tabUrl || body.attachments?.tabTitle || body.attachments?.tabShareId) {
        attachmentsIncluded.push("tab_url");
      }
      if (body.attachments?.snapshotYaml) attachmentsIncluded.push("snapshot");
      if (body.attachments?.screenshot) attachmentsIncluded.push("screenshot");

      const detail: ProblemReportDetail = {
        id,
        reference,
        status: "open",
        createdAt: now,
        updatedAt: now,
        source: body.source,
        summary: body.summary,
        details: body.details ?? null,
        reporterSub: "usr_cli",
        cliVersion: body.diagnostics?.cliVersion ?? null,
        os: body.diagnostics?.os ?? null,
        command: body.diagnostics?.command ?? null,
        errorCode: body.diagnostics?.errorCode ?? null,
        browserNames: (body.diagnostics?.browsers ?? []).map((b) => b.name),
        hasUrl: attachmentsIncluded.includes("tab_url"),
        hasSnapshot: attachmentsIncluded.includes("snapshot"),
        hasScreenshot: attachmentsIncluded.includes("screenshot"),
        resolvedAt: null,
        resolvedBy: null,
        resolutionNote: null,
        diagnostics: body.diagnostics ?? {},
        attachments: {
          ...(body.attachments?.tabUrl ? { tabUrl: body.attachments.tabUrl } : {}),
          ...(body.attachments?.tabTitle ? { tabTitle: body.attachments.tabTitle } : {}),
          ...(body.attachments?.tabShareId ? { tabShareId: body.attachments.tabShareId } : {}),
          ...(body.attachments?.snapshotYaml ? { snapshotYaml: body.attachments.snapshotYaml } : {}),
          ...(body.attachments?.screenshot
            ? {
                screenshot: {
                  mimeType: body.attachments.screenshot.mimeType,
                  sizeBytes: Buffer.from(body.attachments.screenshot.base64, "base64").byteLength,
                  base64: body.attachments.screenshot.base64,
                },
              }
            : {}),
        },
      };
      reports.set(id, detail);
      reports.set(reference, detail);
      return Response.json(
        { id, reference, status: "open", createdAt: now, attachmentsIncluded },
        { status: 201 },
      );
    }

    if (url.pathname === "/reports" && method === "GET") {
      if (!options.isAdmin) return Response.json({ error: "forbidden", message: "Admins only" }, { status: 403 });
      const unique = [...new Map([...reports.values()].map((r) => [r.id, r])).values()];
      const summaries: ProblemReportSummary[] = unique.map(({ details: _d, diagnostics: _diag, attachments: _att, ...s }) => s);
      return Response.json({ reports: summaries, nextCursor: null });
    }

    if (url.pathname.startsWith("/reports/") && method === "GET") {
      if (!options.isAdmin) return Response.json({ error: "forbidden", message: "Admins only" }, { status: 403 });
      const key = decodeURIComponent(url.pathname.slice("/reports/".length));
      const found = reports.get(key);
      if (!found) return Response.json({ error: "not_found" }, { status: 404 });
      return Response.json(found);
    }

    if (url.pathname.startsWith("/reports/") && method === "PATCH") {
      if (!options.isAdmin) return Response.json({ error: "forbidden", message: "Admins only" }, { status: 403 });
      const key = decodeURIComponent(url.pathname.slice("/reports/".length));
      const found = reports.get(key);
      if (!found) return Response.json({ error: "not_found" }, { status: 404 });
      const body = JSON.parse(String(init?.body ?? "")) as { status: "open" | "resolved"; resolutionNote?: string };
      found.status = body.status;
      found.resolutionNote = body.resolutionNote ?? null;
      found.resolvedAt = body.status === "resolved" ? "2026-12-17T03:00:00.000Z" : null;
      found.resolvedBy = body.status === "resolved" ? "usr_cli" : null;
      const { details: _d, diagnostics: _diag, attachments: _att, ...summary } = found;
      return Response.json({ report: summary });
    }

    return new Response("Not found", { status: 404 });
  };

  const store = createMemoryConfigStore({
    origin: "https://loopin.test",
    identity: cliIdentity,
    session: {
      kind: "device",
      user: {
        sub: "usr_cli",
        role: "member",
        roles: ["member"],
        permissions: [],
        appRole: options.isAdmin ? "admin" : "member",
        isAdmin: Boolean(options.isAdmin),
        waitlisted: false,
      },
      accessToken: "bat_test_cli",
      refreshToken: "rt_test_cli",
      expiresAt: Date.now() + 3600_000,
      deviceCert: "cert",
      deviceId: "dev_cli",
      deviceCertExp: Math.floor(Date.now() / 1000) + 86400,
      fingerprint: "FP-CLI",
    },
    pairedBrowsers: {
      [browserPrefix]: {
        browserPrefix,
        browserName: "Chrome",
        browserKeyId: browserIdentity.keyId,
        browserKemPublicKey: browserIdentity.kemPublicKey,
        browserSignPublicKey: browserIdentity.signPublicKey,
        fingerprint: "FP-BR",
        pairedAt: Date.now(),
      },
    },
  });

  return { store, mockFetch, submitted };
}

describe("CLI problem reporting", () => {
  it("sends only safe diagnostics by default and leaks no shared tab URLs, titles, or content", async () => {
    const { store, mockFetch, submitted } = await createReportTestHarness();
    const out: string[] = [];
    const err: string[] = [];

    const code = await runCli(
      [
        "report",
        "loopin type dropped characters",
        "-m",
        "Happens in ProseMirror editor",
        "--command",
        "type",
        "--error-code",
        "TIMEOUT",
      ],
      { store, fetchImpl: mockFetch, io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) } },
    );

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out.join("\n")).toContain("R-TEST0001");
    expect(out.join("\n")).toContain("diagnostics only");
    expect(submitted).toHaveLength(1);
    expect(submitted[0]!.source).toBe("cli");
    expect(submitted[0]!.attachments).toBeUndefined();
    expect(JSON.stringify(submitted[0])).not.toContain("bank.example");
    expect(JSON.stringify(submitted[0])).not.toContain("Private Bank");
    expect(submitted[0]!.diagnostics?.browsers?.[0]?.name).toBe("Chrome");
  });

  it("still submits when no browser is connected", async () => {
    const { store, mockFetch, submitted } = await createReportTestHarness({ browserOnline: false });
    const out: string[] = [];
    const code = await runCli(["report", "Extension fails to connect"], {
      store,
      fetchImpl: mockFetch,
      io: { stdout: (s) => out.push(s), stderr: () => {} },
    });
    expect(code).toBe(0);
    expect(submitted[0]!.diagnostics?.browsers).toEqual([]);
  });

  it("attaches opt-in URL, snapshot, and screenshot without changing tab selection, and supports admin triage commands", async () => {
    const { store, mockFetch, submitted } = await createReportTestHarness({ isAdmin: true });
    const out: string[] = [];
    const err: string[] = [];
    const io = { stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s) };

    const reportCode = await runCli(
      ["report", "Blank snapshot", "--include-url", "--include-snapshot", "--include-screenshot"],
      { store, fetchImpl: mockFetch, io },
    );
    expect(err).toEqual([]);
    expect(reportCode).toBe(0);
    expect(store.load().currentTab).toBeNull();
    expect(submitted[0]!.attachments?.tabUrl).toBe("https://bank.example/account?secret=1");
    expect(submitted[0]!.attachments?.snapshotYaml).toContain('heading "Account"');
    expect(submitted[0]!.attachments?.screenshot?.mimeType).toBe("image/png");

    // Admin lists reports
    out.length = 0;
    expect(await runCli(["reports", "list"], { store, fetchImpl: mockFetch, io })).toBe(0);
    expect(out.join("\n")).toContain("R-TEST0001");
    expect(out.join("\n")).toContain("attachments=url,snapshot,screenshot");

    // Admin fetches report and writes screenshot to disk
    const dir = mkdtempSync(join(tmpdir(), "loopin-report-"));
    try {
      const shotPath = join(dir, "shot.png");
      out.length = 0;
      expect(
        await runCli(["reports", "get", "R-TEST0001", "--screenshot-out", shotPath], {
          store,
          fetchImpl: mockFetch,
          io,
        }),
      ).toBe(0);
      expect(readFileSync(shotPath, "utf8")).toBe("png-data");
      expect(out.join("\n")).toContain("Saved screenshot");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Admin resolves and reopens report
    out.length = 0;
    expect(
      await runCli(["reports", "resolve", "R-TEST0001", "Fixed in 0.4.0"], {
        store,
        fetchImpl: mockFetch,
        io,
      }),
    ).toBe(0);
    expect(out.join("\n")).toContain("Updated R-TEST0001 to resolved: Fixed in 0.4.0");
  });

  it("wires report_problem on local stdio MCP and exposes admin triage tools only when signed in as admin", async () => {
    const member = await createReportTestHarness({ isAdmin: false });
    const memberServer = createLocalE2eeMcpServer(
      new LoopinRelayClient({ store: member.store, fetchImpl: member.mockFetch }),
    );
    const memberClient = new Client({ name: "agent", version: "0.0.0" });
    const [ct1, st1] = InMemoryTransport.createLinkedPair();
    await Promise.all([memberServer.connect(st1), memberClient.connect(ct1)]);
    const memberToolNames = (await memberClient.listTools()).tools.map((t) => t.name);
    expect(memberToolNames).toContain("report_problem");
    expect(memberToolNames).not.toContain("loopin_list_reports");
    await memberClient.callTool({
      name: "report_problem",
      arguments: { summary: "Stdio MCP issue" },
    });
    expect(member.submitted[0]!.source).toBe("mcp-stdio");
    expect(member.submitted[0]!.attachments).toBeUndefined();
    await memberClient.close();

    const admin = await createReportTestHarness({ isAdmin: true });
    const adminServer = createLocalE2eeMcpServer(
      new LoopinRelayClient({ store: admin.store, fetchImpl: admin.mockFetch }),
    );
    const adminClient = new Client({ name: "admin-agent", version: "0.0.0" });
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    await Promise.all([adminServer.connect(st2), adminClient.connect(ct2)]);
    const adminToolNames = (await adminClient.listTools()).tools.map((t) => t.name);
    expect(adminToolNames).toEqual(
      expect.arrayContaining([
        "report_problem",
        "loopin_list_reports",
        "loopin_get_report",
        "loopin_update_report",
      ]),
    );
    await adminClient.close();
  });
});
