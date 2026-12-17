import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AgentNameSchema } from "@loopin/protocol";
import { z } from "zod";

export const CurrentTabRefSchema = z.object({
  browserPrefix: z.string().length(1),
  tabId: z.number().int().positive(),
  shareId: z.string().min(2),
  browserSessionId: z.string().optional(),
  browserKeyId: z.string().optional(),
});
export type CurrentTabRef = z.infer<typeof CurrentTabRefSchema>;

export function agentName(value: unknown): string {
  const result = AgentNameSchema.safeParse(value);
  if (!result.success) throw new Error("Use a session name of 1–48 letters, digits, underscores or hyphens, starting with a letter or digit.");
  return result.data;
}

export interface AgentSessions {
  names(): string[];
  current(name: string): CurrentTabRef | null;
  set(name: string, tab: CurrentTabRef | null): void;
  remove(name: string): void;
}

export function writePrivateJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

// Separate files let independent processes select tabs without rewriting shared login state.
// Hex filenames also distinguish case on case-insensitive filesystems.
export function fileSessions(dir: string): AgentSessions {
  const path = (name: string) => join(dir, Buffer.from(agentName(name)).toString("hex") + ".json");
  return {
    names() {
      if (!existsSync(dir)) return [];
      return readdirSync(dir)
        .filter((file) => /^(?:[0-9a-f]{2}){1,48}\.json$/.test(file))
        .map((file) => Buffer.from(file.slice(0, -5), "hex").toString())
        .filter((name) => AgentNameSchema.safeParse(name).success)
        .sort();
    },
    current(name) {
      const file = path(name);
      if (!existsSync(file)) return null;
      return CurrentTabRefSchema.nullable().parse(JSON.parse(readFileSync(file, "utf8")));
    },
    set: (name, tab) => writePrivateJson(path(name), tab),
    remove: (name) => rmSync(path(name), { force: true }),
  };
}

export function memorySessions(): AgentSessions {
  const tabs = new Map<string, CurrentTabRef | null>();
  return {
    names: () => [...tabs.keys()].sort(),
    current: (name) => tabs.get(name) ?? null,
    set: (name, tab) => tabs.set(name, tab),
    remove: (name) => tabs.delete(name),
  };
}
