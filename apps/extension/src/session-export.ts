/**
 * Captures a Chrome tab's full authenticated session state (cookies including HttpOnly/CHIPS,
 * localStorage, sessionStorage, and IndexedDB with structured-clone fidelity) for E2EE handoff
 * to Browsish.
 *
 * Host permission is requested strictly per-site inside the user's click gesture via
 * `optional_host_permissions` and kept once granted so subsequent handoffs on the same site
 * don't re-prompt. Pending handoffs are staged in `chrome.storage.session` so approval survives
 * macOS Chrome dismissing the extension popup when showing the native permission sheet.
 */
import type { TabDescriptor } from "@loopin/browser-agent";
import {
  HANDOFF_PROTOCOL_VERSION,
  buildCookieOriginPattern,
  type EncodedStructuredValue,
  type SessionHandoffCookie,
  type SessionHandoffIdbDatabase,
  type SessionHandoffIdbIndex,
  type SessionHandoffIdbRecord,
  type SessionHandoffIdbStore,
  type SessionHandoffPayload,
  type SessionHandoffSameSite,
} from "@loopin/protocol";

/** Total serialized JSON budget for IndexedDB across all databases of an origin (16 MiB). */
export const DEFAULT_MAX_IDB_BYTES = 16 * 1024 * 1024;

/** Session-storage key for a handoff waiting on Chrome's native permission sheet. */
export const PENDING_HANDOFF_STORAGE_KEY = "loopin_pending_browsish_handoff";

/** Pending handoff expires after 2 minutes if the user dismisses or denies Chrome's prompt. */
const PENDING_HANDOFF_TTL_MS = 2 * 60_000;

export interface PendingBrowsishHandoff {
  handoffId: string;
  tab: TabDescriptor;
  pattern: string;
  siteDomain: string;
  stagedAt: number;
}

export interface PageStorageExportResult {
  localStorage: [string, string][];
  sessionStorage: [string, string][];
  indexedDb: SessionHandoffIdbDatabase[];
  warnings: string[];
}

/**
 * Runs inside the target tab's `MAIN` world via `chrome.scripting.executeScript`.
 * MUST remain completely self-contained (zero outer closures or imports).
 */
export async function exportPageStorageAndIdb(
  maxIdbBytes: number,
): Promise<PageStorageExportResult> {
  const TAG_KEY = "$__t";
  const PER_DB_TIMEOUT_MS = 4_000;
  const TOTAL_IDB_TIMEOUT_MS = 8_000;
  const warnings: string[] = [];

  const readWebStorage = (storage: Storage, label: string): [string, string][] => {
    try {
      const entries: [string, string][] = [];
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key === null) continue;
        const val = storage.getItem(key);
        if (val !== null) entries.push([key, val]);
      }
      return entries;
    } catch (err) {
      warnings.push(`Could not read ${label}: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  };

  const stdBase64Encode = (bytes: Uint8Array): string => {
    const chunks: string[] = [];
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      chunks.push(String.fromCharCode(...bytes.subarray(i, i + step)));
    }
    return btoa(chunks.join(""));
  };

  /**
   * Synchronous lower-bound byte estimate for a raw IndexedDB value so huge cache DBs abort
   * mid-cursor before buffering tens of megabytes in memory.
   */
  const estimateMinBytes = (value: unknown, limit: number): number => {
    let total = 0;
    const stack: unknown[] = [value];
    while (stack.length > 0 && total <= limit) {
      const cur = stack.pop();
      if (cur === null || cur === undefined) {
        total += 4;
      } else if (typeof cur === "string") {
        total += cur.length + 2;
      } else if (typeof cur === "number" || typeof cur === "boolean") {
        total += 8;
      } else if (typeof cur === "bigint") {
        total += 24;
      } else if (cur instanceof ArrayBuffer) {
        total += Math.ceil(cur.byteLength / 3) * 4 + 20;
      } else if (ArrayBuffer.isView(cur)) {
        total += Math.ceil(cur.byteLength / 3) * 4 + 28;
      } else if (typeof Blob !== "undefined" && cur instanceof Blob) {
        total += Math.ceil(cur.size / 3) * 4 + 24;
      } else if (cur instanceof Date) {
        total += 24;
      } else if (cur instanceof RegExp) {
        total += cur.source.length + 24;
      } else if (Array.isArray(cur)) {
        total += 2 + cur.length;
        for (let i = 0; i < cur.length; i++) stack.push(cur[i]);
      } else if (cur instanceof Map) {
        total += 24;
        for (const [k, v] of cur.entries()) {
          stack.push(k, v);
        }
      } else if (cur instanceof Set) {
        total += 24;
        for (const item of cur.values()) stack.push(item);
      } else if (typeof cur === "object") {
        const rec = cur as Record<string, unknown>;
        const keys = Object.keys(rec);
        total += 2;
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i]!;
          total += k.length + 4;
          stack.push(rec[k]);
        }
      }
    }
    return total;
  };

  const isThenable = (v: unknown): v is Promise<EncodedStructuredValue> =>
    v !== null && typeof v === "object" && typeof (v as { then?: unknown }).then === "function";

  /**
   * Sync-first structured-clone encoder: avoids allocating Promises/microtasks unless a Blob or
   * File (requiring async `.arrayBuffer()`) is encountered.
   */
  const encodeValue = (
    value: unknown,
    path: string,
  ): EncodedStructuredValue | Promise<EncodedStructuredValue> => {
    if (value === null) return null;
    if (value === undefined) return { [TAG_KEY]: "undef" };
    if (typeof value === "boolean" || typeof value === "string") return value;
    if (typeof value === "number") {
      if (Number.isNaN(value)) return { [TAG_KEY]: "num", v: "NaN" };
      if (value === Infinity) return { [TAG_KEY]: "num", v: "Inf" };
      if (value === -Infinity) return { [TAG_KEY]: "num", v: "-Inf" };
      if (Object.is(value, -0)) return { [TAG_KEY]: "num", v: "-0" };
      return value;
    }
    if (typeof value === "bigint") {
      return { [TAG_KEY]: "bigint", v: value.toString() };
    }
    if (value instanceof Date) {
      const ms = value.getTime();
      return { [TAG_KEY]: "date", v: Number.isNaN(ms) ? null : ms };
    }
    if (value instanceof RegExp) {
      return { [TAG_KEY]: "regexp", s: value.source, f: value.flags };
    }
    if (value instanceof ArrayBuffer) {
      return { [TAG_KEY]: "ab", b64: stdBase64Encode(new Uint8Array(value)) };
    }
    if (ArrayBuffer.isView(value)) {
      const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      return { [TAG_KEY]: "ta", ctor: value.constructor.name, b64: stdBase64Encode(bytes) };
    }
    if (typeof File !== "undefined" && value instanceof File) {
      return value.arrayBuffer().then((buf) => ({
        [TAG_KEY]: "file",
        name: value.name,
        type: value.type,
        lastModified: value.lastModified,
        b64: stdBase64Encode(new Uint8Array(buf)),
      }));
    }
    if (typeof Blob !== "undefined" && value instanceof Blob) {
      return value.arrayBuffer().then((buf) => ({
        [TAG_KEY]: "blob",
        type: value.type,
        b64: stdBase64Encode(new Uint8Array(buf)),
      }));
    }
    if (value instanceof Map) {
      const pairs = Array.from(value.entries());
      const entries: EncodedStructuredValue[] = [];
      for (let i = 0; i < pairs.length; i++) {
        const [k, v] = pairs[i]!;
        const ek = encodeValue(k, `${path}.key`);
        const ev = encodeValue(v, `${path}.val`);
        if (isThenable(ek) || isThenable(ev)) {
          return (async () => {
            entries.push([await ek, await ev]);
            for (let j = i + 1; j < pairs.length; j++) {
              const [nk, nv] = pairs[j]!;
              entries.push([
                await encodeValue(nk, `${path}.key`),
                await encodeValue(nv, `${path}.val`),
              ]);
            }
            return { [TAG_KEY]: "map", entries };
          })();
        }
        entries.push([ek, ev]);
      }
      return { [TAG_KEY]: "map", entries };
    }
    if (value instanceof Set) {
      const items = Array.from(value.values());
      const values: EncodedStructuredValue[] = [];
      for (let i = 0; i < items.length; i++) {
        const ei = encodeValue(items[i], `${path}[]`);
        if (isThenable(ei)) {
          return (async () => {
            values.push(await ei);
            for (let j = i + 1; j < items.length; j++) {
              values.push(await encodeValue(items[j], `${path}[]`));
            }
            return { [TAG_KEY]: "set", values };
          })();
        }
        values.push(ei);
      }
      return { [TAG_KEY]: "set", values };
    }
    if (value instanceof Error) {
      return {
        [TAG_KEY]: "error",
        name: value.name,
        message: value.message,
        ...(typeof value.stack === "string" ? { stack: value.stack } : {}),
      };
    }
    if (typeof CryptoKey !== "undefined" && value instanceof CryptoKey) {
      warnings.push(`Skipped non-transferable CryptoKey at ${path}`);
      return { [TAG_KEY]: "undef" };
    }
    if (Array.isArray(value)) {
      const out: EncodedStructuredValue[] = [];
      for (let i = 0; i < value.length; i++) {
        const item = encodeValue(value[i], `${path}[${i}]`);
        if (isThenable(item)) {
          return (async () => {
            out.push(await item);
            for (let j = i + 1; j < value.length; j++) {
              out.push(await encodeValue(value[j], `${path}[${j}]`));
            }
            return out;
          })();
        }
        out.push(item);
      }
      return out;
    }
    if (typeof value === "object") {
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record);
      if (Object.prototype.hasOwnProperty.call(record, TAG_KEY)) {
        const entries: EncodedStructuredValue[] = [];
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i]!;
          const ev = encodeValue(record[k], `${path}.${k}`);
          if (isThenable(ev)) {
            return (async () => {
              entries.push([k, await ev]);
              for (let j = i + 1; j < keys.length; j++) {
                const nk = keys[j]!;
                entries.push([nk, await encodeValue(record[nk], `${path}.${nk}`)]);
              }
              return { [TAG_KEY]: "obj", entries };
            })();
          }
          entries.push([k, ev]);
        }
        return { [TAG_KEY]: "obj", entries };
      }
      const out: Record<string, EncodedStructuredValue> = {};
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        const ev = encodeValue(record[k], `${path}.${k}`);
        if (isThenable(ev)) {
          return (async () => {
            out[k] = await ev;
            for (let j = i + 1; j < keys.length; j++) {
              const nk = keys[j]!;
              out[nk] = await encodeValue(record[nk], `${path}.${nk}`);
            }
            return out;
          })();
        }
        out[k] = ev;
      }
      return out;
    }
    warnings.push(`Skipped unsupported value (${typeof value}) at ${path}`);
    return { [TAG_KEY]: "undef" };
  };

  const openDb = (name: string, timeoutMs: number): Promise<IDBDatabase> =>
    new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`Timed out opening IndexedDB "${name}"`));
      }, timeoutMs);
      const req = indexedDB.open(name);
      req.onsuccess = () => {
        if (settled) {
          req.result.close();
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(req.result);
      };
      req.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(req.error ?? new Error(`Failed to open IndexedDB "${name}"`));
      };
      req.onblocked = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Opening IndexedDB "${name}" was blocked`));
      };
    });

  const readStoreBounded = (
    store: IDBObjectStore,
    tx: IDBTransaction,
    budgetState: { estimatedBytes: number; maxBytes: number },
    deadlineMs: number,
  ): Promise<{ rows: Array<{ key: IDBValidKey; value: unknown }>; exceeded: boolean; timedOut: boolean }> =>
    new Promise((resolve, reject) => {
      const rows: Array<{ key: IDBValidKey; value: unknown }> = [];
      let settled = false;
      const remainingMs = Math.max(50, deadlineMs - Date.now());
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          tx.abort();
        } catch {
          // Ignore already-finished transaction
        }
        resolve({ rows: [], exceeded: false, timedOut: true });
      }, remainingMs);

      const finish = (result: { rows: Array<{ key: IDBValidKey; value: unknown }>; exceeded: boolean; timedOut: boolean }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      const req = store.openCursor();
      req.onsuccess = () => {
        if (settled) return;
        const cursor = req.result;
        if (!cursor) {
          finish({ rows, exceeded: false, timedOut: false });
          return;
        }
        const key = cursor.primaryKey;
        const value = cursor.value;
        const left = budgetState.maxBytes - budgetState.estimatedBytes;
        const minRowBytes =
          estimateMinBytes(key, left + 1) + estimateMinBytes(value, left + 1) + 32;
        budgetState.estimatedBytes += minRowBytes;
        if (budgetState.estimatedBytes > budgetState.maxBytes) {
          try {
            tx.abort();
          } catch {
            // Ignore already-finished transaction
          }
          finish({ rows: [], exceeded: true, timedOut: false });
          return;
        }
        rows.push({ key, value });
        cursor.continue();
      };
      req.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(req.error ?? new Error(`Failed reading store "${store.name}"`));
      };
    });

  const localStorageEntries = readWebStorage(window.localStorage, "localStorage");
  const sessionStorageEntries = readWebStorage(window.sessionStorage, "sessionStorage");
  const indexedDb: SessionHandoffIdbDatabase[] = [];

  if (typeof indexedDB !== "undefined" && typeof indexedDB.databases === "function") {
    let dbInfos: IDBDatabaseInfo[] = [];
    try {
      dbInfos = await indexedDB.databases();
    } catch (err) {
      warnings.push(
        `Could not list IndexedDB databases: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Process likely-auth databases first so they are captured before any large cache DBs.
    const AUTH_DB_RE = /(auth|firebase|session|token|user|account|identity|login|oidc|cognito)/i;
    dbInfos.sort((a, b) => {
      const aAuth = a.name && AUTH_DB_RE.test(a.name) ? 0 : 1;
      const bAuth = b.name && AUTH_DB_RE.test(b.name) ? 0 : 1;
      return aAuth - bAuth;
    });

    const overallDeadline = Date.now() + TOTAL_IDB_TIMEOUT_MS;
    let usedBytes = 0;
    const candidates: Array<{ name: string; version: number; db: SessionHandoffIdbDatabase; bytes: number }> = [];

    for (const info of dbInfos) {
      if (!info.name) continue;
      const remainingOverall = overallDeadline - Date.now();
      if (remainingOverall <= 0) {
        warnings.push(`Skipped IndexedDB "${info.name}" (IndexedDB capture time budget reached)`);
        continue;
      }
      const dbTimeout = Math.min(PER_DB_TIMEOUT_MS, remainingOverall);
      const dbDeadline = Date.now() + dbTimeout;
      let db: IDBDatabase | null = null;
      try {
        db = await openDb(info.name, dbTimeout);
        const storeNames = Array.from(db.objectStoreNames);
        const stores: SessionHandoffIdbStore[] = [];
        let dbBytes = 0;
        let exceeded = false;
        let timedOut = false;

        if (storeNames.length > 0) {
          // Read raw rows in a single readonly transaction so the transaction never auto-commits
          // while awaiting async Blob/File encoding, aborting early if raw size exceeds budget.
          const rawStores: Array<{
            name: string;
            keyPath: string | string[] | null;
            autoIncrement: boolean;
            indexes: SessionHandoffIdbIndex[];
            rawRows: Array<{ key: IDBValidKey; value: unknown }>;
          }> = [];

          const budgetState = { estimatedBytes: 0, maxBytes: maxIdbBytes };
          const tx = db.transaction(storeNames, "readonly");
          tx.onabort = () => undefined;
          tx.onerror = (event) => event.preventDefault();
          for (const storeName of storeNames) {
            const store = tx.objectStore(storeName);
            const indexes: SessionHandoffIdbIndex[] = [];
            for (const indexName of Array.from(store.indexNames)) {
              const idx = store.index(indexName);
              indexes.push({
                name: idx.name,
                keyPath: Array.isArray(idx.keyPath) ? [...idx.keyPath] : idx.keyPath,
                unique: idx.unique,
                multiEntry: idx.multiEntry,
              });
            }
            const read = await readStoreBounded(store, tx, budgetState, dbDeadline);
            if (read.exceeded) {
              exceeded = true;
              break;
            }
            if (read.timedOut) {
              timedOut = true;
              break;
            }
            rawStores.push({
              name: store.name,
              keyPath:
                store.keyPath === null
                  ? null
                  : Array.isArray(store.keyPath)
                    ? [...store.keyPath]
                    : store.keyPath,
              autoIncrement: store.autoIncrement,
              indexes,
              rawRows: read.rows,
            });
          }

          if (!exceeded && !timedOut) {
            for (const rawStore of rawStores) {
              const records: SessionHandoffIdbRecord[] = [];
              for (let i = 0; i < rawStore.rawRows.length; i++) {
                const row = rawStore.rawRows[i]!;
                const rawKey = encodeValue(row.key, `${info.name}.${rawStore.name}[${i}].key`);
                const rawVal = encodeValue(row.value, `${info.name}.${rawStore.name}[${i}].value`);
                const encodedKey = isThenable(rawKey) ? await rawKey : rawKey;
                const encodedVal = isThenable(rawVal) ? await rawVal : rawVal;
                const recordSize = JSON.stringify(encodedKey).length + JSON.stringify(encodedVal).length + 32;
                dbBytes += recordSize;
                if (dbBytes > maxIdbBytes) {
                  exceeded = true;
                  break;
                }
                records.push({ key: encodedKey, value: encodedVal });
              }
              if (exceeded) break;
              stores.push({
                name: rawStore.name,
                keyPath: rawStore.keyPath,
                autoIncrement: rawStore.autoIncrement,
                indexes: rawStore.indexes,
                records,
              });
            }
          }
        }

        if (timedOut) {
          warnings.push(`Skipped IndexedDB "${info.name}" (timed out reading database)`);
        } else if (exceeded) {
          warnings.push(
            `Skipped IndexedDB "${info.name}" (exceeds ${Math.round(maxIdbBytes / (1024 * 1024))} MB transfer budget)`,
          );
        } else {
          candidates.push({
            name: db.name,
            version: db.version,
            db: { name: db.name, version: db.version, stores },
            bytes: dbBytes,
          });
        }
      } catch (err) {
        warnings.push(
          `Skipped IndexedDB "${info.name}": ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        db?.close();
      }
    }

    // Prioritize smaller databases first (auth DBs like firebaseLocalStorageDb are typically a few KB).
    candidates.sort((a, b) => a.bytes - b.bytes);
    for (const candidate of candidates) {
      if (usedBytes + candidate.bytes > maxIdbBytes) {
        warnings.push(
          `Skipped IndexedDB "${candidate.name}" (total IndexedDB transfer budget reached)`,
        );
        continue;
      }
      usedBytes += candidate.bytes;
      indexedDb.push(candidate.db);
    }
  }

  return {
    localStorage: localStorageEntries,
    sessionStorage: sessionStorageEntries,
    indexedDb,
    warnings,
  };
}

function normalizeSameSite(value: chrome.cookies.Cookie["sameSite"] | undefined): SessionHandoffSameSite {
  switch (value) {
    case "no_restriction":
    case "lax":
    case "strict":
    case "unspecified":
      return value;
    default:
      return "unspecified";
  }
}

function toHandoffCookie(cookie: chrome.cookies.Cookie): SessionHandoffCookie {
  const partitionKey = (
    cookie as chrome.cookies.Cookie & {
      partitionKey?: { topLevelSite?: string; hasCrossSiteAncestor?: boolean };
    }
  ).partitionKey;
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    hostOnly: cookie.hostOnly,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: normalizeSameSite(cookie.sameSite),
    session: cookie.session,
    ...(!cookie.session && typeof cookie.expirationDate === "number"
      ? { expirationDate: cookie.expirationDate }
      : {}),
    ...(partitionKey?.topLevelSite
      ? {
          partitionTopLevelSite: partitionKey.topLevelSite,
          ...(typeof partitionKey.hasCrossSiteAncestor === "boolean"
            ? { partitionHasCrossSiteAncestor: partitionKey.hasCrossSiteAncestor }
            : {}),
        }
      : {}),
  };
}

async function resolveTabCookieStoreId(tabId: number): Promise<string | undefined> {
  if (typeof chrome.cookies?.getAllCookieStores !== "function") return undefined;
  try {
    const stores = await chrome.cookies.getAllCookieStores();
    return stores.find((s) => s.tabIds.includes(tabId))?.id;
  } catch {
    return undefined;
  }
}

async function readTabCookies(url: string, tabId: number): Promise<SessionHandoffCookie[]> {
  const storeId = await resolveTabCookieStoreId(tabId);
  const baseDetails: chrome.cookies.GetAllDetails = { url, ...(storeId ? { storeId } : {}) };
  const unpartitioned = await chrome.cookies.getAll(baseDetails);

  let partitioned: chrome.cookies.Cookie[] = [];
  try {
    partitioned = await chrome.cookies.getAll({
      ...baseDetails,
      partitionKey: {},
    } as chrome.cookies.GetAllDetails);
  } catch {
    // Older Chromium builds without CHIPS partitionKey filtering
  }

  const seen = new Set<string>();
  const merged: SessionHandoffCookie[] = [];
  for (const raw of [...unpartitioned, ...partitioned]) {
    const mapped = toHandoffCookie(raw);
    const dedupeKey = [
      mapped.name,
      mapped.domain,
      mapped.path,
      mapped.partitionTopLevelSite ?? "",
      String(mapped.partitionHasCrossSiteAncestor ?? ""),
    ].join("\0");
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    merged.push(mapped);
  }
  return merged;
}

export async function checkChromeCookiePermission(url: string): Promise<{
  granted: boolean;
  pattern: string;
  siteDomain: string;
}> {
  const { pattern, siteDomain } = buildCookieOriginPattern(url);
  const granted = await chrome.permissions.contains({ origins: [pattern] });
  return { granted, pattern, siteDomain };
}

export async function stagePendingBrowsishHandoff(pending: PendingBrowsishHandoff): Promise<void> {
  await chrome.storage.session.set({ [PENDING_HANDOFF_STORAGE_KEY]: pending });
}

export async function clearPendingBrowsishHandoff(handoffId?: string): Promise<void> {
  if (!handoffId) {
    await chrome.storage.session.remove(PENDING_HANDOFF_STORAGE_KEY);
    return;
  }
  const stored = (await chrome.storage.session.get(PENDING_HANDOFF_STORAGE_KEY))[
    PENDING_HANDOFF_STORAGE_KEY
  ] as PendingBrowsishHandoff | undefined;
  if (stored?.handoffId === handoffId) {
    await chrome.storage.session.remove(PENDING_HANDOFF_STORAGE_KEY);
  }
}

/**
 * Atomically claims a staged pending handoff from `chrome.storage.session` if it is fresh and
 * (when `requireGranted` is true) its site origin permission is now granted.
 */
export async function claimPendingBrowsishHandoff(
  options: { requireGranted?: boolean; now?: number } = {},
): Promise<PendingBrowsishHandoff | null> {
  const stored = (await chrome.storage.session.get(PENDING_HANDOFF_STORAGE_KEY))[
    PENDING_HANDOFF_STORAGE_KEY
  ] as PendingBrowsishHandoff | undefined;
  if (!stored || typeof stored.handoffId !== "string" || typeof stored.pattern !== "string") {
    return null;
  }
  const now = options.now ?? Date.now();
  if (now - stored.stagedAt > PENDING_HANDOFF_TTL_MS) {
    await chrome.storage.session.remove(PENDING_HANDOFF_STORAGE_KEY);
    return null;
  }
  if (options.requireGranted) {
    const granted = await chrome.permissions.contains({ origins: [stored.pattern] });
    if (!granted) return null;
  }
  await chrome.storage.session.remove(PENDING_HANDOFF_STORAGE_KEY);
  return stored;
}

/**
 * Captures the tab's cookies + Web Storage + IndexedDB in the background service worker.
 * Requires the site's optional host permission to already be granted (and keeps it granted so
 * future handoffs on the same site do not re-prompt).
 */
export async function captureChromeTabSession(
  tab: TabDescriptor,
  options: { maxIdbBytes?: number } = {},
): Promise<SessionHandoffPayload> {
  if (!tab.url) {
    throw new Error("Open a website tab first to send it to Browsish.");
  }
  const { origin, pattern, siteDomain } = buildCookieOriginPattern(tab.url);

  const granted = await chrome.permissions.contains({ origins: [pattern] });
  if (!granted) {
    throw new Error(`Cookie access for ${siteDomain} has not been granted yet.`);
  }

  let cookies: SessionHandoffCookie[];
  let scriptResult: chrome.scripting.InjectionResult<PageStorageExportResult> | undefined;
  try {
    const [rawCookies, results] = await Promise.all([
      readTabCookies(tab.url, tab.tabId),
      chrome.scripting.executeScript({
        target: { tabId: tab.tabId },
        world: "MAIN",
        func: exportPageStorageAndIdb,
        args: [options.maxIdbBytes ?? DEFAULT_MAX_IDB_BYTES],
      }),
    ]);
    cookies = rawCookies;
    scriptResult = results[0];
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/no tab with id|tab was closed/i.test(message)) {
      throw new Error("The original tab was closed. Re-open the site and try again.");
    }
    throw err;
  }

  const exported: PageStorageExportResult = scriptResult?.result ?? {
    localStorage: [],
    sessionStorage: [],
    indexedDb: [],
    warnings: ["Could not read page storage; only cookies were exported."],
  };

  return {
    v: HANDOFF_PROTOCOL_VERSION,
    ts: Date.now(),
    url: tab.url,
    origin,
    ...(tab.title ? { title: tab.title } : {}),
    cookies,
    localStorage: exported.localStorage,
    sessionStorage: exported.sessionStorage,
    indexedDb: exported.indexedDb,
    ...(exported.warnings.length > 0 ? { warnings: exported.warnings } : {}),
  };
}
