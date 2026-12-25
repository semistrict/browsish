import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExecuteCommandOutcome, ListedTab, LoopinRelayClient } from "./client";
import { pageFunction, type SiteAction, type SiteSkills } from "./site-skills";

type Browser = Pick<LoopinRelayClient, "currentTab" | "listTabs" | "executeCommand">;
export interface SkillRequest {
  name: string;
  action?: string;
  description?: string;
  args?: Record<string, unknown>;
  tab?: string;
}

async function target(client: Browser, origin: string, id?: string, pinned?: ListedTab) {
  const current = pinned ?? (id === undefined ? client.currentTab : null);
  const shareId = current?.shareId ?? id;
  if (!shareId) throw new Error("Select a shared tab first or specify --tab <shareId>.");
  const { tabs } = await client.listTabs();
  const tab = tabs.find((t) => t.shareId === shareId);
  if (!tab || !tab.activeTabGranted ||
      (current?.browserKeyId && current.browserKeyId !== tab.browserKeyId) ||
      (current?.browserSessionId && current.browserSessionId !== tab.browserSessionId) ||
      (pinned && pinned.shareEpoch !== tab.shareEpoch)) {
    throw new Error("The original shared tab is unavailable or access is paused.");
  }
  const url = URL.parse(tab.url ?? "");
  if (!url || !["https:", "http:"].includes(url.protocol) || url.origin !== origin) {
    throw new Error(`This website skill requires a shared tab on ${origin}.`);
  }
  return tab;
}

function execute(client: Browser, skill: SiteAction, request: SkillRequest, selection: ListedTab) {
  return client.executeCommand({
    type: "browser_evaluate",
    element: `Website skill ${skill.name}/${skill.action}`,
    description: request.description,
    function: pageFunction(skill, request.args ?? {}),
  }, { selection, preserveSelection: true });
}

export async function runSiteSkill(client: Browser, skills: SiteSkills, request: SkillRequest) {
  const skill = skills.action(request.name, request.action);
  const tab = await target(client, skill.origin, request.tab);
  return execute(client, skill, request, tab);
}

async function approve(skill: SiteAction, tab: ListedTab, args: Record<string, unknown>, description?: string) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error("Watch requires interactive terminal approval.");
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const code = skill.source.replace(/[\p{Cc}\p{Cf}]/gu, c => c === "\n" ? c : "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
    const label = description ? `Browser label: ${JSON.stringify(description)}\n` : "";
    const answer = await prompt.question(
      `Run ${skill.name}/${skill.action} on ${skill.origin} in tab ${tab.shareId} now and on reload until Ctrl+C?\n${label}${code}\nArguments: ${JSON.stringify(args)}\nType yes to approve: `,
    );
    return answer.trim() === "yes";
  } finally {
    prompt.close();
  }
}

export async function watchSiteSkill(
  client: Browser, skills: SiteSkills, request: SkillRequest,
  report: (result: ExecuteCommandOutcome) => void,
  confirm = approve, pause = () => sleep(3000),
) {
  const skill = skills.action(request.name, request.action);
  const args = request.args ?? {};
  const pinned = await target(client, skill.origin, request.tab);
  if (!pinned.shareEpoch || pinned.loadRevision === undefined) throw new Error("Update the Loopin browser agent to watch a tab.");
  if (!await confirm(skill, pinned, args, request.description)) throw new Error("Watch cancelled.");
  let lastRun: number | undefined;
  for (;;) {
    const tab = await target(client, skill.origin, undefined, pinned);
    const latest = skills.action(request.name, request.action);
    if (latest.origin !== skill.origin || latest.source !== skill.source) throw new Error("Website skill changed. Approve it again.");
    if (tab.loadRevision === undefined) throw new Error("Tab load tracking ended.");
    if (tab.loadRevision !== lastRun) {
      const result = await execute(client, skill, request, tab);
      report(result);
      if (!result.ok) return 1;
      lastRun = tab.loadRevision;
    }
    await pause();
  }
}
