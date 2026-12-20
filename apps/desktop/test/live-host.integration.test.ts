import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PAGE_RUNTIME_VERSION, startAgent } from "@loopin/browser-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDesktopPlatform } from "../src/desktop-platform";
import { createFileKeyValueStorage } from "../src/file-storage";
import { hostBinaryName } from "../src/host-binary";
import { launchDesktopBrowser } from "../src/launch";

const repoRoot = resolve(import.meta.dirname, "../../..");
const uiDir = resolve(import.meta.dirname, "../dist");

function findBuiltHostBinary(): string | null {
  const name = hostBinaryName();
  for (const profile of ["release", "debug"]) {
    const candidate = join(repoRoot, "target", profile, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const hostBinary = findBuiltHostBinary();
const hasAssets = existsSync(join(uiDir, "chrome.html")) && existsSync(join(uiDir, "page-runtime.js"));
const canRunLive = Boolean(hostBinary && hasAssets && process.platform === "darwin");

async function waitFor<T>(fn: () => Promise<T>, predicate: (val: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const start = Date.now();
  let last: T | undefined;
  let lastErr: unknown;
  while (Date.now() - start < timeoutMs) {
    try {
      const val = await fn();
      last = val;
      if (predicate(val)) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (lastErr) throw lastErr;
  throw new Error(`Timed out after ${timeoutMs}ms; last value: ${JSON.stringify(last)}`);
}

describe.skipIf(!canRunLive)("live loopin-host end-to-end integration", () => {
  let serverA: Server;
  let serverB: Server;
  let originA = "";
  let originB = "";
  const tempDirs: string[] = [];

  beforeAll(async () => {
    serverB = createServer((req, res) => {
      if (req.url === "/frame") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Child Frame</title></head><body><p id="child-msg">Hello from origin B</p></body></html>`);
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolveListen) => serverB.listen(0, "127.0.0.1", resolveListen));
    const portB = (serverB.address() as AddressInfo).port;
    originB = `http://127.0.0.1:${portB}`;

    serverA = createServer((req, res) => {
      if (req.url === "/set-session") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Set-Cookie": "loopin_sess=persisted_token_99; Max-Age=86400; Path=/",
        });
        res.end(`<!doctype html><html><head><title>Session Page</title></head><body>
          <h1>Login Complete</h1>
          <button id="inc">Click me</button>
          <span id="count">0</span>
          <iframe src="${originB}/frame" width="300" height="80"></iframe>
          <script>
            localStorage.setItem("loopin_theme", "midnight");
            let n = 0;
            document.getElementById("inc").addEventListener("click", () => {
              n += 1;
              document.getElementById("count").textContent = String(n);
            });
          </script>
        </body></html>`);
        return;
      }
      if (req.url === "/check-session") {
        const cookieHeader = req.headers.cookie ?? "";
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Check Session</title></head><body>
          <pre id="server-cookie">${cookieHeader}</pre>
        </body></html>`);
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolveListen) => serverA.listen(0, "127.0.0.1", resolveListen));
    const portA = (serverA.address() as AddressInfo).port;
    originA = `http://127.0.0.1:${portA}`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => serverA?.close(() => r()));
    await new Promise<void>((r) => serverB?.close(() => r()));
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("persists cookies, localStorage, and tabs across restarts; runs subframe eval, screenshots, and page-runtime snapshot/click", async () => {
    const profileDir = mkdtempSync(join(tmpdir(), "loopin-live-profile-"));
    tempDirs.push(profileDir);

    // --- Launch 1: browse, set persistent cookie + localStorage, test frames, screenshots, agent runtime ---
    const run1 = await launchDesktopBrowser({
      binaryPath: hostBinary!,
      uiDir,
      profileDir,
      urls: [`${originA}/set-session`],
      noRestore: true,
      hidden: true,
    });

    try {
      const tabs = await run1.host.call("tabs.list");
      expect(tabs).toHaveLength(1);
      const tabId = tabs[0]!.tabId;

      // Wait for page load + script execution
      await waitFor(
        () =>
          run1.host.call("tabs.evaluate", {
            tabId,
            body: `return { title: document.title, theme: localStorage.getItem("loopin_theme"), cookie: document.cookie };`,
            args: {},
          }),
        (val) =>
          Boolean(
            val &&
              typeof val === "object" &&
              (val as Record<string, unknown>).title === "Session Page" &&
              (val as Record<string, unknown>).theme === "midnight",
          ),
      );

      // Verify async eval with arguments and Promise return
      const sum = await run1.host.call("tabs.evaluate", {
        tabId,
        body: `return await Promise.resolve(a + b.n);`,
        args: { a: 40, b: { n: 2 } },
      });
      expect(sum).toBe(42);

      // Verify JS error classification
      await expect(
        run1.host.call("tabs.evaluate", {
          tabId,
          body: `throw new Error("kaboom-test");`,
          args: {},
        }),
      ).rejects.toThrow(/JavaScript exception in tab \d+: .*kaboom-test/);

      // Verify cross-origin subframe registration + evaluation
      const frames = await waitFor(
        () => run1.host.call("tabs.frames", { tabId }),
        (list) => list.length >= 2,
      );
      expect(frames[0]).toBe(0);
      const childFrameId = frames[1]!;
      const childData = (await run1.host.call("tabs.evaluate", {
        tabId,
        frameId: childFrameId,
        body: `return { origin: location.origin, text: document.getElementById("child-msg")?.textContent };`,
        args: {},
      })) as { origin: string; text: string };
      expect(childData).toEqual({ origin: originB, text: "Hello from origin B" });

      // Verify PNG & JPEG viewport screenshots
      const png = await run1.host.call("tabs.screenshot", { tabId, format: "png" });
      const pngBuf = Buffer.from(png.base64, "base64");
      expect(pngBuf.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      const jpeg = await run1.host.call("tabs.screenshot", { tabId, format: "jpeg", quality: 85 });
      const jpegBuf = Buffer.from(jpeg.base64, "base64");
      expect(jpegBuf.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));

      // Verify full @loopin/browser-agent page-runtime injection, snapshot, and click
      const storage = createFileKeyValueStorage(join(profileDir, "test-storage.json"));
      const platform = createDesktopPlatform({
        bridge: run1.host,
        storage,
        loadPageRuntime: () => readFile(join(uiDir, "page-runtime.js"), "utf8"),
      });
      const agent = startAgent(platform);
      try {
        const injectedFrames = await platform.scripting.ensureAllFrames!(tabId, PAGE_RUNTIME_VERSION);
        expect(injectedFrames.length).toBeGreaterThanOrEqual(2);
        const snap = (await platform.scripting.callRuntime(tabId, "snapshot", [false, null], "error", 0)) as {
          ok: true;
          result: { yaml: string };
        };
        expect(snap.ok).toBe(true);
        expect(snap.result.yaml).toContain("Click me");

        const refMatch = snap.result.yaml.match(/button "Click me" \[ref=(e\d+)\]/);
        expect(refMatch).toBeTruthy();
        await platform.scripting.callRuntime(tabId, "click", [refMatch![1], false, "Click me", null], "error", 0);

        const countText = await run1.host.call("tabs.evaluate", {
          tabId,
          body: `return document.getElementById("count")?.textContent;`,
          args: {},
        });
        expect(countText).toBe("1");
      } finally {
        agent.stop();
      }

      // Create a second tab and navigate it so session restore persists multiple tabs
      const tab2 = await run1.host.call("tabs.create", { url: `${originA}/check-session`, active: false });
      expect(tab2.active).toBe(false);
    } finally {
      await run1.close();
    }

    // --- Launch 2: brand new process, same profileDir -> verify cookies, localStorage, and tabs persisted ---
    const run2 = await launchDesktopBrowser({
      binaryPath: hostBinary!,
      uiDir,
      profileDir,
      hidden: true,
    });

    try {
      const restoredTabs = await run2.host.call("tabs.list");
      expect(restoredTabs.map((t) => t.url)).toEqual([`${originA}/set-session`, `${originA}/check-session`]);

      const checkTabId = restoredTabs[1]!.tabId;
      await run2.host.call("tabs.navigate", { tabId: checkTabId, url: `${originA}/check-session` });

      const persisted = (await waitFor(
        () =>
          run2.host.call("tabs.evaluate", {
            tabId: checkTabId,
            body: `return {
              title: document.title,
              serverCookie: document.getElementById("server-cookie")?.textContent ?? "",
              clientCookie: document.cookie,
              theme: localStorage.getItem("loopin_theme"),
            };`,
            args: {},
          }),
        (val) => Boolean(val && typeof val === "object" && (val as Record<string, unknown>).title === "Check Session"),
      )) as { title: string; serverCookie: string; clientCookie: string; theme: string | null };

      expect(persisted.serverCookie).toContain("loopin_sess=persisted_token_99");
      expect(persisted.clientCookie).toContain("loopin_sess=persisted_token_99");
      expect(persisted.theme).toBe("midnight");
    } finally {
      await run2.close();
    }
  }, 30_000);
});
