/**
 * loopin's agent skills over MCP: the Skills Extension (`io.modelcontextprotocol/skills`,
 * https://skills.extensions.modelcontextprotocol.io/specification/beta/skills).
 *
 * A server that calls `registerSkills` declares the extension, answers `skills/list` and
 * `skills/get`, and serves every skill file as a `skill://` resource through `resources/read`, so
 * clients without the extension can still read them (its `instructions` can point at the URI).
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { SERVED_SKILLS } from "./skills.generated";

export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";

/** One file of a served skill, with what `skills/list` reports about it. */
export interface ServedSkillFile {
  uri: string;
  mimeType: string;
  text: string;
  /** `sha256:<hex>` of the file's UTF-8 bytes. */
  digest: string;
  /** Byte length of the file's UTF-8 bytes. */
  size: number;
}

export interface ServedSkill {
  /** URI of the skill's SKILL.md. */
  uri: string;
  /** SKILL.md's frontmatter, as JSON. */
  frontmatter: { name: string; description: string; [field: string]: string };
  /** Every file of the skill, SKILL.md included. */
  files: readonly ServedSkillFile[];
}

export { SERVED_SKILLS };

/** URI of the main skill, for server instructions. */
export const LOOPIN_BROWSER_SKILL_URI = "skill://loopin-browser/SKILL.md";

/** The loopin-browser skill's SKILL.md, as installed. */
export function loopinBrowserSkill(): string {
  const file = SERVED_SKILLS.flatMap((skill) => skill.files).find(({ uri }) => uri === LOOPIN_BROWSER_SKILL_URI);
  if (!file) throw new Error(`No skill is served at ${LOOPIN_BROWSER_SKILL_URI}`);
  return file.text;
}

/** The loopin-browser skill's instructions, without the frontmatter (what `loopin skill` prints). */
export function loopinBrowserGuide(): string {
  return loopinBrowserSkill().replace(/^---\n[\s\S]*?\n---\n+/, "");
}

/** Server instructions that send clients without the Skills Extension to the guide. */
export const SKILLS_INSTRUCTIONS = `Before using loopin's browser tools, read the loopin-browser skill (resource ${LOOPIN_BROWSER_SKILL_URI}): how to open pages, find and select tabs, and work in them while the user watches.`;

/** Skills are static per release, so clients may keep a listing for a while. */
const CACHE = { ttlMs: 3_600_000, cacheScope: "public" } as const;

const ListSkillsRequestSchema = z.object({
  method: z.literal("skills/list"),
  params: z.looseObject({ cursor: z.string().optional() }).optional(),
});

const GetSkillRequestSchema = z.object({
  method: z.literal("skills/get"),
  params: z.looseObject({ uri: z.string() }),
});

function skillEntry(skill: ServedSkill) {
  return {
    uri: skill.uri,
    frontmatter: skill.frontmatter,
    resources: skill.files.map(({ uri, digest, size }) => ({ uri, digest, size })),
  };
}

export function registerSkills(server: McpServer, skills: readonly ServedSkill[] = SERVED_SKILLS): void {
  for (const skill of skills) {
    for (const file of skill.files) {
      const isSkillMd = file.uri === skill.uri;
      server.registerResource(
        isSkillMd ? skill.frontmatter.name : file.uri,
        file.uri,
        {
          mimeType: file.mimeType,
          ...(isSkillMd && { description: skill.frontmatter.description }),
        },
        async (uri) => ({ contents: [{ uri: uri.href, mimeType: file.mimeType, text: file.text }] }),
      );
    }
  }

  server.server.registerCapabilities({ extensions: { [SKILLS_EXTENSION]: {} } });

  // One page: loopin serves a handful of skills.
  server.server.setRequestHandler(ListSkillsRequestSchema, async () => ({
    resultType: "complete",
    skills: skills.map(skillEntry),
    ...CACHE,
  }));

  server.server.setRequestHandler(GetSkillRequestSchema, async (request) => {
    const skill = skills.find((s) => s.uri === request.params.uri);
    if (!skill) throw new McpError(ErrorCode.InvalidParams, `No skill is served at ${request.params.uri}`);
    return { resultType: "complete", skill: skillEntry(skill), ...CACHE };
  });
}
