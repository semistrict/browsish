import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFileKeyValueStorage } from "../src/file-storage";
import { defaultBrowserProfileDir } from "../src/profile";
import { loadBrowserSession, saveBrowserSession } from "../src/session-store";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "loopin-desktop-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("createFileKeyValueStorage", () => {
  it("persists values across instances and notifies on real changes", async () => {
    const dir = makeTempDir();
    const path = join(dir, "storage.json");
    const changed: string[][] = [];

    const s1 = createFileKeyValueStorage(path, (keys) => changed.push(keys));
    await s1.set({ token: "abc", nested: { count: 2 }, ignored: undefined });
    await s1.set({ token: "abc" }); // no-op should not emit
    expect(changed).toEqual([["token", "nested"]]);

    const s2 = createFileKeyValueStorage(path);
    expect(await s2.get(["token", "nested", "missing"])).toEqual({
      token: "abc",
      nested: { count: 2 },
    });

    await s2.remove(["token"]);
    const s3 = createFileKeyValueStorage(path);
    expect(await s3.get(["token", "nested"])).toEqual({ nested: { count: 2 } });
  });
});

describe("session-store & profile", () => {
  it("persists only restorable http(s) URLs", () => {
    const dir = makeTempDir();
    const path = join(dir, "session.json");
    saveBrowserSession(path, ["about:blank", "https://example.com/", "http://localhost:3000/app", "loopin://app/chrome.html"]);
    expect(loadBrowserSession(path)).toEqual({
      urls: ["https://example.com/", "http://localhost:3000/app"],
    });
  });

  it("computes platform-specific profile directories", () => {
    expect(defaultBrowserProfileDir(undefined, {}, "darwin")).toMatch(/Library\/Application Support\/Loopin\/browser$/);
    expect(defaultBrowserProfileDir("work", {}, "darwin")).toMatch(/profiles\/work$/);
    expect(defaultBrowserProfileDir(undefined, { LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local" }, "win32")).toContain(
      "Loopin",
    );
    expect(defaultBrowserProfileDir(undefined, { XDG_DATA_HOME: "/tmp/xdg" }, "linux")).toBe("/tmp/xdg/loopin/browser");
    expect(defaultBrowserProfileDir("dev", { LOOPIN_BROWSER_PROFILE_DIR: "/custom/dir" }, "linux")).toBe("/custom/dir");
  });
});
