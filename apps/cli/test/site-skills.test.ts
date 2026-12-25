import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateJsInJs } from "../../../packages/browser-agent/src/page/js-interpreter";
import type { ListedTab, LoopinRelayClient } from "../src/client";
import { runSiteSkill, watchSiteSkill } from "../src/run-site-skill";
import { pageFunction, SiteSkills } from "../src/site-skills";

const origin = "https://example.com";
let skills: SiteSkills;
let dir: string;

beforeEach(() => {
  skills = new SiteSkills(mkdtempSync(join(tmpdir(), "loopin-skills-")));
  dir = skills.init("headings", origin);
});
afterEach(() => rmSync(skills.root, { recursive: true, force: true }));

function browser() {
  const tab: ListedTab = {
    browserPrefix: "k", browserName: "Test", browserKeyId: "key", browserSessionId: "s", index: 0,
    tabId: 1, shareId: "k1", shareEpoch: "epoch", loadRevision: 0, activeTabGranted: true, url: origin + "/path",
  };
  const executeCommand = vi.fn<LoopinRelayClient["executeCommand"]>().mockResolvedValue({
    ok: true, result: { type: "evaluate", valueJson: "1" }, tabId: 1, shareId: "k1", browserPrefix: "k",
  });
  return {
    currentTab: { ...tab },
    tab,
    listTabs: async () => ({
      tabs: [{ ...tab }], onlinePeers: [], onlinePairedBrowsers: 1, unpairedOnlinePrefixes: [], currentShareId: tab.shareId,
    }),
    executeCommand,
  };
}

describe("website skills", () => {
  it("runs the generated read and UI actions in the page interpreter and checks the live origin", async () => {
    const heading = { textContent: "  Title ", style: {} };
    const querySelectorAll = vi.fn(() => [heading]);
    const page = { location: { origin }, document: { querySelectorAll }, JSON, Array, Error };
    const read = pageFunction(skills.action("headings"), {});
    expect(await evaluateJsInJs(read, [], page)).toEqual(["Title"]);
    expect(querySelectorAll).toHaveBeenCalledWith("h1, h2");
    const color = 'blue"); throw new Error(); //';
    const highlight = pageFunction(skills.action("headings", "highlight"), { color });
    expect(await evaluateJsInJs(highlight, [], page)).toEqual(1);
    expect(heading.style).toEqual({ backgroundColor: color });
    page.location.origin = "https://elsewhere.example.com";
    await expect(evaluateJsInJs(read, [], page)).rejects.toThrow(/origin changed/);
    expect(querySelectorAll).toHaveBeenCalledTimes(2);
  });

  it("keeps skills local, refuses overwrites, and supports guides without scripts", () => {
    for (const value of ["https://example.com/path", "https://*.example.com", "https://a@b", "file:///x", "https://example.com?x"]) {
      expect(() => skills.init("test", value)).toThrow(/exact origin/);
    }
    expect(() => skills.init("../bad", origin)).toThrow();
    expect(() => skills.init("headings", origin)).toThrow();
    expect(() => skills.action("headings", "../run")).toThrow();
    symlinkSync(dir, join(skills.root, "alias"));
    expect(() => skills.inspect("alias")).toThrow();
    for (const file of ["run.js", "highlight.js"]) rmSync(join(dir, file));
    symlinkSync(join(dir, "SKILL.md"), join(dir, "run.js"));
    expect(skills.inspect("headings")).toMatchObject({ guide: expect.stringContaining(origin), actions: [] });
    expect(() => skills.action("headings")).toThrow(/No action/);
  });

  it("never runs on a fallback, paused, wrong-origin or replaced tab", async () => {
    const client = browser();
    const request = { name: "headings" };
    await expect(runSiteSkill({ ...client, currentTab: null }, skills, request)).rejects.toThrow(/Select/);
    for (const change of [
      { activeTabGranted: false }, { url: "https://example.com:9090" }, { url: "https://example.com.other.org" },
      { url: "http://example.com" }, { browserKeyId: "new" }, { browserSessionId: "new" },
    ]) {
      client.tab = Object.assign(client.tab, client.currentTab, change);
      await expect(runSiteSkill(client, skills, request)).rejects.toThrow();
    }
    expect(client.executeCommand).not.toHaveBeenCalled();
  });

  it("requires approval, follows reloads once and stops even on a quick re-share", async () => {
    const client = browser();
    const request = { name: "headings", description: "Reading headings on reload" };
    const report = vi.fn();
    await expect(watchSiteSkill(client, skills, request, report, async () => false)).rejects.toThrow(/cancelled/);
    expect(client.executeCommand).not.toHaveBeenCalled();
    let polls = 0;
    await expect(watchSiteSkill(client, skills, request, report, async () => true, async () => {
      if (++polls === 1) client.currentTab.shareId = "k2";
      if (polls === 2) client.tab.loadRevision = 1;
      if (polls === 3) client.tab.shareEpoch = "another";
      if (polls > 3) throw new Error("watch did not stop");
    })).rejects.toThrow(/unavailable/);
    expect(report).toHaveBeenCalledTimes(2);
    expect(client.executeCommand.mock.calls.map(([command]) => command)).toEqual([
      expect.objectContaining({ description: request.description }),
      expect.objectContaining({ description: request.description }),
    ]);
    expect(client.executeCommand).toHaveBeenLastCalledWith(expect.objectContaining({ type: "browser_evaluate" }),
      expect.objectContaining({ preserveSelection: true, selection: expect.objectContaining({ shareId: "k1", loadRevision: 1 }) }));
  });

  it("rechecks the approved script after the prompt and stops when disabled", async () => {
    const client = browser();
    const request = { name: "headings" };
    await expect(watchSiteSkill(client, skills, request, vi.fn(), async () => {
      writeFileSync(join(dir, "run.js"), "() => 1");
      return true;
    })).rejects.toThrow(/changed/);
    expect(client.executeCommand).not.toHaveBeenCalled();
    await expect(watchSiteSkill(client, skills, request, vi.fn(), async () => true, async () => {
      skills.setEnabled("headings", false);
    })).rejects.toThrow(/disabled/);
    expect(client.executeCommand).toHaveBeenCalledTimes(1);
  });
});
