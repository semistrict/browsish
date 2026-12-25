import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { formatCommandOutcome, textResult } from "@loopin/mcp-tools";
import { ScriptDescriptionSchema } from "@loopin/protocol";
import { z } from "zod";
import type { CliIo } from "./cli";
import type { ExecuteCommandOutcome, LoopinRelayClient } from "./client";
import { runSiteSkill, watchSiteSkill } from "./run-site-skill";
import { SiteSkills } from "./site-skills";

const argumentsSchema = z.record(z.string(), z.unknown());

export function registerSiteSkills(server: McpServer, client: LoopinRelayClient) {
  const skills = new SiteSkills();
  server.registerTool("website_skills", {
    description: "List local website skills with exact origins, available actions and enabled state.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => textResult(JSON.stringify(skills.list(), null, 2)));
  server.registerTool("website_skill_inspect", {
    description: "Read a local website skill's guide and page scripts before running an action.",
    inputSchema: { name: z.string() },
    annotations: { readOnlyHint: true },
  }, async ({ name }) => textResult(JSON.stringify(skills.inspect(name), null, 2)));
  server.registerTool("website_skill_run", {
    description: "Run a trusted website action once in the selected shared tab or an explicit share ID. Requires an exact origin match.",
    inputSchema: {
      name: z.string(),
      action: z.string().optional().describe("Defaults to run"),
      tab: z.string().optional().describe("Shared tab ID"),
      args: argumentsSchema.optional(),
      description: ScriptDescriptionSchema.optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, async (request) => formatCommandOutcome(await runSiteSkill(client, skills, request)));
}

export async function siteSkillCommand(
  client: LoopinRelayClient, [verb, name, value, ...extra]: string[],
  options: { json: boolean; tab?: string; args?: unknown; description?: string }, io: CliIo,
  printResult: (outcome: ExecuteCommandOutcome) => number,
): Promise<number> {
  const skills = new SiteSkills();
  const print = (value: unknown) => io.stdout(JSON.stringify(value, null, 2));
  if (verb === "list" && !name) {
    const list = skills.list();
    if (options.json) print(list);
    else if (!list.length) io.stdout("No website skills. Use skills init <name> <origin> to create one.");
    else for (const entry of list) {
      io.stdout("error" in entry ? `${entry.name}  ${entry.error}` :
        `${entry.name}  ${entry.origin}  ${entry.enabled ? "enabled" : "disabled"}  ${entry.actions.join(", ") || "guide only"}`);
    }
    return 0;
  }
  if (!name || extra.length || (value && !["init", "run", "watch"].includes(verb ?? ""))) {
    throw new Error("Use skills list, init <name> <origin>, inspect|enable|disable <name> or run|watch <name> [action].");
  }
  switch (verb) {
    case "init": {
      const directory = skills.init(name, value ?? "");
      if (options.json) print({ directory });
      else io.stdout(`Created ${directory}. Edit SKILL.md and the .js actions there.`);
      return 0;
    }
    case "inspect": {
      const skill = skills.inspect(name);
      if (options.json) print(skill);
      else {
        io.stdout(`${skill.origin} (${skill.enabled ? "enabled" : "disabled"})\n\n${skill.guide}`);
        for (const [action, source] of Object.entries(skill.scripts)) io.stdout(`--- ${action}.js ---\n${source}`);
      }
      return 0;
    }
    case "enable":
    case "disable": {
      const enabled = verb === "enable";
      skills.setEnabled(name, enabled);
      if (options.json) print({ name, enabled });
      else io.stdout(`${name} ${verb}d`);
      return 0;
    }
    case "watch":
    case "run": {
      const raw = options.args ?? "{}";
      if (typeof raw !== "string") throw new Error("Pass a JSON object to --args.");
      const request = { name, action: value, tab: options.tab, description: options.description, args: argumentsSchema.parse(JSON.parse(raw)) };
      if (verb === "watch") return watchSiteSkill(client, skills, request, printResult);
      return printResult(await runSiteSkill(client, skills, request));
    }
    default: throw new Error("Unknown website skill command. See --help.");
  }
}
