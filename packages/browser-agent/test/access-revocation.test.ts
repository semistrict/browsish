import { BrowserCommandSchema, TabCommandSchema, type EncryptedRpcResponse } from "@loopin/protocol";
import { describe, expect, it, vi } from "vitest";
import type { TabSharingModel } from "../src/platform";
import { setupCommands } from "./command-harness";

const SAVED = "*://app.example.com";
const OTHER = "*://other.test";

/** Tabs 1 and 2 are on a site with a saved grant, tab 3 is on another such site, tab 4 has temporary access. */
async function setup(tabSharing: TabSharingModel = "chosen") {
  const parts = await setupCommands(tabSharing);
  const { browser, sharedTabs, run } = parts;
  browser.grantedOrigins.add(SAVED).add(OTHER);
  const urls = ["https://app.example.com/a", "http://app.example.com/b", "https://other.test/", "https://temporary.test/"];
  for (const [index, url] of urls.entries()) {
    browser.openTab(index + 1, url);
    await sharedTabs.attach(await browser.platform.tabs.get(index + 1));
  }
  return {
    ...parts,
    grants: () => browser.platform.tabs.grantedOrigins!(),
    revoke: (site: string, agent?: string) =>
      run({ type: "browser:command", command: { type: "browser_revoke_site", site }, agent }),
    unshare: (tabId: number, agent?: string) =>
      run({ type: "tab:command", tabId, agent, command: { type: "browser_unshare_tab" } }),
    snapshot: (tabId: number, agent?: string) =>
      run({ type: "tab:command", tabId, agent, command: { type: "browser_snapshot" } }),
    sharedIds: async () => (await parts.store.read()).attachedTabs.map((tab) => tab.tabId),
    notices: async () => (await parts.store.read()).accessRemovals,
  };
}

type Parts = Awaited<ReturnType<typeof setup>>;

/** Starts a command that waits in the page of `tabId` until released. */
async function waitIn(parts: Parts, tabId: number) {
  let release!: () => void;
  parts.browser.runtime.waitFor = () => new Promise((resolve) => { release = () => resolve({ ok: true }); });
  const waiting: Promise<EncryptedRpcResponse> = parts.run({
    type: "tab:command", tabId, agent: "research", command: { type: "browser_wait_for", text: "Ready" },
  });
  await vi.waitFor(() => expect(parts.browser.callsTo("waitFor")).toHaveLength(1));
  return { waiting, release };
}

const failure = (code: string, message: string) => ({ error: { code, message: expect.stringContaining(message) } });

describe("removing a site's saved grant", () => {
  it("removes the grant and unshares the site's tabs, leaves the rest, and reports what the browser has left", async () => {
    const { browser, revoke, snapshot, grants, sharedIds, notices } = await setup();
    await snapshot(1);

    expect(await revoke("app.example.com", "frontend")).toEqual({
      type: "access_revoked",
      site: "app.example.com",
      removedGrants: [`${SAVED}/*`],
      unsharedTabs: ["k1", "k2"],
      remaining: { savedGrants: [`${OTHER}/*`], sharedTabs: ["k3", "k4"] },
    });
    expect(await grants()).toEqual([`${OTHER}/*`]);
    expect(await sharedIds()).toEqual([3, 4]);
    expect([...browser.tabsById.keys()]).toEqual([1, 2, 3, 4]);
    // Every agent has lost it, and the user can see who gave it up: in the page and in the popup.
    expect(await snapshot(1, "research")).toMatchObject({ error: { code: "TAB_NOT_FOUND" } });
    expect(await snapshot(3)).toMatchObject({ type: "tab:command:result" });
    expect(browser.callsTo("destroyOverlay").find(({ tabId }) => tabId === 1)?.args)
      .toEqual(["No longer shared: access removed by frontend"]);
    expect(await notices()).toEqual([{ agent: "frontend", site: "app.example.com", removedAt: expect.any(Number) }]);
  });

  it("takes a full URL, and the www. grant that was saved with the site", async () => {
    const { browser, revoke, grants } = await setup();
    browser.grantedOrigins.add("*://example.org").add("*://www.example.org");
    expect(await revoke("https://www.example.org/some/page?x=1")).toMatchObject({
      type: "access_revoked", removedGrants: ["*://example.org/*", "*://www.example.org/*"], unsharedTabs: [],
    });
    expect(await grants()).toEqual([`${SAVED}/*`, `${OTHER}/*`]);
  });

  it("stops sharing the tabs of a site that has only temporary access", async () => {
    const { revoke, sharedIds } = await setup();
    expect(await revoke("temporary.test")).toMatchObject({ removedGrants: [], unsharedTabs: ["k4"] });
    expect(await sharedIds()).toEqual([1, 2, 3]);
  });

  it("fails when the browser still holds the grant, whatever the removal answered", async () => {
    const { browser, revoke, grants, notices } = await setup();
    browser.fixedGrants.add(SAVED);
    expect(await revoke("app.example.com")).toMatchObject(failure("EXECUTION_FAILED", "still holds a saved grant"));
    vi.spyOn(browser.platform.tabs, "removeGrantedOrigins").mockResolvedValue(undefined);
    expect(await revoke("app.example.com")).toMatchObject(failure("EXECUTION_FAILED", "still holds a saved grant"));
    expect(await grants()).toContain(`${SAVED}/*`);
    // The notice says only what is true: that tabs were unshared, once.
    expect(await notices()).toEqual([{ removedAt: expect.any(Number) }]);
  });

  it.each(["*://*", "*://*.example.com"])("changes nothing when %s also gives the access", async (wider) => {
    const { browser, revoke, grants, sharedIds, notices } = await setup();
    browser.grantedOrigins.add(wider);
    const before = await grants();
    expect(await revoke("app.example.com")).toMatchObject(failure("EXECUTION_FAILED", "Nothing was changed"));
    expect(await grants()).toEqual(before);
    expect(await sharedIds()).toEqual([1, 2, 3, 4]);
    expect(await notices()).toEqual([]);
  });

  it.each(["*.example.com", "file:///etc/hosts", "two words", "*"])("refuses %s, which is not one website", async (site) => {
    const { revoke, grants, sharedIds } = await setup();
    expect(await revoke(site)).toMatchObject(failure("EXECUTION_FAILED", "not a single website"));
    expect(await grants()).toHaveLength(2);
    expect(await sharedIds()).toHaveLength(4);
  });

  it("also unshares a tab that another agent is just opening on the site", async () => {
    const { run, revoke, sharedIds } = await setup();
    const open = { type: "browser_open_tab", url: "https://temporary.test/new" } as const;
    const [, revoked] = await Promise.all([
      run({ type: "browser:command", command: open, agent: "research" }), revoke("temporary.test"),
    ]);
    expect(revoked).toMatchObject({ type: "access_revoked", unsharedTabs: ["k4", "k5"] });
    expect(await sharedIds()).toEqual([1, 2, 3]);
  });

  it("also removes a grant that the user gives while it runs, by answering an earlier prompt", async () => {
    const { browser, run, revoke, grants } = await setup();
    await run({ type: "browser:command", command: { type: "browser_open_tab", url: "https://new.test/" } });
    await vi.waitFor(() => expect(browser.siteRequests.has(5)).toBe(true));
    vi.spyOn(browser.platform.tabs, "cancelSiteAccessRequest").mockImplementation(async () => {
      browser.grantedOrigins.add("*://new.test");
    });
    expect(await revoke("new.test")).toMatchObject({ removedGrants: ["*://new.test/*"], unsharedTabs: ["k5"] });
    expect(await grants()).toEqual([`${SAVED}/*`, `${OTHER}/*`]);
  });

  it("fails when a wider grant appears while it runs", async () => {
    const { browser, revoke } = await setup();
    const remove = browser.platform.tabs.removeGrantedOrigins!;
    vi.spyOn(browser.platform.tabs, "removeGrantedOrigins").mockImplementation(async (patterns) => {
      await remove(patterns);
      browser.grantedOrigins.add("*://*");
    });
    expect(await revoke("app.example.com")).toMatchObject(failure("EXECUTION_FAILED", "still holds a saved grant"));
  });

  it("goes by the page a tab shows now, not by the one it was shared on", async () => {
    const { browser, revoke, sharedIds } = await setup();
    browser.tabsById.get(3)!.url = "https://app.example.com/moved";
    browser.tabsById.get(1)!.url = "https://other.test/moved";
    expect(await revoke("app.example.com")).toMatchObject({ unsharedTabs: ["k2", "k3"] });
    expect(await sharedIds()).toEqual([1, 4]);
  });

  it.each([
    ["as the page says goodbye", (arrive: () => void, { browser }: Parts) => {
      browser.runtime.destroyOverlay = () => { arrive(); return { ok: true }; };
    }],
    ["just before the grant is gone, so that the browser withholds its page", (arrive: () => void, { browser }: Parts) => {
      const remove = browser.platform.tabs.removeGrantedOrigins!;
      vi.spyOn(browser.platform.tabs, "removeGrantedOrigins").mockImplementation(async (patterns) => {
        arrive();
        browser.tabsById.get(3)!.granted = false;
        await remove(patterns);
      });
    }],
  ] as const)("also unshares a tab that gets to the site %s", async (_when, prepare) => {
    const parts = await setup();
    prepare(() => { parts.browser.tabsById.get(3)!.url = "https://app.example.com/late"; }, parts);
    expect(await parts.revoke("app.example.com")).toMatchObject({
      type: "access_revoked", unsharedTabs: ["k1", "k2", "k3"], remaining: { sharedTabs: ["k4"] },
    });
    expect(await parts.sharedIds()).toEqual([4]);
  });

  it("interrupts a command in another tab that embeds the site, before the grant goes, and keeps that tab", async () => {
    const parts = await setup();
    const { browser, revoke, snapshot, sharedIds } = parts;
    browser.runtime.isOnSite = (tab, [hosts]) => tab.tabId === 3 && (hosts as string[]).includes("app.example.com");
    const { waiting } = await waitIn(parts, 3);
    const stoppedFirst = vi.spyOn(browser.platform.tabs, "removeGrantedOrigins").mockImplementation(async () => {
      expect(browser.callsTo("stopActions").map(({ tabId }) => tabId)).toEqual([3]);
      browser.grantedOrigins.delete(SAVED);
    });
    expect(await revoke("app.example.com")).toMatchObject({ type: "access_revoked", unsharedTabs: ["k1", "k2"] });
    expect(stoppedFirst).toHaveBeenCalledOnce();
    expect(await waiting).toMatchObject(failure("EXECUTION_FAILED", "access to app.example.com, which this page embeds"));
    expect(await sharedIds()).toEqual([3, 4]);
    expect(await snapshot(3)).toMatchObject({ result: { type: "snapshot" } });
  });

  it("does not interrupt tabs that have nothing to do with the site", async () => {
    const parts = await setup();
    const { waiting, release } = await waitIn(parts, 3);
    await parts.revoke("app.example.com");
    release();
    expect(await waiting).toMatchObject({ type: "tab:command:result" });
  });

  it("still succeeds when the popup notice cannot be saved", async () => {
    const { store, revoke } = await setup();
    vi.spyOn(store, "saveAccessRemovals").mockRejectedValue(new Error("Storage is full"));
    expect(await revoke("app.example.com")).toMatchObject({ type: "access_revoked", unsharedTabs: ["k1", "k2"] });
  });

  it("says so when there was nothing to remove, and leaves no notice", async () => {
    const { revoke, notices } = await setup();
    expect(await revoke("unknown.test")).toMatchObject({ removedGrants: [], unsharedTabs: [] });
    expect(await notices()).toEqual([]);
  });
});

describe("unsharing a tab", () => {
  it("stops sharing that tab only, and keeps the saved grant of its site", async () => {
    const { browser, unshare, grants, sharedIds, notices } = await setup();
    expect(await unshare(1, "frontend")).toMatchObject({
      type: "tab:command:result",
      result: {
        type: "access_revoked", removedGrants: [], unsharedTabs: ["k1"],
        remaining: { savedGrants: [`${SAVED}/*`, `${OTHER}/*`], sharedTabs: ["k2", "k3", "k4"] },
      },
    });
    expect(await grants()).toHaveLength(2);
    expect(await sharedIds()).toEqual([2, 3, 4]);
    expect(browser.tabsById.has(1)).toBe(true);
    expect(await notices()).toEqual([{ agent: "frontend", removedAt: expect.any(Number) }]);
    expect(await unshare(1)).toMatchObject({ error: { code: "TAB_NOT_FOUND" } });
  });

  it("does not claim success for a tab that the browser replaced meanwhile", async () => {
    const { browser, sharedTabs, unshare, sharedIds, notices } = await setup();
    browser.replaceTab(1, 20, { granted: true });
    const [, outcome] = await Promise.all([sharedTabs.handleTabReplaced(20, 1), unshare(1)]);
    expect(outcome).toMatchObject({ error: { code: "TAB_NOT_FOUND" } });
    expect(await sharedIds()).toContain(20);
    expect(await notices()).toEqual([]);
  });

  it("tells the user on the page even if no agent did anything there yet", async () => {
    const { browser, unshare } = await setup();
    await unshare(3, "frontend");
    expect(browser.callsTo("destroyOverlay")).toEqual([
      { tabId: 3, method: "destroyOverlay", args: ["No longer shared: access removed by frontend"] },
    ]);
  });

  it("unshares a tab whose access is paused", async () => {
    const { browser, sharedTabs, unshare, sharedIds } = await setup();
    browser.tabsById.get(4)!.granted = false;
    await sharedTabs.reconcileTab(4);
    expect(await unshare(4)).toMatchObject({ result: { type: "access_revoked", unsharedTabs: ["k4"] } });
    expect(await sharedIds()).toEqual([1, 2, 3]);
  });

  it("does not claim success while the browser may still ask the user for access", async () => {
    const { browser, run, unshare, revoke, sharedIds } = await setup();
    for (const tabId of [5, 6]) {
      await run({ type: "browser:command", command: { type: "browser_open_tab", url: "https://new.test/" } });
      await vi.waitFor(() => expect(browser.siteRequests.has(tabId)).toBe(true));
    }
    vi.spyOn(browser.platform.tabs, "cancelSiteAccessRequest").mockRejectedValue(new Error("rate limiting"));
    expect(await unshare(5)).toMatchObject(failure("EXECUTION_FAILED", "Ask the user to dismiss the request"));
    expect(await revoke("new.test")).toMatchObject(failure("EXECUTION_FAILED", "Ask the user to dismiss the request"));
    expect(await sharedIds()).toEqual([1, 2, 3, 4]);
  });

  it("tells the server why, without the agent's name", async () => {
    const { store, connection, unshare } = await setup();
    await store.saveE2eeOnly(false);
    await unshare(1, "frontend");
    expect(connection.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: "tab:detached", tabId: 1, reason: "agent_revoked" }),
    );
    expect(JSON.stringify(vi.mocked(connection.send).mock.calls)).not.toContain("frontend");
  });
});

describe("commands under way in a tab that stops being shared", () => {
  it("stop in the page at once, without waiting for the cleanup of other tabs", async () => {
    const parts = await setup();
    const { browser, run, revoke } = parts;
    await run({ type: "browser:command", command: { type: "browser_open_tab", url: "http://temporary.test/" } });
    await vi.waitFor(() => expect(browser.siteRequests.has(5)).toBe(true));
    const { waiting } = await waitIn(parts, 4);
    let withdrawn!: () => void;
    const withdraw = vi.spyOn(browser.platform.tabs, "cancelSiteAccessRequest")
      .mockImplementation(() => new Promise((resolve) => { withdrawn = resolve; }));
    const revoking = revoke("temporary.test");
    await vi.waitFor(() => expect(withdraw).toHaveBeenCalled());
    expect(browser.callsTo("stopActions").map(({ tabId }) => tabId)).toEqual([4]);
    expect(await waiting).toMatchObject({ error: { code: "TAB_NOT_FOUND" } });
    withdrawn();
    expect(await revoking).toMatchObject({ unsharedTabs: ["k4", "k5"] });
  });

  it("return nothing they read, not even if they finish while the tab is being unshared", async () => {
    const { browser, run, sharedTabs } = await setup();
    let finish!: () => void;
    browser.runtime.snapshot = (tab) => new Promise((resolve) => {
      finish = () => resolve({ ok: true, result: { type: "snapshot", url: tab.url, title: "", yaml: "- text: Secret" } });
    });
    const reading = run({ type: "tab:command", tabId: 1, command: { type: "browser_snapshot" } });
    await vi.waitFor(() => expect(browser.callsTo("snapshot")).toHaveLength(1));
    await sharedTabs.exclusively(async (tabs) => {
      finish();
      await new Promise((resolve) => setTimeout(resolve, 10));
      await tabs.detach([1], { clearOverlay: false });
    });
    expect(await reading).toMatchObject({ type: "tab:command:error", error: { code: "TAB_NOT_FOUND" } });
  });

  it("leave nothing behind that the next share's commands could show", async () => {
    const { browser, run, sharedTabs, unshare } = await setup();
    const page = (yaml: string) => ({
      ok: true, result: { type: "snapshot", url: "https://app.example.com/a", title: "", yaml },
    });
    let finish!: () => void;
    browser.runtime.snapshot = () => new Promise((resolve) => {
      finish = () => resolve(page("- text: Removed line\n- text: Ready"));
    });
    const reading = run({ type: "tab:command", tabId: 1, command: { type: "browser_snapshot" } });
    await vi.waitFor(() => expect(browser.callsTo("snapshot")).toHaveLength(1));
    await unshare(1);
    await reading;
    finish();
    await new Promise((resolve) => setTimeout(resolve, 10));

    browser.runtime.snapshot = () => page("- text: Ready");
    await sharedTabs.attach(await browser.platform.tabs.get(1));
    const next = await run({ type: "tab:command", tabId: 1, command: { type: "browser_wait_for", text: "Ready" } });
    expect(next).toMatchObject({ result: { type: "snapshot", yaml: expect.stringContaining("Ready") } });
    expect(JSON.stringify(next)).not.toContain("Removed line");
  });

  it.each(["revoke", "settings"] as const)("show nothing of a removed site that another page embedded (%s)", async (how) => {
    const { browser, run, revoke, snapshot, sharedTabs } = await setup();
    const page = (yaml: string) => ({
      ok: true, result: { type: "snapshot", url: "https://other.test/", title: "", yaml },
    });
    browser.runtime.snapshot = () => page("- text: Ready\n- text: Balance 1234");
    await snapshot(3, "research");
    if (how === "revoke") expect(await revoke("app.example.com")).toMatchObject({ type: "access_revoked" });
    else await sharedTabs.handleHostPermissionsRemoved([`${SAVED}/*`]);

    browser.runtime.snapshot = () => page("- text: Ready");
    const next = await run({
      type: "tab:command", tabId: 3, agent: "frontend", command: { type: "browser_wait_for", text: "Ready" },
    });
    expect(next).toMatchObject({ result: { type: "snapshot", yaml: expect.stringContaining("Ready") } });
    expect(JSON.stringify(next)).not.toContain("Balance");
  });

  it.each(["unshare", "revoke"] as const)("fail at once after %s, with the reason, and touch the page no more", async (how) => {
    const parts = await setup();
    const { waiting, release } = await waitIn(parts, 1);
    await (how === "unshare" ? parts.unshare(1, "frontend") : parts.revoke("app.example.com", "frontend"));
    // The page itself has not answered yet.
    expect(await waiting).toMatchObject(failure("TAB_NOT_FOUND", "removed access to this tab at the user's request"));
    const before = parts.browser.runtimeCalls.length;
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(parts.browser.runtimeCalls.slice(before)).toEqual([]);
  });

  it("fail with the user's reason when the user stops sharing, and leave other tabs' commands alone", async () => {
    const parts = await setup();
    const { waiting, release } = await waitIn(parts, 3);
    await parts.sharedTabs.detach(1, { clearOverlay: true });
    release();
    expect(await waiting).toMatchObject({ type: "tab:command:result" });

    parts.browser.runtimeCalls.length = 0;
    const next = await waitIn(parts, 4);
    await parts.sharedTabs.detach(4, { clearOverlay: false });
    expect(await next.waiting).toMatchObject(failure("TAB_NOT_FOUND", "The user stopped sharing this tab"));
    // The page's own Stop button reaches only its top frame, so this has to stop the others.
    expect(parts.browser.callsTo("stopActions").at(-1)).toMatchObject({ tabId: 4 });
  });

  it("do not resume when the same tab is shared again", async () => {
    const { browser, sharedTabs, run, unshare } = await setup();
    const tab = browser.tabsById.get(1)!;
    tab.status = "loading";
    const clicking = run({ type: "tab:command", tabId: 1, command: { type: "browser_click", element: "Button", selector: "button" } });
    await vi.waitFor(() => expect(sharedTabs.tracking(1)).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve, 10));
    await unshare(1);
    expect(await clicking).toMatchObject({ error: { code: "TAB_NOT_FOUND" } });

    await sharedTabs.attach(await browser.platform.tabs.get(1));
    tab.status = "complete";
    browser.emitUpdated(tab, { status: "complete" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(browser.callsTo("click")).toEqual([]);
  });

  it("neither navigate nor capture when sharing ends before their turn", async () => {
    const { browser, sharedTabs, indicators, run } = await setup();
    const navigate = vi.spyOn(browser.platform.tabs, "navigate");
    const capture = vi.spyOn(browser.platform, "captureScreenshot");
    const commands = [
      { type: "browser_navigate", url: "https://app.example.com/next" }, { type: "browser_take_screenshot" },
    ] as const;
    for (const [index, command] of commands.entries()) {
      const tabId = index + 1;
      vi.spyOn(indicators, "refresh").mockImplementationOnce(() => sharedTabs.detach(tabId, { clearOverlay: false }));
      expect(await run({ type: "tab:command", tabId, command })).toMatchObject({ error: { code: "TAB_NOT_FOUND" } });
    }
    expect(navigate).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it("fail with the reason when the browser replaces the tab", async () => {
    const parts = await setup();
    const { waiting } = await waitIn(parts, 1);
    parts.browser.replaceTab(1, 20, { granted: true });
    await parts.sharedTabs.handleTabReplaced(20, 1);
    expect(await waiting).toMatchObject(failure("TAB_NOT_FOUND", "The browser replaced this tab"));
  });

  it("clear the activity indicator even if recording the command fails", async () => {
    const { store, indicators, run } = await setup();
    const end = vi.spyOn(indicators, "end");
    vi.spyOn(store, "saveAttachedTabs").mockRejectedValueOnce(new Error("Storage is full"));
    await expect(run({ type: "tab:command", tabId: 1, command: { type: "browser_snapshot" } })).rejects.toThrow();
    expect(end).toHaveBeenCalledWith(1);
  });

  it("work again once the user shares the tab again", async () => {
    const { browser, sharedTabs, unshare, snapshot } = await setup();
    await unshare(1);
    await sharedTabs.attach(await browser.platform.tabs.get(1));
    expect(await snapshot(1)).toMatchObject({ result: { type: "snapshot" } });
  });
});

describe("the limits of revocation", () => {
  it("refuses in browsers that share every tab, and changes nothing", async () => {
    const { revoke, unshare, grants, sharedIds } = await setup("everyTab");
    expect(await revoke("app.example.com")).toMatchObject(failure("EXECUTION_FAILED", "shares every tab"));
    expect(await unshare(1)).toMatchObject(failure("EXECUTION_FAILED", "shares every tab"));
    expect(await grants()).toHaveLength(2);
    expect(await sharedIds()).toHaveLength(4);
  });

  it("has no command that grants, restores or shares", () => {
    const commands = [...BrowserCommandSchema.options, ...TabCommandSchema.options].map(
      (schema) => schema.shape.type.value as string,
    );
    expect(commands.filter((type) => /grant|allow|share|revoke|restore|permission/.test(type)).sort())
      .toEqual(["browser_revoke_site", "browser_unshare_tab"]);
  });
});
