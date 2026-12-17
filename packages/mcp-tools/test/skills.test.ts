import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { LOOPIN_BROWSER_SKILL_URI, SKILLS_EXTENSION, registerSkills, skillGuide } from "../src/index";

const packageDir = resolve(import.meta.dirname, "..");
const repoDir = resolve(packageDir, "../..");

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
  it("is generated from the current guides and skills", () => {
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
    // The installable skill's name and description, verbatim.
    const installed = frontmatterOf(readFileSync(resolve(repoDir, "skills/loopin-browser/SKILL.md"), "utf8"));
    expect(skill!.frontmatter).toEqual(installed);
    expect(skill!.uri.split("/").at(-2)).toBe(skill!.frontmatter.name);
    expect(skill!.resources.map((r) => r.uri)).toContain(skill!.uri);

    for (const resource of skill!.resources) {
      const read = await c.readResource({ uri: resource.uri });
      const text = (read.contents[0] as { text: string }).text;
      const bytes = Buffer.from(text, "utf8");
      expect(resource.digest).toBe(`sha256:${createHash("sha256").update(bytes).digest("hex")}`);
      expect(resource.size).toBe(bytes.length);
      if (resource.uri === skill!.uri) {
        // Over MCP, SKILL.md carries the guide itself and frontmatter identical to the entry's.
        expect(frontmatterOf(text)).toEqual(skill!.frontmatter);
        expect(text).toContain(skillGuide("loopin-browser"));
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
