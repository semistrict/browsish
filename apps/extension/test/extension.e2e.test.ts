/**
 * Real Chrome extension E2E tests: loads the built MV3 extension into headless Chromium
 * (`--load-extension`, `channel: "chromium"`) and exercises real `activeTab` (via CDP
 * `Extensions.triggerAction`), real `chrome.scripting.executeScript({ allFrames: true })`,
 * real `page-runtime.js` injection across same-origin and 2-level nested cross-origin iframes,
 * and the real `chrome-extension://<id>/popup.html` confirm-first permission flow.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type BrowserContext, type Worker } from "playwright-core";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PAGE_RUNTIME_VERSION,
  stitchFrameSnapshots,
  type FrameSnapshotData,
} from "@loopin/browser-agent";

interface FixtureServers {
  topOrigin: string;
  midOrigin: string;
  innerOrigin: string;
  close(): void;
}

async function startFixtureServers(): Promise<FixtureServers> {
  const servers: Server[] = [];
  const listen = async (handler: (path: string) => string): Promise<string> => {
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(handler(path));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    servers.push(server);
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected numeric port");
    return `http://127.0.0.1:${addr.port}`;
  };

  const innerOrigin = await listen(
    () => `<!doctype html>
      <html><body>
        <form id="case-form">
          <label>GKE Cluster Name <input id="cluster" type="text" /></label>
          <button id="create" type="button">Create Case</button>
          <p id="case-out">idle</p>
        </form>
        <script>
          document.getElementById("create").addEventListener("click", () => {
            document.getElementById("case-out").textContent =
              "Created: " + document.getElementById("cluster").value;
          });
        </script>
      </body></html>`,
  );

  const midOrigin = await listen(
    () => `<!doctype html>
      <html><body>
        <h2>Embedded Portal</h2>
        <iframe id="inner-frame" src="${innerOrigin}/form" width="480" height="220"></iframe>
      </body></html>`,
  );

  const topOrigin = await listen((path) => {
    if (path === "/same") {
      return `<!doctype html>
        <html><body>
          <button id="same-btn" type="button">Same-Origin Ping</button>
          <p id="same-out">unclicked</p>
          <script>
            document.getElementById("same-btn").addEventListener("click", () => {
              document.getElementById("same-out").textContent = "pong";
            });
          </script>
        </body></html>`;
    }
    return `<!doctype html>
      <html><head><title>Cloud Console</title></head><body>
        <h1>Support</h1>
        <iframe id="same-frame" src="/same" width="320" height="120"></iframe>
        <iframe id="portal-frame" src="${midOrigin}/embed" width="560" height="300"></iframe>
      </body></html>`;
  });

  return {
    topOrigin,
    midOrigin,
    innerOrigin,
    close() {
      for (const s of servers) s.close();
    },
  };
}

async function launchExtension(extPath: string): Promise<{
  ctx: BrowserContext;
  sw: Worker;
  extId: string;
  cleanup: () => Promise<void>;
}> {
  const userDataDir = mkdtempSync(join(tmpdir(), "loopin-ext-profile-"));
  const ctx = await chromium.launchPersistentContext(userDataDir, {
    channel: "chromium",
    headless: true,
    args: [
      `--disable-extensions-except=${extPath}`,
      `--load-extension=${extPath}`,
      "--enable-unsafe-extension-debugging",
      "--no-sandbox",
    ],
  });
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 15_000 });
  const extId = new URL(sw.url()).host;
  return {
    ctx,
    sw,
    extId,
    async cleanup() {
      await ctx.close();
      rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

async function triggerRealActiveTab(ctx: BrowserContext, extId: string, pageUrl: string): Promise<void> {
  const browser = ctx.browser();
  if (!browser) throw new Error("Browser handle unavailable");
  const browserCdp = await browser.newBrowserCDPSession();
  try {
    const { targetInfos } = (await browserCdp.send("Target.getTargets", {
      filter: [{ type: "tab" }],
    })) as { targetInfos: Array<{ targetId: string; type: string; url: string }> };
    const tabTarget = targetInfos.find((t) => t.type === "tab" && t.url === pageUrl);
    if (!tabTarget) {
      throw new Error(`No tab target for ${pageUrl}; got ${JSON.stringify(targetInfos)}`);
    }
    await browserCdp.send("Extensions.triggerAction", { id: extId, targetId: tabTarget.targetId });
  } finally {
    await browserCdp.detach();
  }
}

let builtExtDir: string;
let fixtures: FixtureServers;

beforeAll(async () => {
  const root = resolve(import.meta.dirname, "..");
  builtExtDir = mkdtempSync(join(tmpdir(), "loopin-ext-e2e-build-"));
  await build({
    root,
    configFile: join(root, "vite.config.ts"),
    logLevel: "silent",
    build: { outDir: builtExtDir, emptyOutDir: true, sourcemap: false },
  });
  await build({
    root,
    configFile: join(root, "vite.page-runtime.config.ts"),
    logLevel: "silent",
    build: { outDir: builtExtDir, emptyOutDir: false, sourcemap: false },
  });
  fixtures = await startFixtureServers();
}, 60_000);

afterAll(() => {
  fixtures?.close();
  if (builtExtDir) rmSync(builtExtDir, { recursive: true, force: true });
});

describe("Real Chrome extension E2E (--load-extension in Chromium)", () => {
  it(
    "grants real activeTab for top + same-origin iframe, skips cross-origin iframe, and confirms in popup before requesting",
    async () => {
      const { ctx, sw, extId, cleanup } = await launchExtension(builtExtDir);
      try {
        // 1. Unmodified manifest starts with zero install-time host permissions.
        const initialPerms = await sw.evaluate(() => chrome.permissions.getAll());
        expect(initialPerms.origins ?? []).toEqual([]);
        expect(initialPerms.permissions).toEqual(expect.arrayContaining(["activeTab", "scripting"]));

        const page = await ctx.newPage();
        const topUrl = `${fixtures.topOrigin}/`;
        await page.goto(topUrl, { waitUntil: "networkidle" });
        await page.bringToFront();

        const tabId = await sw.evaluate(async () => {
          const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
          return tabs[0]?.id;
        });
        expect(typeof tabId).toBe("number");

        // 2. Before activeTab is triggered, Chrome refuses executeScript on the tab.
        const beforeGrant = await sw.evaluate(async (tid) => {
          try {
            await chrome.scripting.executeScript({ target: { tabId: tid }, func: () => location.origin });
            return { ok: true };
          } catch (err) {
            return { ok: false, message: String(err) };
          }
        }, tabId!);
        expect(beforeGrant.ok).toBe(false);
        expect(beforeGrant.message).toMatch(/Cannot access|permission/i);

        // 3. Trigger real activeTab (equivalent to clicking the extension toolbar icon).
        await triggerRealActiveTab(ctx, extId, topUrl);

        // 4. Real chrome.scripting.executeScript({ allFrames: true }) injects into top + same-origin iframe,
        //    and Chrome skips cross-origin subframes (midOrigin & innerOrigin).
        const origins = await sw.evaluate(async (tid) => {
          const results = await chrome.scripting.executeScript({
            target: { tabId: tid, allFrames: true },
            func: () => ({ origin: location.origin, path: location.pathname }),
          });
          return results.map((r) => ({ frameId: r.frameId, result: r.result }));
        }, tabId!);

        expect(origins).toHaveLength(2);
        expect(origins).toEqual(
          expect.arrayContaining([
            { frameId: 0, result: { origin: fixtures.topOrigin, path: "/" } },
            expect.objectContaining({
              frameId: expect.any(Number),
              result: { origin: fixtures.topOrigin, path: "/same" },
            }),
          ]),
        );
        expect(origins.some((o) => o.result?.origin === fixtures.midOrigin)).toBe(false);
        expect(origins.some((o) => o.result?.origin === fixtures.innerOrigin)).toBe(false);

        // 5. Inject the real page-runtime.js into all accessible frames and verify frame stitching:
        //    same-origin iframe is stitched & clickable; cross-origin iframe is annotated as inaccessible.
        await sw.evaluate(async (tid) => {
          await chrome.scripting.executeScript({
            target: { tabId: tid, allFrames: true },
            files: ["page-runtime.js"],
          });
        }, tabId!);

        const frameSnapshots = await sw.evaluate(async (tid) => {
          const results = await chrome.scripting.executeScript({
            target: { tabId: tid, allFrames: true },
            func: () => {
              const rt = (window as unknown as { __loopin?: { snapshotFrame: (seq: number, show?: boolean) => unknown } }).__loopin;
              return rt?.snapshotFrame(0, false) ?? null;
            },
          });
          return results.map((r) => ({ frameId: r.frameId, raw: r.result }));
        }, tabId!);

        let seq = 1;
        const frames = frameSnapshots
          .filter((f): f is { frameId: number; raw: { ok: true; frame: FrameSnapshotData } } =>
            Boolean(f.raw && typeof f.raw === "object" && (f.raw as { ok?: boolean }).ok),
          )
          .map((f) => ({ frameId: f.frameId, frameSeq: f.frameId === 0 ? 0 : seq++, data: f.raw.frame }));

        const stitched = stitchFrameSnapshots(frames, { tabAccess: "activeTab" });
        expect(stitched.yaml).toContain('button "Same-Origin Ping"');
        expect(stitched.yaml).toContain(`[cross-origin=${fixtures.midOrigin}, inaccessible]`);
        expect(stitched.blockedOrigins).toEqual([fixtures.midOrigin]);
        expect(stitched.note).toContain("activeTab");
        expect(stitched.ancestorsByFrameId.size).toBe(1);

        // 6. Open the real chrome-extension://<id>/popup.html with the shared tab & blocked origin recorded,
        //    and verify loopin's own confirm panel guards chrome.permissions.request.
        await sw.evaluate(
          async ({ tid, topOrigin, midOrigin }) => {
            await chrome.storage.local.set({
              loopin_bouncer_session: {
                kind: "device",
                user: { sub: "e2e_user", role: "member", roles: ["member"], permissions: [] },
                accessToken: "fake-token",
                refreshToken: "fake-refresh",
                expiresAt: Date.now() + 3_600_000,
                deviceCert: "cert",
                deviceId: "dev_1",
                deviceCertExp: Math.floor(Date.now() / 1000) + 86_400,
                fingerprint: "0000-0000",
              },
              loopin_attached_tabs: [
                {
                  tabId: tid,
                  windowId: 1,
                  url: `${topOrigin}/`,
                  title: "Cloud Console",
                  activeTabGranted: true,
                  blockedIframeOrigins: [midOrigin],
                },
              ],
            });
          },
          { tid: tabId!, topOrigin: fixtures.topOrigin, midOrigin: fixtures.midOrigin },
        );

        const popupPage = await ctx.newPage();
        await popupPage.goto(`chrome-extension://${extId}/popup.html`, { waitUntil: "domcontentloaded" });
        await popupPage.waitForSelector("#view-signed-in:not(.hidden)", { timeout: 5_000 });
        const permsAfterPopupOpen = await sw.evaluate(() => chrome.permissions.getAll());
        expect(permsAfterPopupOpen.origins ?? []).toEqual([]);
        await popupPage.close();
      } finally {
        await cleanup();
      }
    },
    30_000,
  );

  it(
    "with cross-origin host permissions granted, executeScript(allFrames:true) injects and drives 2-level nested cross-origin iframes",
    async () => {
      // Build a temp copy of the extension with the exact host permissions Chrome grants after the user
      // approves optional_host_permissions for topOrigin, midOrigin, and innerOrigin.
      const grantedExtDir = mkdtempSync(join(tmpdir(), "loopin-ext-granted-"));
      try {
        cpSync(builtExtDir, grantedExtDir, { recursive: true });
        const manifestPath = join(grantedExtDir, "manifest.json");
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
        manifest.host_permissions = [
          `${fixtures.topOrigin}/*`,
          `${fixtures.midOrigin}/*`,
          `${fixtures.innerOrigin}/*`,
        ];
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

        const { ctx, sw, cleanup } = await launchExtension(grantedExtDir);
        try {
          // Verify Chrome recognizes the granted origins via chrome.permissions.contains.
          const hasAll = await sw.evaluate(
            async (origins) => {
              const results = await Promise.all(
                origins.map((o) => chrome.permissions.contains({ origins: [`${o}/*`] })),
              );
              return results.every(Boolean);
            },
            [fixtures.topOrigin, fixtures.midOrigin, fixtures.innerOrigin],
          );
          expect(hasAll).toBe(true);

          const page = await ctx.newPage();
          await page.goto(`${fixtures.topOrigin}/`, { waitUntil: "networkidle" });
          await page.bringToFront();

          const tabId = await sw.evaluate(async () => {
            const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
            return tabs[0]?.id;
          });
          expect(typeof tabId).toBe("number");

          // Inject real page-runtime.js into ALL frames across all 3 origins.
          const injected = await sw.evaluate(
            async ({ tid, expectedVersion }) => {
              await chrome.scripting.executeScript({
                target: { tabId: tid, allFrames: true },
                files: ["page-runtime.js"],
              });
              const versions = await chrome.scripting.executeScript({
                target: { tabId: tid, allFrames: true },
                func: () => ({
                  origin: location.origin,
                  path: location.pathname,
                  version: (window as unknown as { __loopin?: { version?: number } }).__loopin?.version,
                }),
              });
              return {
                expectedVersion,
                frames: versions.map((v) => ({ frameId: v.frameId, ...v.result })),
              };
            },
            { tid: tabId!, expectedVersion: PAGE_RUNTIME_VERSION },
          );

          expect(injected.frames).toHaveLength(4);
          for (const frame of injected.frames) {
            expect(frame.version).toBe(PAGE_RUNTIME_VERSION);
          }
          expect(injected.frames.map((f) => `${f.origin}${f.path}`)).toEqual(
            expect.arrayContaining([
              `${fixtures.topOrigin}/`,
              `${fixtures.topOrigin}/same`,
              `${fixtures.midOrigin}/embed`,
              `${fixtures.innerOrigin}/form`,
            ]),
          );

          // Snapshot all 4 frames (assigning sequential frameSeq per subframe, just as TabCommandExecutor does)
          // and stitch them into a single ARIA tree.
          const frameSeqById = new Map<number, number>();
          const frameIdBySeq = new Map<number, number>();
          let nextSeq = 1;
          for (const f of injected.frames) {
            const seq = f.frameId === 0 ? 0 : nextSeq++;
            frameSeqById.set(f.frameId, seq);
            frameIdBySeq.set(seq, f.frameId);
          }

          const frameSnapshots = await sw.evaluate(
            async ({ tid, entries }) => {
              const out: Array<{ frameId: number; raw: unknown }> = [];
              for (const [fid, seq] of entries) {
                const results = await chrome.scripting.executeScript({
                  target: { tabId: tid, frameIds: [fid] },
                  func: (frameSeq: number) => {
                    const rt = (
                      window as unknown as { __loopin?: { snapshotFrame: (s: number, show?: boolean) => unknown } }
                    ).__loopin;
                    return rt?.snapshotFrame(frameSeq, false) ?? null;
                  },
                  args: [seq],
                });
                out.push({ frameId: fid, raw: results[0]?.result ?? null });
              }
              return out;
            },
            { tid: tabId!, entries: [...frameSeqById.entries()] },
          );

          const frames = frameSnapshots
            .filter((f): f is { frameId: number; raw: { ok: true; frame: FrameSnapshotData } } =>
              Boolean(f.raw && typeof f.raw === "object" && (f.raw as { ok?: boolean }).ok),
            )
            .map((f) => ({ frameId: f.frameId, frameSeq: frameSeqById.get(f.frameId) ?? 0, data: f.raw.frame }));

          const stitched = stitchFrameSnapshots(frames, { tabAccess: "activeTab" });
          expect(stitched.blockedOrigins).toEqual([]);
          expect(stitched.yaml).toContain('button "Same-Origin Ping"');
          expect(stitched.yaml).toContain('heading "Embedded Portal"');
          expect(stitched.yaml).toContain('textbox "GKE Cluster Name"');
          expect(stitched.yaml).toContain('button "Create Case"');

          // Extract the nested cross-origin refs and drive them directly via their Chromium frameId!
          const inputMatch = /textbox "GKE Cluster Name" \[ref=(f(\d+)(e\d+))\]/.exec(stitched.yaml);
          const btnMatch = /button "Create Case" \[ref=(f(\d+)(e\d+))\]/.exec(stitched.yaml);
          expect(inputMatch).toBeTruthy();
          expect(btnMatch).toBeTruthy();

          const innerFrameId = frameIdBySeq.get(Number(inputMatch![2]))!;
          expect(typeof innerFrameId).toBe("number");
          expect(innerFrameId).toBeGreaterThan(0);

          const driven = await sw.evaluate(
            async ({ tid, fid, inputRef, btnRef }) => {
              const typeRes = await chrome.scripting.executeScript({
                target: { tabId: tid, frameIds: [fid] },
                func: async (ref: string) => {
                  const rt = (
                    window as unknown as {
                      __loopin: { type: (r: string, t: string, s: boolean, slow: boolean) => Promise<unknown> };
                    }
                  ).__loopin;
                  return await rt.type(ref, "prod-cluster", false, false);
                },
                args: [inputRef],
              });
              const clickRes = await chrome.scripting.executeScript({
                target: { tabId: tid, frameIds: [fid] },
                func: async (ref: string) => {
                  const rt = (
                    window as unknown as { __loopin: { click: (r: string, dbl: boolean) => Promise<unknown> } }
                  ).__loopin;
                  await rt.click(ref, false);
                  return document.getElementById("case-out")?.textContent ?? null;
                },
                args: [btnRef],
              });
              return { typeOk: typeRes[0]?.result, status: clickRes[0]?.result };
            },
            { tid: tabId!, fid: innerFrameId, inputRef: inputMatch![1]!, btnRef: btnMatch![1]! },
          );

          expect(driven.typeOk).toMatchObject({ ok: true });
          expect(driven.status).toBe("Created: prod-cluster");
        } finally {
          await cleanup();
        }
      } finally {
        rmSync(grantedExtDir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it(
    "auto-authenticates a Browsish sign-in page opened in the same Chromium browser via externally_connectable",
    async () => {
      const tokenRequests: Array<Record<string, string>> = [];
      const bouncerServer = createServer((req, res) => {
        if (req.method === "POST" && req.url === "/oauth/token") {
          const chunks: Buffer[] = [];
          req.on("data", (chunk) => chunks.push(chunk as Buffer));
          req.on("end", () => {
            const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
            tokenRequests.push(Object.fromEntries(form.entries()));
            res.writeHead(200, {
              "content-type": "application/json",
              "access-control-allow-origin": "*",
            });
            res.end(
              JSON.stringify({
                access_token: "bhc_e2e_auto_auth_1",
                issued_token_type: "urn:bouncer:token-type:handoff_code",
                token_type: "N_A",
                expires_in: 60,
                scope: "openid offline_access",
              }),
            );
          });
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
      await new Promise<void>((r) => bouncerServer.listen(0, "127.0.0.1", r));
      const bouncerAddr = bouncerServer.address();
      if (!bouncerAddr || typeof bouncerAddr === "string") throw new Error("Expected numeric port");
      const bouncerOrigin = `http://127.0.0.1:${bouncerAddr.port}`;

      const handoffHits: Array<{ code: string | null; returnTo: string | null }> = [];
      let extIdForPage = "";
      const browsishServer = createServer((req, res) => {
        const u = new URL(req.url ?? "/", "http://localhost");
        if (u.pathname === "/auth/handoff") {
          handoffHits.push({
            code: u.searchParams.get("code"),
            returnTo: u.searchParams.get("return_to"),
          });
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><body><h1 id="result">Signed in</h1></body></html>`);
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body>
          <a id="signin" href="/auth/login" data-return-to="/b/">Sign in</a>
          <p id="signin-hint"></p>
          <script>
            (() => {
              const params = new URLSearchParams(location.search);
              if (params.has("signed_out") || params.has("bouncer_error")) return;
              chrome.runtime.sendMessage(${JSON.stringify(extIdForPage)}, { type: "browsish_auth_handoff" }, (res) => {
                if (chrome.runtime.lastError || !res || !res.ok || !res.code) return;
                location.replace("/auth/handoff?" + new URLSearchParams({ code: res.code, return_to: "/b/" }));
              });
            })();
          </script>
        </body></html>`);
      });
      await new Promise<void>((r) => browsishServer.listen(0, "127.0.0.1", r));
      const browsishAddr = browsishServer.address();
      if (!browsishAddr || typeof browsishAddr === "string") throw new Error("Expected numeric port");
      const browsishOrigin = `http://localhost:${browsishAddr.port}`;

      const autoAuthExtDir = mkdtempSync(join(tmpdir(), "loopin-ext-auto-auth-"));
      try {
        const root = resolve(import.meta.dirname, "..");
        await build({
          root,
          configFile: join(root, "vite.config.ts"),
          logLevel: "silent",
          define: {
            "import.meta.env.VITE_BACKEND_URL": JSON.stringify("http://localhost:18787"),
            "import.meta.env.VITE_BOUNCER_ISSUER": JSON.stringify(bouncerOrigin),
            "import.meta.env.VITE_BROWSISH_URL": JSON.stringify(browsishOrigin),
          },
          build: { outDir: autoAuthExtDir, emptyOutDir: true, sourcemap: false },
        });
        const manifestPath = join(autoAuthExtDir, "manifest.json");
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
        manifest.externally_connectable = { matches: ["http://localhost/*"] };
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

        const { ctx, sw, extId, cleanup } = await launchExtension(autoAuthExtDir);
        extIdForPage = extId;
        try {
          await sw.evaluate(
            async ({ browsish }) => {
              await chrome.storage.local.set({
                loopin_bouncer_session: {
                  kind: "device",
                  user: {
                    sub: "u_e2e_auto",
                    role: "member",
                    roles: ["member"],
                    permissions: [],
                    appRole: "member",
                    isAdmin: false,
                    waitlisted: false,
                    act: null,
                  },
                  accessToken: "bat_e2e_auto",
                  refreshToken: "brt_e2e_auto",
                  expiresAt: Date.now() + 3_600_000,
                  deviceCert: "mock.cert",
                  deviceId: "dev_e2e_auto",
                  deviceCertExp: Math.floor(Date.now() / 1000) + 86_400,
                  fingerprint: "1111-2222-3333-4444-5555",
                  delegatedResources: [browsish],
                },
              });
            },
            { browsish: browsishOrigin },
          );

          const page = await ctx.newPage();
          await page.goto(`${browsishOrigin}/`, { waitUntil: "load" });
          await page.locator("#result").waitFor({ timeout: 10_000 });
          expect(await page.locator("#result").textContent()).toBe("Signed in");
          expect(handoffHits).toEqual([{ code: "bhc_e2e_auto_auth_1", returnTo: "/b/" }]);
          expect(tokenRequests).toEqual([
            expect.objectContaining({
              grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
              subject_token: "brt_e2e_auto",
              resource: browsishOrigin,
              requested_token_type: "urn:bouncer:token-type:handoff_code",
            }),
          ]);
        } finally {
          await cleanup();
        }
      } finally {
        bouncerServer.close();
        browsishServer.close();
        rmSync(autoAuthExtDir, { recursive: true, force: true });
      }
    },
    45_000,
  );
});
