import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  DEVICE_CERT_TYP,
  deviceKeysFingerprint,
  verifyDeviceCertWithJwks,
  type JwksDocument,
} from "@bouncer/client/device";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import {
  EncryptedRpcRequestSchema,
  RelaySendRequestSchema,
  SANDBOX_API_ID,
  base64UrlEncode,
  buildBrowserDeviceKeys,
  buildCliDeviceKeys,
  extractCertifiedCliPeer,
  formatPairingToken,
  formatTabShareId,
  generateBrowserIdentity,
  generateCliIdentity,
  generatePairingSecret,
  openPairHelloEnvelope,
  openRpcRequestEnvelope,
  sealPairAckEnvelope,
  sealRpcResponseEnvelope,
  type RelaySendResponse,
} from "@loopin/protocol";
import { describe, expect, it, vi } from "vitest";
import { detectProgramName, runCli, SKILL_GUIDE_END } from "../src/cli";
import { LoopinRelayClient, type LoopinRelayClientOptions } from "../src/client";
import { createFileConfigStore, createMemoryConfigStore } from "../src/config";
import { createLocalE2eeMcpServer } from "../src/mcp-stdio";

async function createMockDumbRelayAndBrowser() {
  const browserPrefix = "k";
  const browserIdentity = await generateBrowserIdentity();
  let pairingSecret: string | null = generatePairingSecret();
  const pairingToken = formatPairingToken({
    browserPrefix,
    browserKeyId: browserIdentity.keyId,
    pairingSecret,
  });
  const pairedClients = new Map<string, string>();
  const relayInterceptedBodies: string[] = [];
  /** Set to act like an agent before 0.8.0, whose schema strips options it does not know. */
  const agent = {
    stripsElementRef: false,
    closed: false,
    predatesRevocation: false,
    predatesTextWait: false,
    predatesWaitAccess: false,
    predatesStop: false,
    tab12GrantedAfterPolls: 0,
    tab12GrantPolls: 0,
  };
  const calls: Array<{ type: string; tabId?: number; agent?: string; browserSessionId?: string }> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const pathname = new URL(url).pathname;

    if (pathname === "/relay/peers") {
      return new Response(
        JSON.stringify({ peers: [{ browserPrefix, connectionId: "conn_1", evaluationApi: SANDBOX_API_ID }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (pathname === "/relay/send") {
      const rawBody = String(init?.body ?? "");
      relayInterceptedBodies.push(rawBody);
      const req = RelaySendRequestSchema.parse(JSON.parse(rawBody));

      if (req.browserPrefix !== browserPrefix) {
        const res: RelaySendResponse = {
          ok: false,
          error: { code: "PEER_OFFLINE", message: "Offline" },
        };
        return new Response(JSON.stringify(res), { status: 200 });
      }

      if (req.envelope.kind === "pair:hello") {
        if (!pairingSecret) {
          const res: RelaySendResponse = {
            ok: false,
            error: { code: "PAIRING_NOT_ACTIVE", message: "No active pairing" },
          };
          return new Response(JSON.stringify(res), { status: 200 });
        }
        const opened = await openPairHelloEnvelope({
          envelope: req.envelope,
          browserIdentity,
          pairingSecret,
        });
        pairingSecret = null;
        pairedClients.set(opened.cliKeyId, opened.cliSignPublicKey);
        const ack = await sealPairAckEnvelope({
          envelopeId: req.envelope.envelopeId,
          browserIdentity,
          cliKeyId: opened.cliKeyId,
          browserPrefix,
          browserName: "Brave",
          responseKey: opened.responseKey,
        });
        const resText = JSON.stringify({ ok: true, envelope: ack } satisfies RelaySendResponse);
        relayInterceptedBodies.push(resText);
        return new Response(resText, { status: 200 });
      }

      const cliSignPub = pairedClients.get(req.envelope.senderKeyId);
      if (!cliSignPub) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: { code: "UNPAIRED_CLIENT", message: "Not paired" },
          } satisfies RelaySendResponse),
          { status: 200 },
        );
      }

      const opened = await openRpcRequestEnvelope({
        envelope: req.envelope,
        browserIdentity,
        cliSignPublicKey: cliSignPub,
        expectedSenderKeyId: req.envelope.senderKeyId,
      });
      const rpc = EncryptedRpcRequestSchema.parse(opened.payload);

      calls.push(rpc);
      let responsePayload: unknown;
      if (rpc.type === "tabs:list") {
        if (agent.tab12GrantedAfterPolls > 0) agent.tab12GrantPolls += 1;
        const tab12Granted =
          agent.tab12GrantedAfterPolls > 0 && agent.tab12GrantPolls >= agent.tab12GrantedAfterPolls;
        responsePayload = {
          type: "tabs:list",
          browserPrefix,
          browserName: "Brave",
          browserSessionId: "run1",
          tabs: [
            {
              tabId: 11,
              shareId: formatTabShareId(browserPrefix, 11),
              shareEpoch: "epoch1", loadRevision: 0,
              url: "https://private.acme.internal/secrets",
              title: "Top Secret Roadmap",
              activeTabGranted: true,
            },
            ...(agent.tab12GrantedAfterPolls > 0 && !agent.closed
              ? [
                  {
                    tabId: 12,
                    shareId: formatTabShareId(browserPrefix, 12),
                    url: "https://new.test/page",
                    title: "New Site",
                    activeTabGranted: tab12Granted,
                    ...(tab12Granted ? { grant: "saved" as const } : {}),
                  },
                ]
              : []),
          ],
        };
      } else if (rpc.type === "tab:wait_access") {
        if (agent.predatesWaitAccess) {
          responsePayload = {
            type: "tab:command:error",
            error: { code: "INVALID_COMMAND", message: "Invalid encrypted RPC payload" },
          };
        } else if (agent.closed && rpc.tabId === 12) {
          responsePayload = {
            type: "tab:command:error",
            tabId: 12,
            error: { code: "TAB_NOT_FOUND", message: "The tab was closed." },
          };
        } else {
          agent.tab12GrantPolls += 1;
          const granted =
            agent.tab12GrantedAfterPolls === 0 || agent.tab12GrantPolls >= agent.tab12GrantedAfterPolls;
          responsePayload = {
            type: "tab:wait_access:result",
            browserSessionId: "run1",
            tabId: rpc.tabId ?? 12,
            shareId: formatTabShareId(browserPrefix, rpc.tabId ?? 12),
            granted,
            ...(granted
              ? { url: "https://new.test/page", title: "New Site", grant: "saved" as const }
              : {}),
          };
        }
      } else if (rpc.type === "browser:command" && rpc.command.type === "browser_inventory") {
        responsePayload = {
          type: "browser_inventory", siteAccess: "per-site", grantedOrigins: ["https://allowed.test/*"],
          openTabs: [
            { access: "live", shareId: "kb", url: "https://live.test/path" },
            { access: "paused", shareId: "kc" }, { access: "unshared", position: 3 },
          ],
          recentlyClosed: [{ title: "Closed", closedAt: 123 }],
        };
      } else if (rpc.type === "browser:command" && rpc.command.type === "browser_revoke_site") {
        const { site } = rpc.command;
        responsePayload = agent.predatesRevocation
          ? { type: "tab:command:error", error: { code: "INVALID_COMMAND", message: "Invalid encrypted RPC payload" } }
          : site === "held.test"
            ? { type: "browser:command:error", error: { code: "EXECUTION_FAILED", message: "The browser still holds the saved grant for held.test." } }
            : {
                type: "access_revoked", site, removedGrants: [`*://${site}/*`], unsharedTabs: ["kb"],
                remaining: { savedGrants: ["*://other.test/*"], sharedTabs: ["kc"] },
              };
      } else if (rpc.type === "browser:command" && rpc.command.type === "browser_stop_site") {
        const { site } = rpc.command;
        responsePayload = agent.predatesStop
          ? { type: "tab:command:error", error: { code: "INVALID_COMMAND", message: "Invalid encrypted RPC payload" } }
          : {
              type: "stopped",
              site,
              stoppedTabs: ["kb"],
              unsharedTabs: ["kb"],
            };
      } else if (rpc.type === "browser:command") {
        expect(opened.payload).toEqual({ type: "browser:command", ...(rpc.agent && { agent: rpc.agent }), command: { type: "browser_open_tab", url: "https://new.test/page" } });
        responsePayload = {
          type: "tab_opened",
          browserSessionId: "run1",
          tabId: 12,
          shareId: formatTabShareId(browserPrefix, 12),
          activeTabGranted: false,
          note: "Awaiting site access.",
        };
      } else if (agent.closed && rpc.tabId === 12) {
        responsePayload = { type: "tab:command:error", error: { code: "TAB_NOT_FOUND", message: "Closed" } };
      } else if (rpc.command.type === "browser_close_tab") {
        const tabId = rpc.tabId ?? 11;
        const shareId = formatTabShareId(browserPrefix, tabId);
        responsePayload = { type: "tab:command:result", tabId, shareId, result: { type: "tab_closed", shareId } };
      } else if (rpc.command.type === "browser_stop_tab") {
        const tabId = rpc.tabId ?? 11;
        const shareId = formatTabShareId(browserPrefix, tabId);
        responsePayload = agent.predatesStop
          ? { type: "tab:command:error", tabId, error: { code: "INVALID_COMMAND", message: "Invalid encrypted RPC payload" } }
          : {
              type: "tab:command:result",
              tabId,
              shareId,
              result: { type: "stopped", stoppedTabs: [shareId], unsharedTabs: [shareId] },
            };
      } else if (rpc.command.type === "browser_unshare_tab") {
        const tabId = rpc.tabId ?? 11;
        const shareId = formatTabShareId(browserPrefix, tabId);
        responsePayload = {
          type: "tab:command:result", tabId, shareId,
          result: {
            type: "access_revoked", removedGrants: [], unsharedTabs: [shareId],
            remaining: { savedGrants: ["*://other.test/*"], sharedTabs: [] },
          },
        };
      } else if (rpc.command.type === "browser_snapshot") {
        responsePayload = {
          type: "tab:command:result",
          tabId: rpc.tabId ?? 11,
          shareId: formatTabShareId(browserPrefix, rpc.tabId ?? 11),
          browserSessionId: "run1",
          result: {
            type: "snapshot",
            url: "https://private.acme.internal/secrets",
            title: "Top Secret Roadmap",
            yaml: '- heading "Top Secret Roadmap" [ref=e1]\n- button "Deploy" [ref=e2]',
          },
        };
      } else if (rpc.command.type === "browser_navigate" || rpc.command.type === "browser_click") {
        responsePayload = {
          type: "tab:command:result",
          tabId: 11,
          shareId: formatTabShareId(browserPrefix, 11),
          result: {
            type: "snapshot", url: "https://private.acme.internal/next", title: "Next", yaml: "- text: Ready",
            ...(!agent.predatesTextWait && { textMatched: true }),
          },
        };
      } else if (rpc.command.type === "browser_evaluate") {
        responsePayload = {
          type: "tab:command:result",
          tabId: 11,
          shareId: formatTabShareId(browserPrefix, 11),
          result: {
            type: "evaluate",
            valueJson: '"Top Secret Roadmap"',
          },
        };
      } else if (rpc.command.type === "browser_take_screenshot") {
        responsePayload = {
          type: "tab:command:result",
          tabId: 11,
          shareId: formatTabShareId(browserPrefix, 11),
          result: (() => {
            const ref = agent.stripsElementRef ? undefined : rpc.command.ref;
            return {
              type: "screenshot",
              mimeType: "image/png",
              base64: Buffer.from(ref ? `PNG_OF_${ref}` : "PNG_BYTES").toString("base64"),
              ...(ref && { ref }),
            };
          })(),
        };
      } else {
        responsePayload = {
          type: "tab:command:result",
          tabId: 11,
          shareId: formatTabShareId(browserPrefix, 11),
          result: {
            type: "snapshot",
            url: "https://private.acme.internal/secrets",
            title: "Top Secret Roadmap",
            yaml: '- heading "Clicked" [ref=e1]',
          },
        };
      }

      const resEnv = await sealRpcResponseEnvelope({
        envelopeId: req.envelope.envelopeId,
        browserIdentity,
        cliKeyId: req.envelope.senderKeyId,
        kemCiphertextHashB64u: opened.kemCiphertextHashB64u,
        responseKey: opened.responseKey,
        payload: responsePayload,
      });
      const resText = JSON.stringify({ ok: true, envelope: resEnv } satisfies RelaySendResponse);
      relayInterceptedBodies.push(resText);
      return new Response(resText, { status: 200 });
    }

    return new Response("Not found", { status: 404 });
  };

  return { pairingToken, browserPrefix, mockFetch, relayInterceptedBodies, agent, calls };
}

function makeSignedInStore() {
  return createMemoryConfigStore({
    origin: "https://loopin.example.test",
    session: {
      token: "bws1.test-session",
      refreshAt: Math.floor(Date.now() / 1000) + 3600,
      user: {
        sub: "usr_test",
        role: "member",
        roles: ["member"],
        permissions: [],
        appRole: "member",
        isAdmin: false,
        waitlisted: false,
        act: null,
      },
    },
  });
}

describe("@loopin/cli post-quantum E2EE CLI & local stdio MCP", () => {
  it("shows the bundled evaluation API before sign-in without contacting a browser", async () => {
    const out: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>();
    const code = await runCli(["eval", "-h"], {
      store: createMemoryConfigStore(), fetchImpl,
      io: { stdout: (t) => out.push(t), stderr: (t) => out.push(t) },
    });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("Browser discovery unavailable");
    expect(out.join("\n")).toContain("interface ElementHandle");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("prints the agent guide, ending with the line the skill checks for, before any setup", async () => {
    const out: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>();
    const code = await runCli(["skill"], {
      store: createMemoryConfigStore(),
      fetchImpl,
      io: { stdout: (t) => out.push(t), stderr: (t) => out.push(t) },
    });

    expect(code).toBe(0);
    const guide = out.join("\n");
    expect(guide).toMatch(/^# loopin guide/);
    expect(guide).toContain("Encrypted CLI only");
    expect(guide).toContain("local stdio");
    expect(guide).toContain("loopin browser");
    expect(guide.trimEnd().endsWith(SKILL_GUIDE_END)).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps named CLI and MCP selections independent across config stores and never retargets a closed tab", async () => {
    const { pairingToken, mockFetch, relayInterceptedBodies, agent, calls } = await createMockDumbRelayAndBrowser();
    const dir = mkdtempSync(join(tmpdir(), "loopin-sessions-"));
    const config = join(dir, "config.json");
    const store = createFileConfigStore(config);
    store.save(makeSignedInStore().load());
    const run = async (...args: string[]) => {
      const output: string[] = [];
      const code = await runCli(args, {
        store: createFileConfigStore(config), fetchImpl: mockFetch,
        io: { stdout: (text) => output.push(text), stderr: (text) => output.push(text) },
      });
      return { code, text: output.join("\n") };
    };
    try {
      expect((await run("pair", pairingToken)).code).toBe(0);
      const original = readFileSync(config, "utf8");
      expect((await run("session", "create", "../bad")).code).toBe(1);
      expect((await run("session", "create", "research")).code).toBe(0);
      expect((await run("--session", "research", "click", "e1")).code).toBe(1);
      expect(calls).toHaveLength(0);
      const results = await Promise.all([
        run("--session", "frontend", "select", "kb"),
        run("open", "https://new.test/page", "--session", "research"),
      ]);
      expect(results.map((r) => r.code)).toEqual([0, 0]);
      expect(calls).toContainEqual(expect.objectContaining({ type: "browser:command", agent: "research" }));
      expect((await run("session", "create", "frontend")).code).toBe(0);
      expect(JSON.parse((await run("sessions", "--json")).text)).toMatchObject([
        { name: "frontend", tab: "kb" }, { name: "research", tab: "kc" },
      ]);
      vi.stubEnv("LOOPIN_SESSION", "research");
      expect((await run("snapshot")).text).toContain("Tab: kc");
      expect((await run("snapshot", "--session", "frontend")).text).toContain("Tab: kb");
      expect(calls.at(-1)).toMatchObject({ agent: "frontend", tabId: 11, browserSessionId: "run1" });
      expect(readFileSync(config, "utf8")).toBe(original);
      expect(relayInterceptedBodies.join("")).not.toContain("frontend");
      const client = new LoopinRelayClient({ store, agent: "research", fetchImpl: mockFetch });
      const server = createLocalE2eeMcpServer(client);
      const mcp = new Client({ name: "agent", version: "1" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.connect(a);
      await mcp.connect(b);
      try {
        await mcp.callTool({ name: "browser_snapshot", arguments: {} });
        expect(calls.filter((c) => c.type === "tab:command").at(-1)).toMatchObject({ agent: "research", tabId: 12 });
      } finally {
        await mcp.close();
        await server.close();
      }
      agent.closed = true;
      const before = calls.length;
      expect((await run("click", "e1")).code).toBe(1);
      expect(calls.slice(before)).toMatchObject([{ type: "tab:command", tabId: 12, agent: "research" }]);
      expect((await run("session", "remove", "research")).code).toBe(0);
      expect(store.agents.names()).toEqual(["frontend"]);
      expect(store.load().currentTab).toBeNull();
      expect((await run("close", "kd", "--session", "frontend")).text).toBe("Closed tab=kd.");
      expect(calls.at(-1)).toMatchObject({ agent: "frontend", tabId: 13, command: { type: "browser_close_tab" } });
      expect((await run("snapshot", "--session", "frontend")).text).toContain("Tab: kb");
      vi.stubEnv("LOOPIN_SESSION", undefined);
      expect((await run("open", "https://new.test/page")).code).toBe(0);
      const afterOpen = calls.length;
      expect((await run("click", "e1")).code).toBe(1);
      expect(calls.slice(afterOpen)).toMatchObject([{ type: "tab:command", tabId: 12 }]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives up access when told to, and reports what the browser says is left", async () => {
    const { pairingToken, mockFetch, relayInterceptedBodies, agent, calls } = await createMockDumbRelayAndBrowser();
    const store = makeSignedInStore();
    const run = async (...args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(args, {
        store, fetchImpl: mockFetch, io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t) },
      });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };
    expect((await run("pair", pairingToken)).code).toBe(0);
    expect((await run("select", "kb")).code).toBe(0);

    expect(await run("revoke", "app.test")).toEqual({
      code: 0,
      err: "",
      out: [
        "Removed access to app.test.",
        "- Saved grants removed: *://app.test/*",
        "- Tabs no longer shared: tab=kb",
        "- Saved grants left: *://other.test/*",
        "- Tabs still shared: tab=kc",
      ].join("\n"),
    });
    expect(calls.at(-1)).toMatchObject({ type: "browser:command", command: { type: "browser_revoke_site", site: "app.test" } });
    expect(relayInterceptedBodies.join("")).not.toContain("app.test");

    const held = await run("revoke", "held.test");
    expect(held).toMatchObject({ code: 1, out: "" });
    expect(held.err).toContain("still holds the saved grant");
    agent.predatesRevocation = true;
    expect((await run("revoke", "app.test")).err).toContain("v0.15.0 or newer");
    expect((await run("revoke")).code).not.toBe(0);

    // Unsharing another tab leaves the selection, and an unshared selected tab is never replaced by another.
    expect((await run("unshare", "kd")).out).toContain("Stopped sharing tab=kd.");
    expect(store.load().currentTab).toMatchObject({ tabId: 11 });
    expect((await run("unshare")).out).toContain("Stopped sharing tab=kb.");
    expect(calls.at(-1)).toMatchObject({ type: "tab:command", tabId: 11, command: { type: "browser_unshare_tab" } });
    expect(store.load().currentTab).toMatchObject({ tabId: 11 });
  });

  it("waits for a text in the command that leads to it, and says when the browser is too old to", async () => {
    const { pairingToken, mockFetch, agent, calls } = await createMockDumbRelayAndBrowser();
    const store = makeSignedInStore();
    const run = async (...args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(args, {
        store, fetchImpl: mockFetch, io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t) },
      });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };
    expect((await run("pair", pairingToken)).code).toBe(0);

    const url = "https://private.acme.internal/next";
    const navigated = await run("navigate", url, "--text", "Ready", "--text-gone", "Loading", "--time", "5");
    expect(navigated).toMatchObject({ code: 0, out: expect.stringContaining("Ready") });
    expect(calls.at(-1)).toMatchObject({
      command: { type: "browser_navigate", url, text: "Ready", textGone: "Loading", time: 5 },
    });

    const sent = calls.length;
    const pointless = await run("navigate", url, "--time", "5");
    expect(pointless).toMatchObject({ code: 1, err: expect.stringContaining("time requires text or textGone") });
    expect(calls).toHaveLength(sent);

    agent.predatesTextWait = true;
    const outdated = await run("click", "e2", "--text", "Ready");
    expect(outdated.code).toBe(1);
    expect(outdated.err).toContain("v0.16.0 or newer");
    expect(outdated.err).toContain("do not repeat it");
    expect((await run("click", "e2")).code).toBe(0);
  });

  it("stops listing a tab over stdio once it is unshared", async () => {
    const { pairingToken, mockFetch } = await createMockDumbRelayAndBrowser();
    const store = makeSignedInStore();
    const io = { stdout: () => {}, stderr: () => {} };
    expect(await runCli(["pair", pairingToken], { store, fetchImpl: mockFetch, io })).toBe(0);
    const client = new LoopinRelayClient({ store, fetchImpl: mockFetch });
    const listTabs = client.listTabs.bind(client);
    vi.spyOn(client, "listTabs").mockImplementation(async () => {
      const listed = await listTabs();
      return { ...listed, tabs: listed.tabs.flatMap((tab) => [tab, { ...tab, tabId: 13, shareId: "kd" }]) };
    });
    const server = createLocalE2eeMcpServer(client);
    const mcp = new Client({ name: "agent", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await mcp.connect(b);
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      JSON.stringify((await mcp.callTool({ name, arguments: args })).content);
    try {
      expect(await call("browser_tabs")).toContain("tab=kd");
      expect(await call("browser_snapshot", { tab: "kb" })).toContain("tab=kd");
      expect(await call("browser_unshare_tab", { tab: "kd" })).toContain("Stopped sharing tab=kd.");
      expect(await call("browser_snapshot", { tab: "kb" })).not.toContain("tab=kd");
    } finally {
      await mcp.close();
      await server.close();
    }
  });

  it("shares local website skills between CLI and stdio MCP and sends only encrypted actions", async () => {
    const { pairingToken, mockFetch, relayInterceptedBodies, calls } = await createMockDumbRelayAndBrowser();
    const dir = mkdtempSync(join(tmpdir(), "loopin-sites-"));
    vi.stubEnv("LOOPIN_CONFIG_DIR", dir);
    const store = makeSignedInStore();
    const client = new LoopinRelayClient({ store, fetchImpl: mockFetch, agent: "docs" });
    const server = createLocalE2eeMcpServer(client);
    const mcp = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const run = async (...args: string[]) => {
      const output: string[] = [];
      const log = (line: string) => output.push(line);
      const code = await runCli(["--session", "docs", "skills", ...args], {
        store, fetchImpl: mockFetch, io: { stdout: log, stderr: log },
      });
      return { code, text: output.join("\n") };
    };
    try {
      expect((await run("init", "outline", "https://private.acme.internal")).code).toBe(0);
      expect(JSON.parse((await run("list", "--json")).text)).toMatchObject([{ name: "outline", enabled: true }]);
      expect((await run("inspect", "outline")).text).toContain("highlight.js");
      expect((await run("run", "outline")).code).toBe(1);
      expect(calls).toHaveLength(0);
      await client.pair(pairingToken, "test");
      expect((await run("run", "outline", "highlight", "--tab", "kb", "--args", '{"color":"orchid"}')).code).toBe(0);
      expect(calls.at(-1)).toMatchObject({
        type: "tab:command", agent: "docs", tabId: 11, shareEpoch: "epoch1", browserSessionId: "run1",
        command: { type: "browser_evaluate", function: expect.stringContaining("orchid") },
      });
      expect(client.currentTab).toBeNull();
      await client.selectTab("kb");
      await server.connect(a);
      await mcp.connect(b);
      const tool = (name: string) => mcp.callTool({ name, arguments: name === "website_skills" ? {} : { name: "outline" } });
      expect(JSON.stringify(await tool("website_skills"))).toContain("outline");
      expect(JSON.stringify(await tool("website_skill_inspect"))).toContain("querySelectorAll");
      expect((await run("disable", "outline")).code).toBe(0);
      const before = calls.length;
      expect((await tool("website_skill_run")).isError).toBe(true);
      expect(calls).toHaveLength(before);
      expect((await run("enable", "outline")).code).toBe(0);
      const result = await mcp.callTool({ name: "website_skill_run", arguments: {
        name: "outline", description: "Reading section titles",
      } });
      expect(JSON.stringify(result)).toContain("Top Secret Roadmap");
      expect(calls.at(-1)).toMatchObject({ command: { description: "Reading section titles" } });
      expect(relayInterceptedBodies.join("")).not.toContain("Reading section titles");
      expect(relayInterceptedBodies.join("")).not.toMatch(/querySelectorAll|orchid|private.acme.internal|outline/);
    } finally {
      await mcp.close();
      await server.close();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pairs, lists tabs, snapshots, evaluates, saves screenshots, and keeps relay completely blind", async () => {
    const { pairingToken, mockFetch, relayInterceptedBodies, agent } = await createMockDumbRelayAndBrowser();
    const store = makeSignedInStore();

    const run = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(argv, {
        store,
        fetchImpl: mockFetch,
        io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) },
      });
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    };

    const pair = await run(["pair", pairingToken, "--name", "dev-laptop"]);
    expect(pair.code).toBe(0);
    expect(pair.stdout).toContain("Paired with Brave");
    expect(pair.stdout).toContain("MLKEM1024-P384+MLDSA87+AES256GCM");

    const status = await run(["status"]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("Brave");
    expect(status.stdout).toContain("[online, manually paired]");

    const tabs = await run(["tabs"]);
    expect(tabs.code).toBe(0);
    expect(tabs.stdout).toContain("Top Secret Roadmap");
    expect(tabs.stdout).toContain("tab=kb");

    const inventory = await run(["inventory", "--browser", "k", "--json"]);
    expect(inventory.code).toBe(0);
    expect(JSON.parse(inventory.stdout)).toMatchObject({ browsers: [{
      browserPrefix: "k", ok: true, liveDomains: ["live.test"], grantedOrigins: ["https://allowed.test/*"],
      openTabs: [{ access: "live" }, { access: "paused" }, { access: "unshared" }],
      recentlyClosed: [{ title: "Closed" }],
    }] });
    expect(relayInterceptedBodies.join("")).not.toContain("allowed.test");
    const before = relayInterceptedBodies.length;
    const help = await run(["eval", "--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("Brave browser=k — sandbox");
    expect(help.stdout).toContain("querySelectorAll(selector: string): Promise<ElementHandle[]>");
    expect(help.stdout).not.toContain("Top Secret Roadmap");
    expect((await run(["inventory", "--browser", "x"])).code).toBe(1);
    expect((await run(["inventory", "--tab", "kb"])).code).toBe(1);
    const browsers = await run(["browsers", "--json"]);
    expect(JSON.parse(browsers.stdout)).toEqual({ browsers: [{ browserName: "Brave", browserPrefix: "k", evaluationApi: SANDBOX_API_ID }] });
    expect((await run(["open", "https://new.test/page", "--browser", "x"])).code).toBe(1);
    expect((await run(["open", "https://new.test/page", "--tab", "kb"])).code).toBe(1);
    expect(await run(["snapshot", "--browser", "x"])).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("--tab <shareId>"),
    });
    expect(relayInterceptedBodies).toHaveLength(before);
    const opened = await run(["open", "https://new.test/page", "--browser", "k"]);
    expect(relayInterceptedBodies).toHaveLength(before + 2);
    expect(opened.code).toBe(0);
    expect(opened.stdout).toBe("Opened tab=kc. Awaiting site access.");
    expect(store.load().currentTab?.shareId).toBe("kc");
    expect(relayInterceptedBodies.join("")).not.toContain("new.test");
    expect((await run(["open", "chrome://settings"])).code).toBe(1);

    const snap = await run(["snapshot", "--tab", "kb"]);
    expect(snap.code).toBe(0);
    expect(snap.stdout).toContain("https://private.acme.internal/secrets");
    expect(snap.stdout).toContain('button "Deploy" [ref=e2]');

    const invalid = await run(["eval", "() => document.title", "--description", "  "]);
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).toContain("--description");
    const evalRes = await run(["eval", "() => document.title", "--description", "Reading the title"]);
    expect(evalRes.code).toBe(0);
    expect(evalRes.stdout).toBe('"Top Secret Roadmap"');

    const tmp = mkdtempSync(join(tmpdir(), "loopin-cli-test-"));
    try {
      const shotPath = join(tmp, "shot.png");
      const shot = await run(["screenshot", "--raw", "--out", shotPath]);
      expect(shot.code).toBe(0);
      expect(readFileSync(shotPath, "utf8")).toBe("PNG_BYTES");

      // The daemon runs commands from another folder than the one they were typed in.
      const relative = await runCli(["screenshot", "--raw", "--out", "relative.png"], {
        store,
        fetchImpl: mockFetch,
        cwd: tmp,
        io: { stdout: () => {}, stderr: () => {} },
      });
      expect(relative).toBe(0);
      expect(readFileSync(join(tmp, "relative.png"), "utf8")).toBe("PNG_BYTES");

      const elementShotPath = join(tmp, "button.png");
      const elementShot = await run(["screenshot", "--ref", "e2", "--element", "Deploy", "--raw", "--out", elementShotPath]);
      expect(elementShot.code).toBe(0);
      expect(readFileSync(elementShotPath, "utf8")).toBe("PNG_OF_e2");

      // A browser too old for element screenshots answers with the whole viewport: refuse it.
      agent.stripsElementRef = true;
      const outdatedPath = join(tmp, "outdated.png");
      const outdated = await run(["screenshot", "--ref", "e2", "--out", outdatedPath]);
      expect(outdated.code).not.toBe(0);
      expect(outdated.stderr).toContain("UPGRADE_REQUIRED");
      expect(existsSync(outdatedPath)).toBe(false);
      agent.stripsElementRef = false;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    // Prove the dumb relay never saw ANY plaintext URL, title, DOM, command, or screenshot bytes
    const allRelayTraffic = relayInterceptedBodies.join("\n");
    expect(allRelayTraffic).not.toContain("private.acme.internal");
    expect(allRelayTraffic).not.toContain("Top Secret Roadmap");
    expect(allRelayTraffic).not.toContain("document.title");
    expect(allRelayTraffic).not.toContain("Reading the title");
    expect(allRelayTraffic).not.toContain("Deploy");
    expect(allRelayTraffic).not.toContain(Buffer.from("PNG_BYTES").toString("base64"));

    const unpair = await run(["unpair", "k"]);
    expect(unpair.code).toBe(0);
    expect(unpair.stdout).toContain("Unpaired browser(s): k");
  });

  it("reports a relay failure without retrying the command through hosted MCP", async () => {
    const { pairingToken, mockFetch } = await createMockDumbRelayAndBrowser();
    const store = makeSignedInStore();
    await new LoopinRelayClient({ store, fetchImpl: mockFetch }).pair(pairingToken);
    const paths: string[] = [];
    const bodies: string[] = [];
    const errors: string[] = [];
    const result = await runCli(["type", "e1", "private text", "--tab", "kb"], {
      store,
      fetchImpl: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        paths.push(url.pathname);
        bodies.push(String(init?.body ?? ""));
        if (url.pathname === "/relay/peers") return mockFetch(input, init);
        return new Response("unavailable", { status: 503 });
      },
      io: { stdout: () => {}, stderr: (text) => errors.push(text) },
    });
    expect(result).toBe(1);
    expect(errors.join("")).toContain("503");
    expect(paths).toEqual(["/relay/peers", "/relay/send"]);
    expect(bodies.join("")).not.toContain("private text");
  });

  it("exposes Playwright-MCP tools over local MCP server backed by PQ E2EE relay", async () => {
    const { pairingToken, mockFetch, relayInterceptedBodies } = await createMockDumbRelayAndBrowser();
    const store = makeSignedInStore();
    const relayClient = new LoopinRelayClient({ store, fetchImpl: mockFetch });
    await relayClient.pair(pairingToken, "claude-code-local");

    const server = createLocalE2eeMcpServer(relayClient);
    const mcpClient = new Client({ name: "test-agent", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
    try {
      const tools = await mcpClient.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toContain("browser_snapshot");
      expect(names).toContain("browser_click");
      expect(names).toContain("browser_evaluate");
      expect(names).toContain("browser_tabs");
      expect(names).toContain("browser_done");
      expect(names).toContain("browser_list");
      const inventory = await mcpClient.callTool({ name: "browser_inventory", arguments: {} });
      expect(inventory.structuredContent).toMatchObject({ browsers: [{ browserPrefix: "k", liveDomains: ["live.test"] }] });
      expect(JSON.stringify(inventory.content)).toContain("Saved site grants: https://allowed.test/*");
      const opened = await mcpClient.callTool({ name: "browser_open_tab", arguments: { url: "https://new.test/page" } });
      expect(opened.isError).not.toBe(true);
      expect(store.load().currentTab?.shareId).toBe("kc");

      // The loopin skill, over the Skills Extension and as a plain resource.
      expect(mcpClient.getServerCapabilities()?.extensions).toHaveProperty(["io.modelcontextprotocol/skills"]);
      expect(mcpClient.getInstructions()).toContain("skill://loopin/SKILL.md");
      const skill = await mcpClient.readResource({ uri: "skill://loopin/SKILL.md" });
      expect((skill.contents[0] as { text: string }).text).toMatch(/^---\nname: loopin\n/);

      const snap = await mcpClient.callTool({
        name: "browser_snapshot",
        arguments: { tab: "kb" },
      });
      const text = (snap.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      expect(text).toContain("https://private.acme.internal/secrets");
      expect(text).toContain('heading "Top Secret Roadmap"');

      const evalResult = await mcpClient.callTool({
        name: "browser_evaluate",
        arguments: { function: "() => document.title" },
      });
      expect((evalResult.content as Array<{ type: string; text?: string }>)[0]?.text).toBe(
        '- Result: "Top Secret Roadmap"',
      );

      // Relay still saw zero plaintext!
      const allRelayTraffic = relayInterceptedBodies.join("\n");
      expect(allRelayTraffic).not.toContain("Top Secret Roadmap");
      expect(allRelayTraffic).not.toContain("private.acme.internal");
    } finally {
      await mcpClient.close();
      await server.close();
    }
  });

  it("signs in without opening a browser, establishes zero-pairing PQ E2EE and rejects cross-user certs", async () => {
    const encoder = new TextEncoder();
    const origin = "https://loopin.example.test";
    const issuer = "https://bouncer.example.test";
    const userSub = "usr_zero_pair_alice";

    // Mock Bouncer ML-DSA-65 signing key + JWKS
    const bouncerSig = ml_dsa65.keygen(crypto.getRandomValues(new Uint8Array(32)));
    const kid = "bouncer-test-kid-1";
    const jwks: JwksDocument = {
      keys: [
        {
          kty: "AKP",
          alg: "ML-DSA-65",
          use: "sig",
          kid,
          pub: base64UrlEncode(bouncerSig.publicKey),
        },
      ],
    };

    const signFixture = (payload: Record<string, unknown>, typ: string = DEVICE_CERT_TYP): string => {
      const h = base64UrlEncode(
        encoder.encode(JSON.stringify({ alg: "ML-DSA-65", typ, kid })),
      );
      const p = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
      const sig = ml_dsa65.sign(encoder.encode(`${h}.${p}`), bouncerSig.secretKey);
      return `${h}.${p}.${base64UrlEncode(sig)}`;
    };

    const nowSec = Math.floor(Date.now() / 1000);
    const browserIdentity = await generateBrowserIdentity();
    const browserKeys = buildBrowserDeviceKeys(browserIdentity);
    const browserDeviceId = "dev_browser_aaaaaaaaaaaaaaaaaaaa";
    const browserCert = signFixture({
      iss: issuer,
      sub: userSub,
      client_id: origin,
      device_id: browserDeviceId,
      device_name: "Chrome",
      device_keys: browserKeys,
      iat: nowSec,
      exp: nowSec + 86400,
    });

    const cliIdentity = await generateCliIdentity();
    const cliKeys = buildCliDeviceKeys(cliIdentity);
    const cliDeviceId = "dev_cli_bbbbbbbbbbbbbbbbbbbbbbbb";
    const cliFingerprint = await deviceKeysFingerprint(cliKeys);
    const cliCert = signFixture({
      iss: issuer,
      sub: userSub,
      client_id: origin,
      device_id: cliDeviceId,
      device_name: "macbook",
      device_keys: cliKeys,
      iat: nowSec,
      exp: nowSec + 86400,
    });

    // Cross-user browser cert (Bob) must NEVER be trusted by Alice's CLI!
    const bobBrowser = await generateBrowserIdentity();
    const bobCert = signFixture({
      iss: issuer,
      sub: "usr_evil_bob",
      client_id: origin,
      device_id: "dev_bob_cccccccccccccccccccccccc",
      device_name: "BobChrome",
      device_keys: buildBrowserDeviceKeys(bobBrowser),
      iat: nowSec,
      exp: nowSec + 86400,
    });

    const relayInterceptedBodies: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsedUrl = new URL(url);

      if (parsedUrl.origin === issuer && parsedUrl.pathname === "/oauth/device_authorization") {
        const form = new URLSearchParams(String(init?.body));
        expect(JSON.parse(form.get("device_keys")!)).toEqual(cliKeys);
        expect(form.get("additional_resources")).toBe("https://browsish.semistrict.com");
        return Response.json({
          device_code: "fixture-device",
          user_code: "TEST-ONLY",
          verification_uri: issuer + "/device",
          device_fingerprint: cliFingerprint,
          expires_in: 600,
        });
      }

      if (parsedUrl.origin === issuer && parsedUrl.pathname === "/oauth/token") {
        const form = new URLSearchParams(String(init?.body));
        if (form.get("grant_type") === "urn:ietf:params:oauth:grant-type:token-exchange") {
          expect(form.get("subject_token")).toBe("brt_alice_device");
          expect(form.get("resource")).toBe("https://browsish.semistrict.com/mcp");
          return Response.json({
            access_token: "bat_browsish_mcp_delegated",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "openid",
          });
        }
        expect(form.get("device_code")).toBe("fixture-device");
        return Response.json({
          access_token: "bat_alice_device",
          refresh_token: "brt_alice_device",
          expires_in: 3600,
          device_cert: cliCert,
          id_token: signFixture({
            iss: issuer, aud: origin, sub: userSub, device_id: cliDeviceId,
            iat: nowSec, exp: nowSec + 3600, role: "member", roles: ["member"], permissions: [],
          }, "JWT"),
        });
      }

      if (parsedUrl.origin === issuer && parsedUrl.pathname === "/.well-known/jwks.json") {
        return Response.json(jwks);
      }

      if (parsedUrl.origin === origin && parsedUrl.pathname === "/relay/peers") {
        return Response.json({
          peers: [
            { browserPrefix: "m", connectionId: "conn_m", deviceCert: browserCert },
            { browserPrefix: "x", connectionId: "conn_x", deviceCert: bobCert },
          ],
        });
      }

      if (parsedUrl.origin === origin && parsedUrl.pathname === "/relay/send") {
        const rawBody = String(init?.body ?? "");
        relayInterceptedBodies.push(rawBody);
        const req = RelaySendRequestSchema.parse(JSON.parse(rawBody));
        expect(req.browserPrefix).toBe("m");
        expect(req.envelope.senderCert).toBe(cliCert);

        // Simulated browser extension verifies CLI's Bouncer cert offline with expectedSub!
        const verifiedCli = await verifyDeviceCertWithJwks(req.envelope.senderCert!, jwks, {
          issuer,
          clientId: origin,
          expectedSub: userSub,
        });
        const cliPeer = await extractCertifiedCliPeer(verifiedCli);

        const opened = await openRpcRequestEnvelope({
          envelope: req.envelope,
          browserIdentity,
          cliSignPublicKey: cliPeer.signPublicKey,
          expectedSenderKeyId: cliPeer.keyId,
          expectedSenderDeviceId: cliPeer.deviceId,
          expectedRecipientDeviceId: browserDeviceId,
        });
        const rpc = EncryptedRpcRequestSchema.parse(opened.payload);

        const responsePayload =
          rpc.type === "tabs:list"
            ? {
                type: "tabs:list",
                browserPrefix: "m",
                browserName: "Chrome",
                tabs: [
                  {
                    tabId: 7,
                    shareId: formatTabShareId("m", 7),
                    url: "https://zero-pair.internal/vault",
                    title: "Zero-Pairing PQ Vault",
                    activeTabGranted: true,
                  },
                ],
              }
            : {
                type: "tab:command:result",
                tabId: 7,
                shareId: formatTabShareId("m", 7),
                result: {
                  type: "snapshot",
                  url: "https://zero-pair.internal/vault",
                  title: "Zero-Pairing PQ Vault",
                  yaml: '- heading "Zero-Pairing PQ Vault" [ref=e1]',
                },
              };

        const resEnv = await sealRpcResponseEnvelope({
          envelopeId: req.envelope.envelopeId,
          browserIdentity,
          cliKeyId: cliPeer.keyId,
          senderDeviceId: browserDeviceId,
          recipientDeviceId: cliPeer.deviceId,
          kemCiphertextHashB64u: opened.kemCiphertextHashB64u,
          responseKey: opened.responseKey,
          payload: responsePayload,
        });
        const resText = JSON.stringify({ ok: true, envelope: resEnv } satisfies RelaySendResponse);
        relayInterceptedBodies.push(resText);
        return new Response(resText, { status: 200 });
      }

      return new Response("Not found", { status: 404 });
    };

    const store = createMemoryConfigStore({ origin, issuer, identity: cliIdentity });
    const loginOutput: string[] = [];
    const openBrowser = vi.fn(() => false);
    const login = await runCli(["login", "--no-open"], {
      store, fetchImpl: mockFetch, openBrowser,
      io: { stdout: (s) => loginOutput.push(s), stderr: (s) => loginOutput.push(s) },
    });
    expect(login, loginOutput.join("\n")).toBe(0);
    expect(openBrowser).not.toHaveBeenCalled();
    expect(store.load().session).toMatchObject({
      kind: "device",
      deviceId: cliDeviceId,
      fingerprint: cliFingerprint,
      delegatedResources: ["https://browsish.semistrict.com"],
    });
    expect(store.load().pairedBrowsers).toEqual({});

    const relayClient = new LoopinRelayClient({ store, origin, issuer, fetchImpl: mockFetch });
    expect(relayClient.hasBrowsishAccess()).toBe(true);
    expect(
      await relayClient.getBrowsishAccessToken({ resource: "https://browsish.semistrict.com/mcp" }),
    ).toBe("bat_browsish_mcp_delegated");

    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["snapshot", "--tab", "m7"], {
      store,
      fetchImpl: mockFetch,
      io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) },
    });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("Zero-Pairing PQ Vault");

    // Cross-user peer "x" (Bob's cert) must be rejected and never trusted
    const badOut: string[] = [];
    const badErr: string[] = [];
    const badCode = await runCli(["snapshot", "--tab", "x7"], {
      store,
      fetchImpl: mockFetch,
      io: { stdout: (s) => badOut.push(s), stderr: (s) => badErr.push(s) },
    });
    expect(badCode).toBe(1);
    expect(badErr.join("\n")).toContain("EXTENSION_OFFLINE");

    // Relay never saw plaintext URL or title
    const allWire = relayInterceptedBodies.join("\n");
    expect(allWire).not.toContain("zero-pair.internal");
    expect(allWire).not.toContain("Zero-Pairing PQ Vault");
  });

  // Browsish and other computers need the account, so an agent signs in from local mode too.
  it("signs in to the account, with access to Browsish, from local mode", async () => {
    const asked: URLSearchParams[] = [];
    const client = new LoopinRelayClient({
      store: createMemoryConfigStore({ mode: "local" }),
      fetchImpl: async (_input, init) => {
        asked.push(new URLSearchParams(String(init?.body)));
        return Response.json({ error: "invalid_request" }, { status: 400 });
      },
    });
    await expect(client.login(() => {})).rejects.toThrow();
    expect(asked).toHaveLength(1);
    expect(asked[0]!.get("client_id")).toBe("https://loopin.semistrict.com");
    expect(asked[0]!.get("additional_resources")).toBe("https://browsish.semistrict.com");
  });

  it("detects npx @semistrict/loopin vs loopin in help and opens browser on login", async () => {
    expect(
      detectProgramName(["node", "/Users/dev/.npm/_npx/123/node_modules/.bin/loopin"], {}),
    ).toBe("npx @semistrict/loopin");
    expect(
      detectProgramName(["node", "/Users/dev/apps/cli/dist/cli.js"], { npm_command: "exec" }),
    ).toBe("npx @semistrict/loopin");
    expect(detectProgramName(["node", "/Users/dev/.local/bin/loopin"], {})).toBe("loopin");

    const outNpx: string[] = [];
    expect(
      await runCli(["--help"], {
        store: createMemoryConfigStore(),
        programName: "npx @semistrict/loopin",
        io: { stdout: (s) => outNpx.push(s), stderr: () => {} },
      }),
    ).toBe(0);
    expect(outNpx.join("\n")).toContain("npx @semistrict/loopin login");
    expect(outNpx.join("\n")).toContain("git clone https://github.com/semistrict/browsish");
    expect(outNpx.join("\n")).toContain("pnpm --filter @semistrict/loopin build");
    expect(outNpx.join("\n")).toContain("node apps/cli/dist/cli.js login");
    expect(outNpx.join("\n")).toContain("no automatic hosted fallback");
    expect(outNpx.join("\n")).not.toContain("  loopin login");

    const outLoopin: string[] = [];
    expect(
      await runCli(["--help"], {
        store: createMemoryConfigStore(),
        io: { stdout: (s) => outLoopin.push(s), stderr: () => {} },
      }),
    ).toBe(0);
    expect(outLoopin.join("\n")).toContain("  loopin login");

    const openedUrls: string[] = [];
    const errLogin: string[] = [];
    const loginSpy = vi
      .spyOn(LoopinRelayClient.prototype, "login")
      .mockImplementation(async (onDeviceCode) => {
        onDeviceCode({
          userCode: "ABCD-EFGH",
          verificationUriComplete: "https://bouncer.example.test/device?code=ABCD-EFGH",
          deviceFingerprint: "fp-1234",
        });
        return {
          kind: "device",
          accessToken: "at",
          refreshToken: "rt",
          expiresAt: Date.now() + 60_000,
          deviceCert: "cert",
          deviceId: "dev_1",
          deviceCertExp: Math.floor(Date.now() / 1000) + 3600,
          fingerprint: "fp-1234",
          user: {
            sub: "u1",
            role: "member",
            roles: ["member"],
            permissions: [],
            appRole: "member",
            isAdmin: false,
            waitlisted: false,
            act: null,
          },
        };
      });
    try {
      const code = await runCli(["login"], {
        store: createMemoryConfigStore(),
        io: { stdout: () => {}, stderr: (s) => errLogin.push(s) },
        openBrowser: (url) => {
          openedUrls.push(url);
          return true;
        },
      });
      expect(code).toBe(0);
      expect(openedUrls).toEqual(["https://bouncer.example.test/device?code=ABCD-EFGH"]);
      expect(errLogin.join("\n")).toContain("Opening browser to approve sign-in:");

      openedUrls.length = 0;
      const noOpenCode = await runCli(["login", "--no-open"], {
        store: createMemoryConfigStore(),
        io: { stdout: () => {}, stderr: () => {} },
        openBrowser: (url) => {
          openedUrls.push(url);
          return true;
        },
      });
      expect(noOpenCode).toBe(0);
      expect(openedUrls).toEqual([]);
    } finally {
      loginSpy.mockRestore();
    }
  });

  it.each([
    { env: { LOOPIN_LOCAL: "1" }, argv: ["tabs"], local: true },
    { env: { LOOPIN_LOCAL: "0" }, argv: ["tabs"], local: false },
    { env: { LOOPIN_LOCAL: "0" }, argv: ["--local", "tabs"], local: true },
    { env: {}, argv: ["tabs"], local: undefined },
  ])("takes local mode from $argv and the environment it is given: $env", async ({ env, argv, local }) => {
    const getClient = vi.fn((_options: LoopinRelayClientOptions): LoopinRelayClient => {
      throw new Error("Stop before any request.");
    });
    await runCli(argv, {
      store: createMemoryConfigStore(),
      env,
      getClient,
      io: { stdout: () => {}, stderr: () => {} },
    });
    expect(getClient).toHaveBeenCalledWith(expect.objectContaining({ local }));
  });

  it("waits for tab access with `loopin wait --access`, handles fallback polling on older extensions, closure, timeout, and cancellation", async () => {
    const mock = await createMockDumbRelayAndBrowser();
    const store = createMemoryConfigStore({
      origin: "https://loopin.example.test",
      session: {
        token: "bws1.test_session_token",
        refreshAt: Math.floor(Date.now() / 1000) + 3600,
        user: {
          sub: "usr_wait_access",
          role: "member",
          roles: ["member"],
          permissions: [],
          appRole: "member",
          isAdmin: false,
          waitlisted: false,
          act: null,
        },
      },
    });
    const run = async (argv: string[], signal?: AbortSignal) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(argv, {
        store,
        fetchImpl: mock.mockFetch,
        signal,
        io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) },
      });
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    };

    expect((await run(["pair", mock.pairingToken])).code).toBe(0);
    expect((await run(["open", "https://new.test/page"])).code).toBe(0);

    // 1. Event-driven `tab:wait_access` resolves on second slice and returns a fresh snapshot.
    mock.agent.tab12GrantedAfterPolls = 2;
    mock.agent.tab12GrantPolls = 0;
    const waited = await run(["wait", "--access", "--timeout", "10"]);
    expect(waited.code).toBe(0);
    expect(waited.stdout).toContain("- Tab: kc");
    expect(waited.stdout).toContain("Top Secret Roadmap");
    expect(waited.stdout).toContain("Access granted.");

    // 2. Fallback polling when extension <= 0.16.1 rejects `tab:wait_access` with INVALID_COMMAND.
    mock.agent.predatesWaitAccess = true;
    mock.agent.tab12GrantedAfterPolls = 2;
    mock.agent.tab12GrantPolls = 0;
    const client = new LoopinRelayClient({ store, fetchImpl: mock.mockFetch });
    const fallbackRes = await client.waitForAccess({ tab: "kc", timeoutSec: 5, pollIntervalMs: 10 });
    expect(fallbackRes.ok).toBe(true);
    if (fallbackRes.ok) {
      expect(fallbackRes.result.type).toBe("snapshot");
      expect(fallbackRes.shareId).toBe("kc");
    }

    // 3. Tab closed while waiting -> TAB_NOT_FOUND.
    mock.agent.predatesWaitAccess = false;
    mock.agent.closed = true;
    const closed = await run(["wait", "--access", "--tab", "kc", "--time", "5"]);
    expect(closed.code).toBe(1);
    expect(closed.stderr).toContain("TAB_NOT_FOUND");
    mock.agent.closed = false;

    // 4. Timeout while still paused -> COMMAND_TIMEOUT.
    mock.agent.tab12GrantedAfterPolls = 99;
    mock.agent.tab12GrantPolls = 0;
    const timedOut = await run(["wait", "--access", "--tab", "kc", "--time", "0"]);
    expect(timedOut.code).toBe(1);
    expect(timedOut.stderr).toContain("COMMAND_TIMEOUT");

    // 5. Cancellation via AbortSignal -> clean exit code 130.
    const abort = new AbortController();
    abort.abort();
    const cancelled = await run(["wait", "--access", "--tab", "kc"], abort.signal);
    expect(cancelled.code).toBe(130);
    expect(cancelled.stderr).toContain("Cancelled.");
  });

  it("stops interacting with a tab (`loopin stop`) and site (`loopin stop-site`), including 0.16.1 fallback and MCP", async () => {
    const mock = await createMockDumbRelayAndBrowser();
    const store = createMemoryConfigStore({
      origin: "https://loopin.example.test",
      session: {
        token: "bws1.test_session_token",
        refreshAt: Math.floor(Date.now() / 1000) + 3600,
        user: {
          sub: "usr_stop_test",
          role: "member",
          roles: ["member"],
          permissions: [],
          appRole: "member",
          isAdmin: false,
          waitlisted: false,
          act: null,
        },
      },
    });
    const run = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(argv, {
        store,
        fetchImpl: mock.mockFetch,
        io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) },
      });
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    };

    expect((await run(["pair", mock.pairingToken])).code).toBe(0);
    expect((await run(["select", "kb"])).code).toBe(0);

    // Native `loopin stop` & `loopin stop-site`.
    const stopTab = await run(["stop"]);
    expect(stopTab.code).toBe(0);
    expect(stopTab.stdout).toContain("Stopped interacting with tab=kb");

    const stopSite = await run(["stop-site", "private.acme.internal"]);
    expect(stopSite.code).toBe(0);
    expect(stopSite.stdout).toContain("Stopped interacting with private.acme.internal (tab=kb");

    // Fallback on extensions <= 0.16.1 that predate `browser_stop_tab` / `browser_stop_site`.
    mock.agent.predatesStop = true;
    const stopFallback = await run(["stop", "kb"]);
    expect(stopFallback.code).toBe(0);
    expect(stopFallback.stdout).toContain("Stopped interacting with tab=kb");

    const stopSiteFallback = await run(["stop-site", "private.acme.internal"]);
    expect(stopSiteFallback.code).toBe(0);
    expect(stopSiteFallback.stdout).toContain("Stopped interacting with private.acme.internal (tab=kb");

    // MCP exposes `browser_wait_for` (with `access`), `browser_stop_tab`, and `browser_stop_site`.
    mock.agent.predatesStop = false;
    mock.agent.tab12GrantedAfterPolls = 0;
    const mcpClient = new Client({ name: "agent", version: "0.0.0" });
    const server = createLocalE2eeMcpServer(new LoopinRelayClient({ store, fetchImpl: mock.mockFetch }));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), mcpClient.connect(ct)]);
    try {
      const toolNames = (await mcpClient.listTools()).tools.map((t) => t.name);
      expect(toolNames).toEqual(expect.arrayContaining(["browser_wait_for", "browser_stop_tab", "browser_stop_site"]));

      const waited = await mcpClient.callTool({ name: "browser_wait_for", arguments: { access: true, tab: "kb", time: 5 } });
      expect(waited.isError).toBeFalsy();
      expect((waited.content as Array<{ text?: string }>)[0]?.text).toContain("Top Secret Roadmap");

      const stopped = await mcpClient.callTool({ name: "browser_stop_tab", arguments: { tab: "kb" } });
      expect(stopped.isError).toBeFalsy();
      expect((stopped.content as Array<{ text?: string }>)[0]?.text).toContain("Stopped interacting with tab=kb");
    } finally {
      await mcpClient.close();
      await server.close();
    }
  });
});
