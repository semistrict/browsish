import { formatTabShareId } from "@loopin/protocol";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAppHandler } from "../src/index";
import { createTestBouncerIdentity, signInExtension } from "./bouncer-identity";

function mcpPost(token: string | null, body: unknown): Request<unknown, IncomingRequestCfProperties> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Request("http://127.0.0.1:8787/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  }) as Request<unknown, IncomingRequestCfProperties>;
}

describe("loopin MCP server & per-user UserDO", () => {
  it("serves RFC 9728 metadata, rejects unauthenticated MCP calls, and removes REST endpoints", async () => {
    const { mockFetch } = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: mockFetch });
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

    const homeRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/`),
      env,
      ctx,
    );
    expect(homeRes.status).toBe(200);
    expect(homeRes.headers.get("Content-Type")).toContain("text/html");
    expect(await homeRes.text()).toContain(`${env.BOUNCER_ORIGIN}/mcp`);

    const metaRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/.well-known/oauth-protected-resource`),
      env,
      ctx,
    );
    expect(metaRes.status).toBe(200);
    const meta = (await metaRes.json()) as { resource: string; authorization_servers: string[] };
    expect(meta.resource).toBe(`${env.BOUNCER_ORIGIN}/mcp`);
    expect(meta.authorization_servers).toEqual(["https://bouncer.semistrict.com"]);

    // Unauthenticated /mcp returns 401 + RFC 9728 WWW-Authenticate
    const unauthRes = await handler.fetch!(
      mcpPost(null, { jsonrpc: "2.0", id: 1, method: "tools/list" }),
      env,
      ctx,
    );
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("WWW-Authenticate")).toContain(
      `resource_metadata="${env.BOUNCER_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );

    // REST endpoints are removed
    for (const path of ["/api/commands", "/api/status", "/api/tokens", "/api/tabs"]) {
      const res = await handler.fetch!(new Request(`http://127.0.0.1:8787${path}`), env, ctx);
      expect(res.status).toBe(404);
    }
  });

  it("exposes Playwright-MCP tools over /mcp, isolates per-user DOs, and relays to extension WS", async () => {
    const bouncer = await createTestBouncerIdentity();
    const { signAccessToken, mockFetch } = bouncer;
    const handler = createAppHandler({ fetchImpl: mockFetch });
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

    const aliceSession = await signInExtension(handler, bouncer, "usr_alice_mcp");
    const aliceAccessToken = await signAccessToken("usr_alice_mcp");
    const bobAccessToken = await signAccessToken("usr_bob_mcp");

    // 1. Verify tools/list advertises Playwright-MCP tools
    const listRes = await handler.fetch!(
      mcpPost(aliceAccessToken, { jsonrpc: "2.0", id: 1, method: "tools/list" }),
      env,
      ctx,
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    const toolNames = listJson.result.tools.map((t) => t.name);
    expect(toolNames).toContain("browser_snapshot");
    expect(toolNames).toContain("browser_click");
    expect(toolNames).toContain("browser_type");
    expect(toolNames).toContain("browser_take_screenshot");
    expect(toolNames).toContain("browser_evaluate");
    expect(toolNames).toContain("browser_tabs");

    // 1b. The loopin skill over the Skills Extension (io.modelcontextprotocol/skills)
    const skillsRes = await handler.fetch!(
      mcpPost(aliceAccessToken, { jsonrpc: "2.0", id: 2, method: "skills/list", params: {} }),
      env,
      ctx,
    );
    expect(skillsRes.status).toBe(200);
    const skillsJson = (await skillsRes.json()) as {
      result: { skills: Array<{ uri: string; frontmatter: { name: string } }> };
    };
    expect(skillsJson.result.skills).toEqual([
      expect.objectContaining({ uri: "skill://loopin/SKILL.md", frontmatter: expect.objectContaining({ name: "loopin" }) }),
    ]);

    // 2. Connect Alice's Chrome extension over /ws
    const wsRes = await handler.fetch!(
      new Request(`http://127.0.0.1:8787/ws?session_token=${encodeURIComponent(aliceSession)}&v=0.8.0`, {
        headers: { Upgrade: "websocket" },
      }),
      env,
      ctx,
    );
    expect(wsRes.status).toBe(101);
    const extSocket = wsRes.webSocket!;
    extSocket.accept();

    extSocket.addEventListener("message", (event) => {
      if (typeof event.data !== "string" || event.data === "pong") return;
      const msg = JSON.parse(event.data) as {
        type: string;
        commandId?: string;
        command?: { type: string; ref?: string };
      };
      if (msg.type === "command:dispatch" && msg.commandId) {
        if (msg.command?.type === "browser_take_screenshot" && msg.command.ref) {
          extSocket.send(
            JSON.stringify({
              type: "command:response",
              commandId: msg.commandId,
              ok: true,
              result: {
                type: "screenshot",
                mimeType: "image/png",
                // Echo the ref, so the test sees which element was asked for. It must be real
                // base64: the MCP SDK rejects image content that is not.
                base64: btoa(msg.command.ref),
                note: "The element does not fit in the viewport: the screenshot shows only its visible part.",
              },
            }),
          );
        } else if (msg.command?.type === "browser_snapshot") {
          extSocket.send(
            JSON.stringify({
              type: "command:response",
              commandId: msg.commandId,
              ok: true,
              result: {
                type: "snapshot",
                url: "https://example.com/",
                title: "Example Domain",
                yaml: '- heading "Example Domain" [level=1 ref=e1]\n- link "More information..." [ref=e2]',
              },
            }),
          );
        } else if (msg.command?.type === "browser_evaluate") {
          extSocket.send(
            JSON.stringify({
              type: "command:response",
              commandId: msg.commandId,
              ok: true,
              result: {
                type: "evaluate",
                valueJson: '"Example Domain"',
              },
            }),
          );
        } else if (msg.command?.type === "browser_take_screenshot") {
          extSocket.send(
            JSON.stringify({
              type: "command:response",
              commandId: msg.commandId,
              ok: true,
              result: {
                type: "screenshot",
                mimeType: "image/jpeg",
                base64: "AQID",
              },
            }),
          );
        }
      }
    });

    extSocket.send(
      JSON.stringify({
        type: "tab:attached",
        tab: {
          tabId: 101,
          windowId: 1,
          url: "https://example.com/",
          title: "Example Domain",
          activeTabGranted: true,
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    // 3. Alice calls browser_snapshot via MCP
    const snapRes = await handler.fetch!(
      mcpPost(aliceAccessToken, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "browser_snapshot", arguments: {} },
      }),
      env,
      ctx,
    );
    expect(snapRes.status).toBe(200);
    const snapJson = (await snapRes.json()) as {
      result: { content: Array<{ type: string; text: string }>; isError?: boolean };
    };
    expect(snapJson.result.isError).not.toBe(true);
    expect(snapJson.result.content[0]?.text).toContain("- Page URL: https://example.com/");
    expect(snapJson.result.content[0]?.text).toContain('heading "Example Domain" [level=1 ref=e1]');

    // 4. Alice calls browser_evaluate & browser_take_screenshot via MCP
    const evalRes = await handler.fetch!(
      mcpPost(aliceAccessToken, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "browser_evaluate",
          arguments: { function: "() => document.title" },
        },
      }),
      env,
      ctx,
    );
    const evalJson = (await evalRes.json()) as {
      result: { content: Array<{ type: string; text: string }> };
    };
    expect(evalJson.result.content[0]?.text).toBe('- Result: "Example Domain"');

    const shotRes = await handler.fetch!(
      mcpPost(aliceAccessToken, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "browser_take_screenshot", arguments: {} },
      }),
      env,
      ctx,
    );
    const shotJson = (await shotRes.json()) as {
      result: { content: Array<{ type: string; data: string; mimeType: string }> };
    };
    expect(shotJson.result.content[0]).toEqual({
      type: "image",
      data: "AQID",
      mimeType: "image/jpeg",
    });

    // An element screenshot reaches an extension that reports 0.8.0, ref and all
    const elementShotRes = await handler.fetch!(
      mcpPost(aliceAccessToken, {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "browser_take_screenshot", arguments: { element: "More information link", ref: "e2" } },
      }),
      env,
      ctx,
    );
    const elementShotJson = (await elementShotRes.json()) as {
      result: { content: Array<{ type: string; data?: string; text?: string }> };
    };
    expect(elementShotJson.result.content).toEqual([
      { type: "image", data: btoa("e2"), mimeType: "image/png" },
      { type: "text", text: "- Note: The element does not fit in the viewport: the screenshot shows only its visible part." },
    ]);

    // 5. Bob's per-user DO is completely isolated (sees no connected extension)
    const bobRes = await handler.fetch!(
      mcpPost(bobAccessToken, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "browser_snapshot", arguments: {} },
      }),
      env,
      ctx,
    );
    const bobJson = (await bobRes.json()) as {
      result: { isError: boolean; content: Array<{ type: string; text: string }> };
    };
    expect(bobJson.result.isError).toBe(true);
    expect(bobJson.result.content[0]?.text).toContain("EXTENSION_OFFLINE");

    // 6. Revoking activeTab causes subsequent MCP click to report ACTIVE_TAB_REQUIRED
    extSocket.send(
      JSON.stringify({
        type: "tab:grant_revoked",
        tabId: 101,
        reason: "tab_navigated",
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    const blockedRes = await handler.fetch!(
      mcpPost(aliceAccessToken, {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "browser_click",
          arguments: { element: "More information link", ref: "e2" },
        },
      }),
      env,
      ctx,
    );
    const blockedJson = (await blockedRes.json()) as {
      result: { isError: boolean; content: Array<{ type: string; text: string }> };
    };
    expect(blockedJson.result.isError).toBe(true);
    expect(blockedJson.result.content[0]?.text).toContain("ACTIVE_TAB_REQUIRED");

    extSocket.close(1000, "done");
  });

  it("routes browser commands with zero tabs, requiring an ID only when ambiguous", async () => {
    const sub = "usr_browser_targets";
    const stub = env.USER_DO.getByName(sub);
    const opens: string[] = [];
    const connect = async (name: string, browserId: string, version = "0.11.0") => {
      const response = await stub.fetch("https://user-do/ws", {
        headers: {
          Upgrade: "websocket",
          "x-loopin-user-sub": sub,
          "x-loopin-browser-id": browserId,
          "x-loopin-extension-version": version,
          "x-loopin-extension-version-explicit": "1",
        },
      });
      const ws = response.webSocket!;
      const connected = new Promise<string>((resolve) => {
        ws.addEventListener("message", ({ data }) => {
          const msg = JSON.parse(String(data));
          if (msg.type === "connected") resolve(msg.browserPrefix);
          if (msg.type !== "browser:command") return;
          opens.push(name);
          expect(msg).not.toHaveProperty("tabId");
          ws.send(JSON.stringify({
            type: "command:error", commandId: msg.commandId, ok: false,
            error: { code: "EXECUTION_FAILED", message: `Reached ${name}` },
          }));
        });
      });
      ws.accept();
      const prefix = await connected;
      if (version === "0.11.0") ws.send(JSON.stringify({ type: "browser:announce", browserName: name }));
      return { ws, prefix };
    };
    const command = { type: "browser_open_tab", url: "https://new.test/" } as const;
    const profile = crypto.randomUUID();
    const first = await connect("Chrome", profile);
    const second = await connect("Loopin", crypto.randomUUID());
    await expect.poll(() => stub.listBrowsers()).toHaveLength(2);
    expect((await stub.executeBrowserCommand(command)).error?.code).toBe("INVALID_COMMAND");
    const unsupported = await stub.executeBrowserCommand({ type: "browser_inventory" }, first.prefix);
    expect(unsupported.error?.code).toBe("UPGRADE_REQUIRED");
    expect(opens).toEqual([]);
    const result = await stub.executeBrowserCommand(command, second.prefix);
    expect(result).toMatchObject({ tabId: null, tabKey: null, error: { message: "Reached Loopin" } });
    expect(opens).toEqual(["Loopin"]);

    // A reconnect can overlap its previous socket. Going encrypted-only must not
    // reveal the older connection or leave a hosted route to the new one.
    const replacement = await connect("New Chrome", profile);
    expect(replacement.prefix).toBe(first.prefix);
    await expect.poll(() => stub.listBrowsers()).toContainEqual({
      browserPrefix: first.prefix, browserName: "New Chrome",
    });
    replacement.ws.send(JSON.stringify({ type: "tabs:clear_plaintext" }));
    await expect.poll(() => stub.listBrowsers()).toEqual([{ browserPrefix: second.prefix, browserName: "Loopin" }]);
    expect((await stub.executeBrowserCommand(command, first.prefix)).error?.code).toBe("EXTENSION_OFFLINE");
    expect((await stub.executeBrowserCommand(command)).error?.message).toBe("Reached Loopin");
    expect(opens).toEqual(["Loopin", "Loopin"]);
    // Removing access goes to the named browser too, which must be new enough to know the command.
    const revoke = { type: "browser_revoke_site", site: "app.test" } as const;
    expect((await stub.executeBrowserCommand(revoke, second.prefix)).error?.code).toBe("UPGRADE_REQUIRED");
    const current = await connect("Current", crypto.randomUUID(), "0.15.0");
    current.ws.send(JSON.stringify({ type: "browser:announce", browserName: "Current" }));
    await expect.poll(() => stub.listBrowsers()).toHaveLength(2);
    expect((await stub.executeBrowserCommand(revoke)).error?.code).toBe("INVALID_COMMAND");
    expect((await stub.executeBrowserCommand(revoke, current.prefix)).error?.message).toBe("Reached Current");
    current.ws.close(1000, "done");
    const older = await connect("Legacy", crypto.randomUUID(), "0.10.0");
    expect((await stub.executeBrowserCommand(command, older.prefix)).error?.code).toBe("UPGRADE_REQUIRED");
    for (const browser of [first, second, replacement, older]) browser.ws.close(1000, "done");
  });

  it.each([
    { type: "browser_close_tab", reason: "tab_closed", result: { type: "tab_closed", shareId: "k3" } },
    {
      type: "browser_unshare_tab",
      reason: "agent_revoked",
      result: {
        type: "access_revoked", removedGrants: [], unsharedTabs: ["k3"], remaining: { savedGrants: [], sharedTabs: [] },
      },
    },
  ] as const)("runs $type on a paused tab without moving the agent's selection", async ({ type, reason, result }) => {
    const sub = `usr_${type}`;
    const stub = env.USER_DO.getByName(sub);
    const connect = async (version: string) => {
      const response = await stub.fetch("https://user-do/ws", {
        headers: {
          Upgrade: "websocket",
          "x-loopin-user-sub": sub,
          "x-loopin-browser-id": crypto.randomUUID(),
          "x-loopin-extension-version": version,
          "x-loopin-extension-version-explicit": "1",
        },
      });
      const ws = response.webSocket!;
      const connected = new Promise<string>((resolve) => {
        ws.addEventListener("message", ({ data }) => {
          const msg = JSON.parse(String(data));
          if (msg.type === "connected") resolve(msg.browserPrefix);
          if (msg.type !== "command:dispatch") return;
          ws.send(JSON.stringify({ type: "tab:detached", tabId: msg.tabId, reason }));
          ws.send(JSON.stringify({
            type: "command:response", commandId: msg.commandId, ok: true, result,
          }));
        });
      });
      ws.accept();
      const prefix = await connected;
      for (const [tabId, activeTabGranted] of [[1, true], [2, true], [3, false]] as const) {
        ws.send(JSON.stringify({ type: "tab:attached", tab: { tabId, activeTabGranted, url: `https://${tabId}.test/` } }));
      }
      return { ws, prefix };
    };
    const command = { type };

    const current = await connect("0.15.0");
    await expect.poll(async () => (await stub.listTabs()).length).toBe(3);
    const second = (await stub.listTabs()).find((tab) => tab.tabId === 2)!;
    await stub.selectTab(sub, (await stub.listTabs()).findIndex((tab) => tab.tabId === 2));
    const closed = await stub.executeCommand({ tabKey: `${current.prefix}3`, command });
    expect(closed).toMatchObject({ status: "completed", tabId: 3, result });
    expect((await stub.getStatus(sub)).currentTabKey).toBe(second.tabKey);

    const older = await connect("0.14.0");
    await expect.poll(async () => (await stub.listTabs()).length).toBe(5);
    expect((await stub.executeCommand({ tabKey: `${older.prefix}3`, command })).error?.code).toBe("UPGRADE_REQUIRED");
    // An option it would drop is refused before the click, not after.
    const click = { type: "browser_click", element: "Pay", ref: "e1", text: "Paid" } as const;
    expect((await stub.executeCommand({ tabKey: `${older.prefix}1`, command: click })).error).toMatchObject({
      code: "UPGRADE_REQUIRED", message: expect.stringContaining("v0.16.0"),
    });
    for (const { ws } of [current, older]) ws.close(1000, "done");
  });

  it("supports multiple shared tabs across multiple browsers even with colliding numeric tabIds", async () => {
    const bouncer = await createTestBouncerIdentity();
    const { signAccessToken, mockFetch } = bouncer;
    const handler = createAppHandler({ fetchImpl: mockFetch });
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

    const userSub = "usr_multibrowser";
    const session = await signInExtension(handler, bouncer, userSub);
    const accessToken = await signAccessToken(userSub);

    const connectBrowser = async (
      browserName: string,
      title: string,
      url: string,
      browserId: string,
    ): Promise<{ sock: WebSocket; browserPrefix: string }> => {
      const wsRes = await handler.fetch!(
        new Request(
          `http://127.0.0.1:8787/ws?session_token=${encodeURIComponent(session)}&browser=${browserId}`,
          { headers: { Upgrade: "websocket" } },
        ),
        env,
        ctx,
      );
      expect(wsRes.status).toBe(101);
      const sock = wsRes.webSocket!;
      let resolvePrefix!: (prefix: string) => void;
      const prefixPromise = new Promise<string>((resolve) => {
        resolvePrefix = resolve;
      });
      sock.accept();
      sock.addEventListener("message", (event) => {
        if (typeof event.data !== "string" || event.data === "pong") return;
        const msg = JSON.parse(event.data) as {
          type: string;
          browserPrefix?: string;
          commandId?: string;
          command?: { type: string };
        };
        if (msg.type === "connected" && msg.browserPrefix) {
          resolvePrefix(msg.browserPrefix);
        }
        if (msg.type === "command:dispatch" && msg.commandId && msg.command?.type === "browser_snapshot") {
          sock.send(
            JSON.stringify({
              type: "command:response",
              commandId: msg.commandId,
              ok: true,
              result: {
                type: "snapshot",
                url,
                title,
                yaml: `- heading "${title}" [ref=e1]`,
              },
            }),
          );
        }
      });
      // Both browsers deliberately share numeric tabId 101!
      sock.send(
        JSON.stringify({
          type: "tab:attached",
          tab: {
            tabId: 101,
            browserName,
            windowId: 1,
            url,
            title,
            activeTabGranted: true,
          },
        }),
      );
      return { sock, browserPrefix: await prefixPromise };
    };

    const chromeBrowserId = crypto.randomUUID();
    const chrome = await connectBrowser(
      "Chrome",
      "Flamingo",
      "https://flamingo.semistrict.com/",
      chromeBrowserId,
    );
    await new Promise((r) => setTimeout(r, 20));
    const brave = await connectBrowser(
      "Brave",
      "Hacker News",
      "https://news.ycombinator.com/",
      crypto.randomUUID(),
    );
    await new Promise((r) => setTimeout(r, 20));

    // Each browser gets its own one-symbol prefix, so tab 101 ("35") yields distinct short IDs.
    expect(chrome.browserPrefix).toMatch(/^[0-9a-hjkmnp-tv-z]$/);
    expect(brave.browserPrefix).not.toBe(chrome.browserPrefix);
    const chromeShareId = formatTabShareId(chrome.browserPrefix, 101);
    const braveShareId = formatTabShareId(brave.browserPrefix, 101);
    expect(chromeShareId).toBe(`${chrome.browserPrefix}35`);

    // List tabs shows both browsers' tabs with their share IDs
    const listRes = await handler.fetch!(
      mcpPost(accessToken, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "browser_tabs", arguments: { action: "list" } },
      }),
      env,
      ctx,
    );
    const listJson = (await listRes.json()) as {
      result: { content: Array<{ type: string; text: string }> };
    };
    const listText = listJson.result.content[0]?.text ?? "";
    expect(listText).toContain("Connected browsers: 2");
    expect(listText).toContain(`[Chrome] [Flamingo] (https://flamingo.semistrict.com/) tab=${chromeShareId}`);
    expect(listText).toContain(`[Brave] [Hacker News] (https://news.ycombinator.com/) tab=${braveShareId}`);

    // Select tab index 1 (Brave's tab 101) and verify snapshot routes to Brave
    const selectRes = await handler.fetch!(
      mcpPost(accessToken, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "browser_tabs", arguments: { action: "select", index: 1 } },
      }),
      env,
      ctx,
    );
    const selectJson = (await selectRes.json()) as {
      result: { content: Array<{ type: string; text: string }> };
    };
    const selectText = selectJson.result.content[0]?.text ?? "";
    expect(selectText).toContain("- Page Title: Hacker News");
    expect(selectText).toContain("- 1: (current) [Brave] [Hacker News]");

    // Subsequent browser_snapshot stays on Brave's tab
    const snapRes = await handler.fetch!(
      mcpPost(accessToken, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "browser_snapshot", arguments: {} },
      }),
      env,
      ctx,
    );
    const snapJson = (await snapRes.json()) as {
      result: { content: Array<{ type: string; text: string }> };
    };
    expect(snapJson.result.content[0]?.text).toContain("- Page Title: Hacker News");

    // GET /tab/<shareId> returns curl-friendly markdown agent instructions, case-insensitively
    const tabDocRes = await handler.fetch!(
      new Request(`http://127.0.0.1:8787/tab/${chromeShareId.toUpperCase()}`),
      env,
      ctx,
    );
    expect(tabDocRes.status).toBe(200);
    expect(tabDocRes.headers.get("content-type")).toContain("text/markdown");
    const tabDocText = await tabDocRes.text();
    expect(tabDocText).toContain(`loopin snapshot --tab ${chromeShareId}`);
    expect(tabDocText).toContain(`{"tab":"${chromeShareId}"}`);
    expect(tabDocText).toContain(`${env.BOUNCER_ORIGIN}/skill.md`);
    expect(tabDocText).toContain("`saved for <site>`");

    const getInstructions = async (path: string) => {
      const res = await handler.fetch!(new Request(`http://127.0.0.1:8787${path}`), env, ctx);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/markdown");
      return res.text();
    };
    const strictTab = await getInstructions(`/tab/${chromeShareId}?e2ee=1`);
    expect(strictTab).toContain(`node apps/cli/dist/cli.js snapshot --tab ${chromeShareId}`);
    expect(strictTab).toContain(`${env.BOUNCER_ORIGIN}/skill.md?e2ee=1`);
    const guide = await getInstructions("/skill.md");
    const strictGuide = await getInstructions("/skill.md?e2ee=1");
    for (const text of [tabDocText, strictTab, guide, strictGuide]) {
      expect(text).toContain("Encrypted CLI only");
      expect(text).toContain("loopin mcp");
      expect(text).toContain("npx -y @semistrict/loopin login");
      expect(text).toContain("git clone https://github.com/semistrict/browsish");
      expect(text).toContain("pnpm install --frozen-lockfile");
      expect(text).toContain("pnpm --filter @semistrict/loopin build");
      expect(text).toContain("node apps/cli/dist/cli.js login");
    }
    for (const text of [guide, strictGuide]) {
      expect(text).toContain("Moving within a site keeps access");
      expect(text).toContain("Stop");
      expect(text).toContain("ACTIVE_TAB_REQUIRED");
    }
    for (const text of [tabDocText, guide]) {
      expect(text.indexOf("loopin mcp")).toBeLessThan(text.indexOf("Hosted MCP backup"));
      expect(text).toContain("Only if the CLI cannot run and the user explicitly opts in");
      expect(text).toContain("turn off **Encrypted CLI only**");
      expect(text).toContain(`${env.BOUNCER_ORIGIN}/mcp`);
      expect(text).toContain("E2EE_REQUIRED");
    }
    for (const text of [strictTab, strictGuide]) {
      expect(text).not.toMatch(/hosted MCP|mcporter|\/mcp/i);
    }

    for (const invalid of ["not-a-valid-id", "01m93gnm95f0ervcmmmmpcmnh4"]) {
      const invalidTabDocRes = await handler.fetch!(
        new Request(`http://127.0.0.1:8787/tab/${invalid}`),
        env,
        ctx,
      );
      expect(invalidTabDocRes.status).toBe(404);
    }

    // Passing a share ID to browser_snapshot targets and selects that exact browser's tab
    const snapshotTitleFor = async (tab: string, id: number) => {
      const res = await handler.fetch!(
        mcpPost(accessToken, {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "browser_snapshot", arguments: { tab } },
        }),
        env,
        ctx,
      );
      const json = (await res.json()) as {
        result: { content: Array<{ type: string; text: string }> };
      };
      return json.result.content[0]?.text ?? "";
    };
    expect(await snapshotTitleFor(chromeShareId, 4)).toContain("- Page Title: Flamingo");
    expect(await snapshotTitleFor(braveShareId, 5)).toContain("- Page Title: Hacker News");

    // Reconnecting with the same browser ID keeps the same prefix, so links survive reconnects
    chrome.sock.close(1000, "reconnect");
    await new Promise((r) => setTimeout(r, 20));
    const chromeAgain = await connectBrowser(
      "Chrome",
      "Flamingo",
      "https://flamingo.semistrict.com/",
      chromeBrowserId,
    );
    expect(chromeAgain.browserPrefix).toBe(chrome.browserPrefix);
    await new Promise((r) => setTimeout(r, 20));
    expect(await snapshotTitleFor(chromeShareId, 6)).toContain("- Page Title: Flamingo");

    chromeAgain.sock.close(1000, "done");
    brave.sock.close(1000, "done");
  });

  it("records recent detach reasons so browser_tabs explains why a shared tab disappeared", async () => {
    const bouncer = await createTestBouncerIdentity();
    const { signAccessToken, mockFetch } = bouncer;
    const handler = createAppHandler({ fetchImpl: mockFetch });
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

    const userSub = "usr_detach_reason";
    const session = await signInExtension(handler, bouncer, userSub);
    const accessToken = await signAccessToken(userSub);

    const wsRes = await handler.fetch!(
      new Request(`http://127.0.0.1:8787/ws?session_token=${encodeURIComponent(session)}&v=0.9.0`, {
        headers: { Upgrade: "websocket" },
      }),
      env,
      ctx,
    );
    expect(wsRes.status).toBe(101);
    const sock = wsRes.webSocket!;
    sock.accept();

    sock.send(
      JSON.stringify({
        type: "tab:detached",
        tabId: 42,
        reason: "extension_reloaded",
        browserName: "Chrome",
        url: "https://console.cloud.google.com/support/createcase/v2",
        title: "Create case",
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    const listTabs = async (id: number) => {
      const res = await handler.fetch!(
        mcpPost(accessToken, {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "browser_tabs", arguments: { action: "list" } },
        }),
        env,
        ctx,
      );
      const json = (await res.json()) as { result: { content: Array<{ type: string; text: string }> } };
      return json.result.content[0]?.text ?? "";
    };

    const emptyWithReason = await listTabs(1);
    expect(emptyWithReason).toContain("Connected browsers: 1");
    expect(emptyWithReason).toContain("### No tabs shared");
    expect(emptyWithReason).toContain("### Recently unshared");
    expect(emptyWithReason).toContain("Create case");
    expect(emptyWithReason).toContain("extension reloaded or updated");

    // Re-attaching the tab clears its detach notice; E2EE-only clears all plaintext metadata.
    sock.send(
      JSON.stringify({
        type: "tab:attached",
        tab: {
          tabId: 42,
          browserName: "Chrome",
          windowId: 1,
          url: "https://console.cloud.google.com/support/createcase/v2",
          title: "Create case",
          activeTabGranted: true,
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    sock.send(JSON.stringify({ type: "tabs:clear_plaintext" }));
    await new Promise((r) => setTimeout(r, 20));

    const afterE2ee = await listTabs(2);
    expect(afterE2ee).not.toContain("### Recently unshared");
    expect(afterE2ee).not.toContain("Create case");

    sock.close(1000, "done");
  });

  it("marks a paused tab active again when browser_navigate returns a snapshot", async () => {
    const bouncer = await createTestBouncerIdentity();
    const { mockFetch } = bouncer;
    const handler = createAppHandler({ fetchImpl: mockFetch });
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const userSub = "usr_nav_recover";
    const session = await signInExtension(handler, bouncer, userSub);

    const wsRes = await handler.fetch!(
      new Request(
        `http://127.0.0.1:8787/ws?session_token=${encodeURIComponent(session)}&browser=${crypto.randomUUID()}`,
        { headers: { Upgrade: "websocket" } },
      ),
      env,
      ctx,
    );
    const sock = wsRes.webSocket!;
    sock.accept();
    sock.addEventListener("message", (event) => {
      if (typeof event.data !== "string" || event.data === "pong") return;
      const msg = JSON.parse(event.data) as {
        type: string;
        commandId?: string;
        command?: { type: string };
      };
      if (msg.type === "command:dispatch" && msg.commandId) {
        sock.send(
          JSON.stringify({
            type: "command:response",
            commandId: msg.commandId,
            ok: true,
            result: {
              type: "snapshot",
              url: "https://granted.example.com/home",
              title: "Granted Home",
              yaml: '- heading "Home" [ref=e1]',
              grant: "saved",
            },
          }),
        );
      }
    });

    sock.send(
      JSON.stringify({
        type: "tab:attached",
        tab: {
          tabId: 55,
          browserName: "Chrome",
          windowId: 1,
          url: "https://other.example.com/",
          title: "Paused",
          activeTabGranted: false,
        },
      }),
    );

    const stub = env.USER_DO.getByName(userSub);
    await expect.poll(async () => (await stub.listTabs())[0]?.activeTabGranted).toBe(false);

    const nav = await stub.executeCommand({
      command: { type: "browser_navigate", url: "https://granted.example.com/home" },
    });
    expect(nav.status).toBe("completed");
    expect((await stub.listTabs())[0]).toMatchObject({ activeTabGranted: true, grant: "saved" });

    // Subsequent snapshot must succeed instead of failing with ACTIVE_TAB_REQUIRED.
    const snap = await stub.executeCommand({ command: { type: "browser_snapshot" } });
    expect(snap.status).toBe("completed");

    // The browser announces the tab again when its access changes, and says when it ends.
    const announce = (grant?: string) => sock.send(JSON.stringify({
      type: "tab:attached",
      tab: { tabId: 55, url: "https://granted.example.com/home", title: "Granted Home", activeTabGranted: true, grant },
    }));
    announce("temporary");
    await expect.poll(async () => (await stub.listTabs())[0]?.grant).toBe("temporary");
    sock.send(JSON.stringify({ type: "tab:grant_revoked", tabId: 55 }));
    await expect.poll(async () => (await stub.listTabs())[0]?.activeTabGranted).toBe(false);
    expect((await stub.listTabs())[0]?.grant).toBeUndefined();
    sock.close(1000, "done");
  });

  it("wakes hosted browser_wait_for(access=true) via push events when access is granted or the tab detaches", async () => {
    const bouncer = await createTestBouncerIdentity();
    const { mockFetch } = bouncer;
    const handler = createAppHandler({ fetchImpl: mockFetch });
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const userSub = "usr_wait_access_hosted";
    const session = await signInExtension(handler, bouncer, userSub);

    const wsRes = await handler.fetch!(
      new Request(
        `http://127.0.0.1:8787/ws?session_token=${encodeURIComponent(session)}&browser=${crypto.randomUUID()}`,
        { headers: { Upgrade: "websocket" } },
      ),
      env,
      ctx,
    );
    const sock = wsRes.webSocket!;
    sock.accept();
    sock.addEventListener("message", (event) => {
      if (typeof event.data !== "string" || event.data === "pong") return;
      const msg = JSON.parse(event.data) as { type: string; commandId?: string };
      if (msg.type === "command:dispatch" && msg.commandId) {
        sock.send(
          JSON.stringify({
            type: "command:response",
            commandId: msg.commandId,
            ok: true,
            result: {
              type: "snapshot",
              url: "https://github.com/settings/billing",
              title: "Billing",
              yaml: '- heading "Billing" [ref=e1]',
              grant: "saved",
            },
          }),
        );
      }
    });

    sock.send(
      JSON.stringify({
        type: "tab:attached",
        tab: { tabId: 77, browserName: "Chrome", url: "https://github.com/settings/billing", activeTabGranted: false },
      }),
    );

    const stub = env.USER_DO.getByName(userSub);
    await expect.poll(async () => (await stub.listTabs())[0]?.activeTabGranted).toBe(false);

    // Timeout=0 returns COMMAND_TIMEOUT immediately while paused.
    const immediateTimeout = await stub.executeCommand({
      command: { type: "browser_wait_for", access: true, time: 0 },
    });
    expect(immediateTimeout.status).toBe("failed");
    expect(immediateTimeout.error?.code).toBe("COMMAND_TIMEOUT");

    // Push wakeup when the user grants access -> automatically captures and returns snapshot.
    const waiting = stub.executeCommand({
      command: { type: "browser_wait_for", access: true, time: 10 },
    });
    await new Promise((r) => setTimeout(r, 30));
    sock.send(
      JSON.stringify({
        type: "tab:attached",
        tab: {
          tabId: 77,
          browserName: "Chrome",
          url: "https://github.com/settings/billing",
          title: "Billing",
          activeTabGranted: true,
          grant: "saved",
        },
      }),
    );
    const granted = await waiting;
    expect(granted.status).toBe("completed");
    expect(granted.result).toMatchObject({
      type: "snapshot",
      url: "https://github.com/settings/billing",
      grant: "saved",
      note: "Access granted.",
    });

    // Push wakeup with TAB_NOT_FOUND when tab detaches while waiting.
    sock.send(JSON.stringify({ type: "tab:grant_revoked", tabId: 77 }));
    await expect.poll(async () => (await stub.listTabs())[0]?.activeTabGranted).toBe(false);
    const waitingDetach = stub.executeCommand({
      command: { type: "browser_wait_for", access: true, time: 10 },
    });
    await new Promise((r) => setTimeout(r, 30));
    sock.send(JSON.stringify({ type: "tab:detached", tabId: 77, reason: "tab_closed" }));
    const detached = await waitingDetach;
    expect(detached.status).toBe("failed");
    expect(detached.error?.code).toBe("TAB_NOT_FOUND");

    sock.close(1000, "done");
  });
});
