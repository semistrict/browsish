import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli";
import { LoopinRelayClient } from "../src/client";
import { createMemoryConfigStore, type CliDeviceSession } from "../src/config";

const ORIGIN = "https://loopin.example.test";
const ISSUER = "https://bouncer.example.test";
const BROWSISH_ORIGIN = "https://browsish.example.test";

function makeDelegatedSession(): CliDeviceSession {
  return {
    kind: "device",
    user: {
      sub: "usr_alice",
      role: "member",
      roles: ["member"],
      permissions: [],
      appRole: "member",
      isAdmin: false,
      waitlisted: false,
      act: null,
    },
    accessToken: "bat_loopin_live",
    refreshToken: "brt_loopin_live",
    expiresAt: Date.now() + 3_600_000,
    deviceCert: "mock.cli.cert",
    deviceId: "dev_cli_1",
    deviceCertExp: Math.floor(Date.now() / 1000) + 86_400,
    fingerprint: "1111-2222-3333-4444-5555",
    delegatedResources: [BROWSISH_ORIGIN],
  };
}

describe("Native Browsish browser access in loopin CLI", () => {
  afterEach(() => void vi.useRealTimers());

  it("lists Browsish (sleeping -> running), wakes on open, lists all tabs, and drives specific tabs", async () => {
    let running = false;
    let tabs = [
      { tab_id: 1, title: "Dashboard", url: "https://app.example.com/dashboard", is_loading: false },
      { tab_id: 2, title: "Settings", url: "https://app.example.com/settings", is_loading: false },
    ];
    let activeTabId = 1;
    let nextTabId = 3;
    /** What the page shows each time it is asked, the last one from then on. */
    let readings: string[] = [];
    let clickLeadsTo: { url: string; title: string } | null = null;
    const mcpCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
    let exchangeCalls = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);

      if (parsed.origin === ORIGIN && parsed.pathname === "/relay/peers") {
        return Response.json({ peers: [] });
      }

      if (parsed.origin === ISSUER && parsed.pathname === "/oauth/token") {
        exchangeCalls++;
        const form = new URLSearchParams(String(init?.body ?? ""));
        expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:token-exchange");
        expect(form.get("resource")).toBe(`${BROWSISH_ORIGIN}/mcp`);
        return Response.json({
          access_token: "bat_browsish_mcp_live",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "Bearer",
          expires_in: 3600,
          scope: "openid",
        });
      }

      if (parsed.origin === BROWSISH_ORIGIN && parsed.pathname === "/mcp") {
        const auth = new Headers(init?.headers).get("Authorization");
        expect(auth).toBe("Bearer bat_browsish_mcp_live");
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id: number;
          params: { name: string; arguments?: Record<string, unknown> };
        };
        const name = req.params.name;
        const args = req.params.arguments ?? {};
        mcpCalls.push({ name, arguments: args });

        const ok = (content: unknown) =>
          Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content:
                Array.isArray(content)
                  ? content
                  : [{ type: "text", text: typeof content === "string" ? content : JSON.stringify(content) }],
            },
          });

        if (name === "browsish_get_browser") {
          if (args.wake) running = true;
          return ok({
            browser: {
              slug: "primary",
              instanceId: "inst-abc",
              label: "Primary",
              running,
            },
            idleMs: running ? 5000 : null,
            tabs: running ? tabs : [],
            activeTabId: running ? activeTabId : 0,
          });
        }

        if (name === "browser_tabs") {
          if (args.action === "new") {
            const id = nextTabId++;
            tabs = [...tabs, { tab_id: id, title: "New Tab", url: "about:blank", is_loading: false }];
            activeTabId = id;
            return ok(`Opened tab ${id}`);
          }
          if (args.action === "select" && typeof args.index === "number") {
            const target = tabs[args.index];
            if (target) activeTabId = target.tab_id;
            return ok(`Selected tab ${args.index}`);
          }
          return ok(
            "### Result\n" +
              tabs.map((t, i) => `- ${i}:${t.tab_id === activeTabId ? " (current)" : ""} [${t.title}](${t.url})`).join("\n"),
          );
        }

        if (name === "browser_navigate") {
          const targetUrl = String(args.url ?? "");
          tabs = tabs.map((t) =>
            t.tab_id === activeTabId ? { ...t, url: targetUrl, title: "Example Domain" } : t,
          );
          return ok("```yaml\n- heading \"Example Domain\" [ref=e1]\n```");
        }

        if (name === "browser_snapshot") {
          const cur = tabs.find((t) => t.tab_id === activeTabId);
          return ok(
            `### Page\n- Page URL: ${cur?.url}\n\`\`\`yaml\n- heading "${cur?.title}" [ref=e1]\n- button "Save" [ref=e2]\n\`\`\``,
          );
        }

        if (name === "browser_click") {
          tabs = tabs.map((t) => (t.tab_id === activeTabId ? { ...t, ...clickLeadsTo } : t));
          return ok(`Clicked ${String(args.ref)}`);
        }

        if (name === "browser_evaluate") {
          const reading = readings.length > 1 ? readings.shift() : readings[0];
          if (reading === "switched") activeTabId = 1;
          if (reading === "closed") {
            tabs = tabs.filter((t) => t.tab_id !== activeTabId);
            activeTabId = 3;
          }
          if (reading === "unreachable") return new Response("bad gateway", { status: 502 });
          if (reading === "replaced") {
            const content = [{ type: "text", text: "Error: Execution context was destroyed" }];
            return Response.json({ jsonrpc: "2.0", id: req.id, result: { content, isError: true } });
          }
          const cur = tabs.find((t) => t.tab_id === activeTabId);
          const evaluate = new Function("document", "location", `return (${String(args.function)})();`);
          const value = evaluate({ title: cur?.title, body: { innerText: reading ?? "" } }, { href: cur?.url });
          return ok(`### Result\n${JSON.stringify(value)}\n`);
        }

        if (name === "browser_take_screenshot") {
          return ok([{ type: "image", data: Buffer.from("pngbytes").toString("base64"), mimeType: "image/png" }]);
        }

        return Response.json({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: `Unknown ${name}` } });
      }

      return new Response("Not found", { status: 404 });
    };

    const store = createMemoryConfigStore({
      origin: ORIGIN,
      issuer: ISSUER,
      browsishUrl: BROWSISH_ORIGIN,
      session: makeDelegatedSession(),
    });

    // 1. Sleeping Browsish still appears in `loopin browsers`.
    const browsersOut: string[] = [];
    expect(
      await runCli(["browsers"], {
        store,
        fetchImpl: mockFetch,
        io: { stdout: (s) => browsersOut.push(s), stderr: () => {} },
      }),
    ).toBe(0);
    expect(browsersOut.join("\n")).toContain("b");
    expect(browsersOut.join("\n")).toContain("Browsish (sleeping)");
    expect(exchangeCalls).toBe(1);

    // 2. `loopin open https://example.com --browser b` wakes Browsish, opens tab b3, and selects it.
    const openOut: string[] = [];
    expect(
      await runCli(["open", "https://example.com", "--browser", "b"], {
        store,
        fetchImpl: mockFetch,
        io: { stdout: (s) => openOut.push(s), stderr: () => {} },
      }),
    ).toBe(0);
    expect(running).toBe(true);
    expect(openOut.join("\n")).toContain("b3");
    expect(store.load().currentTab).toMatchObject({ browserPrefix: "b", tabId: 3, shareId: "b3" });

    // 3. `loopin tabs` lists ALL 3 Browsish tabs.
    const tabsOut: string[] = [];
    expect(
      await runCli(["tabs"], {
        store,
        fetchImpl: mockFetch,
        io: { stdout: (s) => tabsOut.push(s), stderr: () => {} },
      }),
    ).toBe(0);
    const tabsText = tabsOut.join("\n");
    expect(tabsText).toContain("b1");
    expect(tabsText).toContain("b2");
    expect(tabsText).toContain("b3");
    expect(tabsText).toContain("Dashboard");
    expect(tabsText).toContain("Settings");

    // 4. `loopin snapshot --tab b2` selects index 1 (Settings) and returns its YAML.
    const snapOut: string[] = [];
    expect(
      await runCli(["snapshot", "--tab", "b2"], {
        store,
        fetchImpl: mockFetch,
        io: { stdout: (s) => snapOut.push(s), stderr: () => {} },
      }),
    ).toBe(0);
    expect(snapOut.join("\n")).toContain('heading "Settings" [ref=e1]');
    expect(activeTabId).toBe(2);

    // Browsish does not know which tabs an agent opened, so it closes none of them.
    const closeErr: string[] = [];
    expect(
      await runCli(["close", "b3"], {
        store,
        fetchImpl: mockFetch,
        io: { stdout: () => {}, stderr: (s) => closeErr.push(s) },
      }),
    ).toBe(1);
    expect(closeErr.join("\n")).toContain("TAB_NOT_OWNED");
    expect(tabs.map((t) => t.tab_id)).toContain(3);

    // 5. `loopin click e2 --element "Save"` and `loopin eval` run against selected tab b2.
    const clickOut: string[] = [];
    expect(
      await runCli(["click", "e2", "--element", "Save"], {
        store,
        fetchImpl: mockFetch,
        io: { stdout: (s) => clickOut.push(s), stderr: () => {} },
      }),
    ).toBe(0);
    expect(clickOut.join("\n")).toContain("Clicked e2");

    // With a text to wait for, the click reports the page it led to, or says what went wrong.
    const before = tabs;
    vi.useFakeTimers().setTimerTickMode("nextTimerAsync");
    const clickAndWait = async (shown: string[], ...flags: string[]) => {
      readings = shown;
      const out: string[] = [];
      const code = await runCli(["click", "e2", "--json", ...flags], {
        store,
        fetchImpl: mockFetch,
        io: { stdout: (s) => out.push(s), stderr: (s) => out.push(s) },
      });
      return { code, outcome: JSON.parse(out.join("\n")) as unknown };
    };
    // An untitled page must not be given the title of the one before it.
    clickLeadsTo = { url: "https://example.com/saved", title: "" };
    expect(
      await clickAndWait(["replaced", "Saving", "Saving, Saved", "Saved"], "--text", "Saved", "--text-gone", "Saving"),
    ).toMatchObject({ code: 0, outcome: { ok: true, result: { ...clickLeadsTo, textMatched: true } } });
    // Both have to hold at once, and still after the page was captured.
    for (const shown of [["Saved", "Saving"], ["Saved", "Save failed"], ["Saving, Saved"]]) {
      expect(await clickAndWait(shown, "--text", "Saved", "--text-gone", "Saving", "--time", "1")).toMatchObject({
        code: 0,
        outcome: { ok: true, result: { textMatched: false, note: expect.stringContaining("Waited 1s without success for text to") } },
      });
    }
    expect(await clickAndWait(["", "Saving", "Saving", "Done"], "--text-gone", "Saving")).toMatchObject({
      outcome: { ok: true, result: { textMatched: true } },
    });
    expect(readings).toEqual(["Done"]);
    // Another session may work on another tab meanwhile, whose page is not the one to report.
    for (const [shown, reason] of [
      [["unreachable"], "HTTP 502"],
      [["replaced"], "context was destroyed"],
      [["Saving", "switched", "Saved"], "switched to another tab.*--tab b2"],
      [["Saving", "switched", "Saving"], "switched to another tab"],
      [["Saving", "closed", "Saved"], "switched to another tab"],
    ] as const) {
      tabs = before;
      expect(await clickAndWait([...shown], "--tab", "b2", "--text", "Saved", "--time", "1")).toMatchObject({
        code: 1,
        outcome: { ok: false, error: { message: expect.stringMatching(new RegExp(`do not repeat it.*${reason}`)) } },
      });
    }
    vi.useRealTimers();
    tabs = before;
    activeTabId = 2;
    clickLeadsTo = null;
    readings = [];

    const evalOut: string[] = [];
    expect(
      await runCli(["eval", "() => document.title"], {
        store,
        fetchImpl: mockFetch,
        io: { stdout: (s) => evalOut.push(s), stderr: () => {} },
      }),
    ).toBe(0);
    expect(evalOut.join("\n")).toContain("Settings");

    // 6. Inventory reports permanent permissions and all 3 tabs.
    const client = new LoopinRelayClient({
      store,
      origin: ORIGIN,
      issuer: ISSUER,
      browsishUrl: BROWSISH_ORIGIN,
      fetchImpl: mockFetch,
    });
    const inv = await client.inventory("b");
    expect(inv.browsers).toHaveLength(1);
    const browsishInv = inv.browsers[0];
    expect(browsishInv?.ok).toBe(true);
    if (browsishInv?.ok) {
      expect(browsishInv.siteAccess).toBe("permanent");
      expect(browsishInv.openTabs.map((t) => ("shareId" in t ? t.shareId : null))).toEqual(["b1", "b2", "b3"]);
    }
    expect(mcpCalls.some((c) => c.name === "browser_tabs" && c.arguments.action === "select" && c.arguments.index === 1)).toBe(true);

    // 7. `loopin browsish status` and `loopin browsish wake` forward through the shared Browsish MCP bridge.
    const browsishStatusOut: string[] = [];
    expect(
      await runCli(["browsish", "status"], {
        store,
        fetchImpl: mockFetch,
        io: { stdout: (s) => browsishStatusOut.push(s), stderr: () => {} },
      }),
    ).toBe(0);
    expect(browsishStatusOut.join("\n")).toContain("inst-abc");
  });
});
