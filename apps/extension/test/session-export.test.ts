import { decodeStructuredValue } from "@loopin/protocol";
import { chromium, type Browser } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  PENDING_HANDOFF_STORAGE_KEY,
  captureChromeTabSession,
  claimPendingBrowsishHandoff,
  exportPageStorageAndIdb,
  stagePendingBrowsishHandoff,
} from "../src/session-export";

describe("captureChromeTabSession (Chrome permissions + cookies + scripting)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads cookies + storage once permission is granted and keeps the permission without revoking", async () => {
    const permissions = {
      contains: vi.fn(async () => true),
      remove: vi.fn(async () => true),
    };
    const cookies = {
      getAllCookieStores: vi.fn(async () => [{ id: "store-0", tabIds: [11] }]),
      getAll: vi.fn(async (details: { partitionKey?: unknown }) =>
        details.partitionKey
          ? [
              {
                name: "chip",
                value: "p1",
                domain: "app.example.com",
                hostOnly: true,
                path: "/",
                secure: true,
                httpOnly: true,
                sameSite: "no_restriction",
                session: true,
                partitionKey: { topLevelSite: "https://example.com", hasCrossSiteAncestor: false },
              },
            ]
          : [
              {
                name: "sid",
                value: "abc",
                domain: ".example.com",
                hostOnly: false,
                path: "/",
                secure: true,
                httpOnly: true,
                sameSite: "lax",
                session: false,
                expirationDate: 1_900_000_000,
              },
            ],
      ),
    };
    const scripting = {
      executeScript: vi.fn(async () => [
        {
          result: {
            localStorage: [["k", "v"]],
            sessionStorage: [["s", "1"]],
            indexedDb: [],
            warnings: [],
          },
        },
      ]),
    };
    vi.stubGlobal("chrome", { permissions, cookies, scripting });

    const payload = await captureChromeTabSession({
      tabId: 11,
      windowId: 1,
      url: "https://app.example.com/dashboard",
      title: "Dashboard",
    });

    expect(permissions.contains).toHaveBeenCalledWith({ origins: ["*://*.example.com/*"] });
    expect(permissions.remove).not.toHaveBeenCalled();
    expect(payload.origin).toBe("https://app.example.com");
    expect(payload.cookies).toHaveLength(2);
    expect(payload.cookies[0]).toMatchObject({
      name: "sid",
      domain: ".example.com",
      httpOnly: true,
      expirationDate: 1_900_000_000,
    });
    expect(payload.cookies[1]).toMatchObject({
      name: "chip",
      partitionTopLevelSite: "https://example.com",
      partitionHasCrossSiteAncestor: false,
    });
    expect(payload.localStorage).toEqual([["k", "v"]]);
    expect(payload.sessionStorage).toEqual([["s", "1"]]);
  });

  it("throws cleanly if cookie permission has not been granted yet", async () => {
    const permissions = {
      contains: vi.fn(async () => false),
    };
    vi.stubGlobal("chrome", { permissions });

    await expect(
      captureChromeTabSession({
        tabId: 11,
        windowId: 1,
        url: "https://app.example.com/dashboard",
      }),
    ).rejects.toThrow(/not been granted/i);
  });

  it("throws a clear error if the original tab was closed before capture", async () => {
    vi.stubGlobal("chrome", {
      permissions: { contains: vi.fn(async () => true) },
      cookies: {
        getAllCookieStores: vi.fn(async () => []),
        getAll: vi.fn(async () => []),
      },
      scripting: {
        executeScript: vi.fn(async () => {
          throw new Error("No tab with id: 11.");
        }),
      },
    });

    await expect(
      captureChromeTabSession({
        tabId: 11,
        windowId: 1,
        url: "https://app.example.com/dashboard",
      }),
    ).rejects.toThrow(/original tab was closed/i);
  });

  it("stages and atomically claims a pending handoff once permission is granted", async () => {
    const sessionData: Record<string, unknown> = {};
    let granted = false;
    vi.stubGlobal("chrome", {
      permissions: {
        contains: vi.fn(async () => granted),
      },
      storage: {
        session: {
          get: vi.fn(async (key: string) => (key in sessionData ? { [key]: sessionData[key] } : {})),
          set: vi.fn(async (items: Record<string, unknown>) => Object.assign(sessionData, items)),
          remove: vi.fn(async (key: string) => {
            delete sessionData[key];
          }),
        },
      },
    });

    await stagePendingBrowsishHandoff({
      handoffId: "h1",
      tab: { tabId: 11, windowId: 1, url: "https://app.example.com/dashboard", title: "Dashboard" },
      pattern: "*://*.example.com/*",
      siteDomain: "example.com",
      stagedAt: 1000,
    });

    // Not yet granted -> does not claim or remove
    expect(await claimPendingBrowsishHandoff({ requireGranted: true, now: 2000 })).toBeNull();
    expect(sessionData[PENDING_HANDOFF_STORAGE_KEY]).toBeDefined();

    // Once granted -> claims once and deletes from session storage
    granted = true;
    const claimed = await claimPendingBrowsishHandoff({ requireGranted: true, now: 2000 });
    expect(claimed?.handoffId).toBe("h1");
    expect(await claimPendingBrowsishHandoff({ requireGranted: true, now: 2000 })).toBeNull();
  });
});

describe("exportPageStorageAndIdb in real Chromium", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
  });

  it("exports localStorage, sessionStorage, and IndexedDB with structured-clone types and size cap", async () => {
    const page = await browser.newPage();
    await page.route("https://handoff.test/**", (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><p>ok</p>" }),
    );
    await page.goto("https://handoff.test/app");

    await page.evaluate(async () => {
      localStorage.setItem("auth_user", "alice");
      sessionStorage.setItem("csrf", "tok_42");

      // Small auth DB with rich structured-clone types + index
      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.open("firebaseLocalStorageDb", 2);
        req.onupgradeneeded = () => {
          const db = req.result;
          const store = db.createObjectStore("firebaseLocalStorage", { keyPath: "fbase_key" });
          store.createIndex("by_uid", "uid", { unique: false });
        };
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("firebaseLocalStorage", "readwrite");
          tx.objectStore("firebaseLocalStorage").put({
            fbase_key: "firebase:authUser:default",
            uid: "u_alice",
            issuedAt: new Date("2026-05-01T12:00:00.000Z"),
            rawBytes: new Uint8Array([7, 8, 9]),
            meta: new Map([["scope", "all"]]),
            tags: new Set(["pro", "beta"]),
            blob: new Blob(["hello"], { type: "text/plain" }),
          });
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      });

      // Oversized cache DB that should be skipped when budget is tight
      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.open("hugeCacheDb", 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore("blobs");
        };
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("blobs", "readwrite");
          tx.objectStore("blobs").put("x".repeat(50_000), "big");
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      });
    });

    // Run exportPageStorageAndIdb directly inside the page with a 10 KB IDB budget
    const exported = await page.evaluate(exportPageStorageAndIdb, 10_000);
    await page.close();

    expect(exported.localStorage).toEqual([["auth_user", "alice"]]);
    expect(exported.sessionStorage).toEqual([["csrf", "tok_42"]]);
    expect(exported.indexedDb.map((d) => d.name)).toEqual(["firebaseLocalStorageDb"]);
    expect(exported.warnings.some((w) => w.includes("hugeCacheDb"))).toBe(true);

    const db = exported.indexedDb[0]!;
    expect(db.version).toBe(2);
    expect(db.stores[0]!.keyPath).toBe("fbase_key");
    expect(db.stores[0]!.indexes).toEqual([
      { name: "by_uid", keyPath: "uid", unique: false, multiEntry: false },
    ]);

    const decoded = decodeStructuredValue(db.stores[0]!.records[0]!.value) as {
      fbase_key: string;
      uid: string;
      issuedAt: Date;
      rawBytes: Uint8Array;
      meta: Map<string, string>;
      tags: Set<string>;
      blob: Blob;
    };
    expect(decoded.fbase_key).toBe("firebase:authUser:default");
    expect(decoded.issuedAt).toBeInstanceOf(Date);
    expect(decoded.issuedAt.toISOString()).toBe("2026-05-01T12:00:00.000Z");
    expect(Array.from(decoded.rawBytes)).toEqual([7, 8, 9]);
    expect(decoded.meta.get("scope")).toBe("all");
    expect(Array.from(decoded.tags)).toEqual(["pro", "beta"]);
    expect(await decoded.blob.text()).toBe("hello");
  });
});
