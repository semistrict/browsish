import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  COMMAND_MANIFEST_VERSION,
  RelaySendRequestSchema,
  SANDBOX_API_ID,
  formatTabShareId,
  generateBrowserIdentity,
  generateCliIdentity,
  openRpcRequestEnvelope,
  sealRpcResponseEnvelope,
  type CommandManifest,
  type RelaySendResponse,
} from "@loopin/protocol";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli";
import { LoopinRelayClient } from "../src/client";
import { createMemoryConfigStore } from "../src/config";
import { createLocalE2eeMcpServer, loadExtraManifestEntriesForMcp } from "../src/mcp-stdio";

const REMOTE_MANIFEST: CommandManifest = {
  version: COMMAND_MANIFEST_VERSION,
  commands: [
    {
      id: "server_ping",
      cli: "ping-server",
      category: "server",
      title: "Ping loopin server",
      description: "Send a declarative ping to the server",
      readOnly: true,
      destructive: false,
      params: [
        {
          name: "message",
          type: "string",
          description: "Message to echo",
          required: true,
          cli: { positional: 0, variadic: "join", placeholder: "<msg>" },
        },
        {
          name: "count",
          type: "number",
          description: "Repeat count",
          min: 1,
          max: 10,
          cli: { flag: "count", placeholder: "<n>" },
        },
      ],
      execution: {
        kind: "http",
        method: "POST",
        path: "/api/ping",
        auth: "bearer",
        bodyMode: "params",
        responseTemplate: "Echo({{count}}): {{message}}",
      },
    },
    {
      id: "browser_scroll_top",
      cli: "scroll-top",
      category: "browser",
      title: "Scroll to top",
      description: "Scroll the active tab back to the top",
      readOnly: false,
      destructive: false,
      params: [],
      execution: {
        kind: "tab_rpc",
        commandType: "browser_scroll_top",
      },
    },
  ],
};

async function createDynamicManifestHarness() {
  const browserPrefix = "k";
  const browserIdentity = await generateBrowserIdentity();
  const cliIdentity = await generateCliIdentity();
  let manifestFetches = 0;
  let lastIfNoneMatch: string | null = null;
  const receivedRpcs: unknown[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const headers = new Headers(init?.headers);

    if (url.pathname === "/cli/manifest.json") {
      manifestFetches += 1;
      lastIfNoneMatch = headers.get("If-None-Match");
      if (lastIfNoneMatch === '"etag-v1"') {
        return new Response(null, { status: 304, headers: { ETag: '"etag-v1"' } });
      }
      return Response.json(REMOTE_MANIFEST, {
        status: 200,
        headers: { ETag: '"etag-v1"' },
      });
    }

    if (url.pathname === "/api/ping") {
      expect(headers.get("Authorization")).toBe("Bearer bat_test_cli");
      const body = JSON.parse(String(init?.body ?? "")) as { message: string; count?: number };
      return Response.json({ message: body.message, count: body.count ?? 1 });
    }

    if (url.pathname === "/relay/peers") {
      return Response.json({
        peers: [{ browserPrefix, connectionId: "conn_1", evaluationApi: SANDBOX_API_ID }],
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
      receivedRpcs.push(opened.payload);
      const rpc = opened.payload as { type: string; command?: { type: string } };
      const payload =
        rpc.type === "tabs:list"
          ? {
              type: "tabs:list",
              browserPrefix,
              browserName: "Chrome",
              tabs: [
                {
                  tabId: 4,
                  shareId: formatTabShareId(browserPrefix, 4),
                  title: "Docs",
                  url: "https://docs.example/",
                  activeTabGranted: true,
                },
              ],
            }
          : {
              type: "tab:command:result",
              tabId: 4,
              shareId: formatTabShareId(browserPrefix, 4),
              result: { type: "done" },
            };
      const envelope = await sealRpcResponseEnvelope({
        envelopeId: req.envelope.envelopeId,
        browserIdentity,
        cliKeyId: cliIdentity.keyId,
        kemCiphertextHashB64u: opened.kemCiphertextHashB64u,
        responseKey: opened.responseKey,
        payload,
      });
      return Response.json({ ok: true, envelope } satisfies RelaySendResponse);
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
        appRole: "member",
        isAdmin: false,
        waitlisted: false,
        act: null,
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

  return {
    store,
    mockFetch,
    receivedRpcs,
    getManifestFetches: () => manifestFetches,
    getLastIfNoneMatch: () => lastIfNoneMatch,
  };
}

describe("dynamic manifest download on unknown CLI commands and stdio MCP", () => {
  it("downloads /cli/manifest.json when an unknown command runs, executes HTTP and E2EE RPC commands, caches with ETag, and updates help", async () => {
    const harness = await createDynamicManifestHarness();
    const out: string[] = [];
    const err: string[] = [];
    const io = { stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s) };

    // 1. Unknown command triggers manifest download and executes the declarative HTTP command.
    const code1 = await runCli(["ping-server", "hello", "loopin", "--count", "3"], {
      store: harness.store,
      fetchImpl: harness.mockFetch,
      io,
    });
    expect(err).toEqual([]);
    expect(code1).toBe(0);
    expect(harness.getManifestFetches()).toBe(1);
    expect(out.join("\n")).toBe("Echo(3): hello loopin");

    // 2. Per-command --help works for dynamically downloaded commands and reuses ETag (304).
    out.length = 0;
    const helpCode = await runCli(["ping-server", "--help"], {
      store: harness.store,
      fetchImpl: harness.mockFetch,
      io,
    });
    expect(helpCode).toBe(0);
    expect(harness.getLastIfNoneMatch()).toBe('"etag-v1"');
    expect(out.join("\n")).toContain("Send a declarative ping to the server");
    expect(out.join("\n")).toContain("--count");

    // 3. Top-level --help includes cached server commands from the downloaded manifest.
    out.length = 0;
    expect(
      await runCli(["--help"], { store: harness.store, fetchImpl: harness.mockFetch, io }),
    ).toBe(0);
    expect(out.join("\n")).toContain("Server Commands (downloaded manifest):");
    expect(out.join("\n")).toContain("ping-server");

    // 4. Dynamic E2EE tab_rpc command travels encrypted to the browser.
    out.length = 0;
    const rpcCode = await runCli(["scroll-top"], {
      store: harness.store,
      fetchImpl: harness.mockFetch,
      io,
    });
    expect(err).toEqual([]);
    expect(rpcCode).toBe(0);
    expect(
      harness.receivedRpcs.some(
        (r) =>
          typeof r === "object" &&
          r !== null &&
          (r as { type?: string; command?: { type?: string } }).type === "tab:command" &&
          (r as { command?: { type?: string } }).command?.type === "browser_scroll_top",
      ),
    ).toBe(true);

    // 5. Truly unknown command still reports unknown command after checking the server manifest.
    err.length = 0;
    expect(
      await runCli(["does-not-exist"], { store: harness.store, fetchImpl: harness.mockFetch, io }),
    ).toBe(1);
    expect(err.join("\n")).toContain("Unknown command: does-not-exist");
  });

  it("registers dynamically discovered server manifest commands on local stdio MCP", async () => {
    const harness = await createDynamicManifestHarness();
    const relayClient = new LoopinRelayClient({
      store: harness.store,
      fetchImpl: harness.mockFetch,
    });

    const extraEntries = await loadExtraManifestEntriesForMcp(relayClient);
    expect(extraEntries.map((e) => e.id).sort()).toEqual(["browser_scroll_top", "server_ping"]);

    const server = createLocalE2eeMcpServer(relayClient, { extraManifestEntries: extraEntries });
    const mcpClient = new Client({ name: "agent", version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), mcpClient.connect(ct)]);
    try {
      const names = (await mcpClient.listTools()).tools.map((t) => t.name);
      expect(names).toEqual(expect.arrayContaining(["server_ping", "browser_scroll_top"]));

      const res = await mcpClient.callTool({
        name: "server_ping",
        arguments: { message: "hello mcp", count: 2 },
      });
      expect(res.isError).toBeFalsy();
      expect((res.content as Array<{ text?: string }>)[0]?.text).toBe("Echo(2): hello mcp");
    } finally {
      await mcpClient.close();
    }
  });
});
