import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { KeyValueStorage } from "@loopin/browser-agent";

function toJsonValue(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

function writePrivateJsonAtomic(filePath: string, data: Record<string, unknown>): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const content = `${JSON.stringify(data, null, 2)}\n`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Best-effort on Windows.
  }
  renameSync(tmpPath, filePath);
}

/**
 * Persistent JSON key/value storage (mode 0600) backing `@loopin/browser-agent` in the desktop host.
 */
export function createFileKeyValueStorage(
  filePath: string,
  onChanged?: (changedKeys: string[]) => void,
): KeyValueStorage {
  let state: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        state = raw as Record<string, unknown>;
      }
    } catch {
      state = {};
    }
  }

  return {
    async get(keys) {
      const result: Record<string, unknown> = {};
      for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(state, key)) {
          result[key] = toJsonValue(state[key]);
        }
      }
      return result;
    },

    async set(items) {
      const changed: string[] = [];
      for (const [key, rawValue] of Object.entries(items)) {
        if (rawValue === undefined) continue;
        const nextVal = toJsonValue(rawValue);
        const prevSerialized = Object.prototype.hasOwnProperty.call(state, key)
          ? JSON.stringify(state[key])
          : undefined;
        const nextSerialized = JSON.stringify(nextVal);
        if (prevSerialized !== nextSerialized) {
          state[key] = nextVal;
          changed.push(key);
        }
      }
      if (changed.length > 0) {
        writePrivateJsonAtomic(filePath, state);
        onChanged?.(changed);
      }
    },

    async remove(keys) {
      const changed: string[] = [];
      for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(state, key)) {
          delete state[key];
          changed.push(key);
        }
      }
      if (changed.length > 0) {
        writePrivateJsonAtomic(filePath, state);
        onChanged?.(changed);
      }
    },
  };
}
