import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { LOOPIN_BROWSER_SKILL_URI, SKILLS_EXTENSION, loopinBrowserGuide, registerSkills, renderLoopinSkillMarkdown } from "../src/index";

const packageDir = resolve(import.meta.dirname, "..");
const repoDir = resolve(packageDir, "../..");
/** The skill as `npx skills add` installs it. */
const installedSkill = readFileSync(resolve(repoDir, "skills/loopin-browser/SKILL.md"), "utf8");

const SkillEntry = z.object({
  uri: z.string(),
  frontmatter: z.looseObject({ name: z.string(), description: z.string() }),
  resources: z.array(z.object({ uri: z.string(), digest: z.string(), size: z.number() })),
});
const Cacheable = { resultType: z.literal("complete"), ttlMs: z.number(), cacheScope: z.string() };
const ListSkillsResult = z.looseObject({ skills: z.array(SkillEntry), ...Cacheable });
const GetSkillResult = z.looseObject({ skill: SkillEntry, ...Cacheable });

let client: Client | undefined;

afterEach(async () => {
  await client?.close();
  client = undefined;
});

async function connect() {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerSkills(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

/** Frontmatter fields of a SKILL.md's text (the flat form the generator accepts). */
function frontmatterOf(text: string): Record<string, string> {
  const block = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
  return Object.fromEntries(block.split("\n").map((line) => [line.slice(0, line.indexOf(": ")), line.slice(line.indexOf(": ") + 2)]));
}

describe("skills over MCP (io.modelcontextprotocol/skills)", () => {
  it("is generated from the current skills", () => {
    expect(() => execFileSync("node", ["scripts/generate-skills.mjs", "--check"], { cwd: packageDir, stdio: "pipe" })).not.toThrow();
  });

  it("declares the extension alongside resources", async () => {
    const capabilities = (await connect()).getServerCapabilities();
    expect(capabilities?.extensions).toEqual({ [SKILLS_EXTENSION]: {} });
    expect(capabilities?.resources).toBeDefined();
  });

  it("lists loopin-browser with a complete, verifiable resource list", async () => {
    const c = await connect();
    const listed = await c.request({ method: "skills/list", params: {} }, ListSkillsResult);
    expect(listed.skills.map((s) => s.uri)).toEqual([LOOPIN_BROWSER_SKILL_URI]);

    const [skill] = listed.skills;
    expect(skill!.frontmatter).toEqual(frontmatterOf(installedSkill));
    expect(skill!.uri.split("/").at(-2)).toBe(skill!.frontmatter.name);
    expect(skill!.resources.map((r) => r.uri)).toContain(skill!.uri);

    for (const resource of skill!.resources) {
      const read = await c.readResource({ uri: resource.uri });
      const text = (read.contents[0] as { text: string }).text;
      const bytes = Buffer.from(text, "utf8");
      expect(resource.digest).toBe(`sha256:${createHash("sha256").update(bytes).digest("hex")}`);
      expect(resource.size).toBe(bytes.length);
      if (resource.uri === skill!.uri) {
        expect(text).toBe(installedSkill);
        expect(read.contents[0]?.mimeType).toBe("text/markdown");
      }
    }
  });

  it("gets a skill by its SKILL.md URI, and refuses unknown ones with invalid params", async () => {
    const c = await connect();
    const got = await c.request({ method: "skills/get", params: { uri: LOOPIN_BROWSER_SKILL_URI } }, GetSkillResult);
    expect(got.skill.frontmatter.name).toBe("loopin-browser");

    await expect(
      c.request({ method: "skills/get", params: { uri: "skill://nope/SKILL.md" } }, GetSkillResult),
    ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining("skill://nope/SKILL.md") });
  });

  it("lists the skill as a resource for clients without the extension", async () => {
    const { resources } = await (await connect()).listResources();
    expect(resources).toContainEqual(
      expect.objectContaining({ uri: LOOPIN_BROWSER_SKILL_URI, name: "loopin-browser", mimeType: "text/markdown" }),
    );
  });
});

describe("the loopin-browser skill outside MCP", () => {
  const origin = "https://loopin.semistrict.com";

  it("is what `loopin skill` prints, without the frontmatter", () => {
    expect(loopinBrowserGuide()).toMatch(/^# loopin browser guide\n/);
    expect(installedSkill.endsWith(loopinBrowserGuide())).toBe(true);
  });

  it("is what /skill.md serves, with links to the origin that served it", () => {
    expect(renderLoopinSkillMarkdown(origin)).toBe(installedSkill);
    expect(renderLoopinSkillMarkdown("https://loopin.example/")).toBe(installedSkill.replaceAll(origin, "https://loopin.example"));
  });

  it("leaves only hosted access out of an encrypted-only link", () => {
    const strict = renderLoopinSkillMarkdown(origin, { e2eeOnly: true });
    expect(strict).not.toMatch(/hosted MCP|\/mcp/i);
    expect(installedSkill.startsWith(strict.trimEnd())).toBe(true);
  });

  it("tells the reader of a local link how to reach that relay", () => {
    const local = renderLoopinSkillMarkdown(origin, { local: true });
    expect(local).toContain("same machine only");
    expect(local).toContain("add `--local` to every command");
    expect(local).not.toMatch(/hosted MCP/i);
    expect(renderLoopinSkillMarkdown(origin, { local: true, localPort: 48000 })).toContain("add `--origin http://127.0.0.1:48000` to every command");
  });
});
