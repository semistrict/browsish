import { existsSync, readFileSync } from "node:fs";
import { CommandManifestSchema, type CommandManifest, type CommandManifestEntry } from "@loopin/protocol";
import {
  BUILTIN_MANIFEST,
  findManifestEntryByCli,
  mergeManifests,
} from "@loopin/mcp-tools";
import { z } from "zod";
import { writePrivateJson } from "./sessions";

export const MANIFEST_PATH = "/cli/manifest.json";

const CachedManifestRecordSchema = z.object({
  origin: z.string().min(1),
  etag: z.string().optional(),
  fetchedAt: z.number().int(),
  manifest: CommandManifestSchema,
});
export type CachedManifestRecord = z.infer<typeof CachedManifestRecordSchema>;

export interface ManifestCacheStore {
  load(origin: string): CachedManifestRecord | null;
  save(record: CachedManifestRecord): void;
}

export function fileManifestCache(filePath: string): ManifestCacheStore {
  return {
    load(origin) {
      if (!existsSync(filePath)) return null;
      try {
        const parsed = CachedManifestRecordSchema.safeParse(JSON.parse(readFileSync(filePath, "utf8")));
        if (!parsed.success || parsed.data.origin !== origin) return null;
        return parsed.data;
      } catch {
        return null;
      }
    },
    save(record) {
      try {
        writePrivateJson(filePath, record);
      } catch {
        // Cache persistence is best-effort (e.g. read-only config dir).
      }
    },
  };
}

export function memoryManifestCache(initial?: CachedManifestRecord | null): ManifestCacheStore {
  let current: CachedManifestRecord | null = initial ?? null;
  return {
    load(origin) {
      return current && current.origin === origin ? current : null;
    },
    save(record) {
      current = record;
    },
  };
}

export interface ManifestFetchClient {
  getOrigin(): string;
  getManifestCache(): ManifestCacheStore;
  publicFetch(path: string, init?: RequestInit): Promise<Response>;
}

/**
 * Fetches `/cli/manifest.json` from the configured origin (using `If-None-Match` when cached),
 * validates it strictly against `CommandManifestSchema`, and updates the local cache.
 */
export async function fetchRemoteManifest(
  client: ManifestFetchClient,
  options: { timeoutMs?: number } = {},
): Promise<CommandManifest | null> {
  const origin = client.getOrigin();
  const cache = client.getManifestCache();
  const cached = cache.load(origin);
  const timeoutMs = options.timeoutMs ?? 5_000;

  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (cached?.etag) headers["If-None-Match"] = cached.etag;
    const res = await client.publicFetch(MANIFEST_PATH, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status === 304 && cached) {
      cache.save({ ...cached, fetchedAt: Date.now() });
      return cached.manifest;
    }
    if (!res.ok) return cached?.manifest ?? null;

    const raw = await res.json();
    const parsed = CommandManifestSchema.safeParse(raw);
    if (!parsed.success) return cached?.manifest ?? null;

    const etag = res.headers.get("ETag") ?? undefined;
    cache.save({
      origin,
      etag,
      fetchedAt: Date.now(),
      manifest: parsed.data,
    });
    return parsed.data;
  } catch {
    return cached?.manifest ?? null;
  }
}

/** Returns any extra commands from the cached remote manifest (not built-in, not reserved). */
export function getCachedRemoteCommands(
  client: ManifestFetchClient,
  reservedCliNames: ReadonlySet<string>,
): CommandManifestEntry[] {
  const cached = client.getManifestCache().load(client.getOrigin());
  if (!cached) return [];
  const merged = mergeManifests(BUILTIN_MANIFEST, cached.manifest, reservedCliNames);
  const builtinIds = new Set(BUILTIN_MANIFEST.commands.map((c) => c.id));
  return merged.commands.filter((c) => !builtinIds.has(c.id));
}

/**
 * Resolves a CLI subcommand against the built-in manifest first; when unknown, downloads
 * `/cli/manifest.json` from the server and resolves against the merged manifest.
 */
export async function resolveManifestCommand(
  client: ManifestFetchClient,
  cliName: string,
  reservedCliNames: ReadonlySet<string>,
): Promise<{ entry: CommandManifestEntry; source: "builtin" | "remote" } | null> {
  const builtin = findManifestEntryByCli(BUILTIN_MANIFEST, cliName);
  if (builtin) return { entry: builtin, source: "builtin" };

  // Unknown command: refresh the manifest from the server so newly shipped commands work immediately.
  const remote = await fetchRemoteManifest(client);
  if (!remote) return null;

  const merged = mergeManifests(BUILTIN_MANIFEST, remote, reservedCliNames);
  const found = findManifestEntryByCli(merged, cliName);
  return found ? { entry: found, source: "remote" } : null;
}
