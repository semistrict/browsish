import { createServer, type Server } from "node:http";
import { chromium, type Browser, type Frame } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PAGE_RUNTIME_VERSION, STOP_EVENT_NAME } from "../src/page/runtime-api";
import { createEvaluatePageScripting, type EvaluateInPage } from "../src/tabs/evaluate-page-scripting";
import { createPageRuntimeClient } from "../src/tabs/page-runtime-client";
import { createTabCommandExecutor, type TabActionPlatform } from "../src/tabs/tab-actions";
import { buildPageRuntime } from "./page-bundles";

/** The runtime as a `"chosen"` host (the Chrome extension) builds it; most tests use this one. */
let runtimeJs: string;
/** The runtime as an `"everyTab"` host (the Mac app) builds it. */
let everyTabRuntimeJs: string;
let browser: Browser;

beforeAll(async () => {
  [runtimeJs, everyTabRuntimeJs] = await Promise.all([buildPageRuntime("chosen"), buildPageRuntime("everyTab")]);
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
});

describe("page runtime & on-page visual indicator", () => {
  it("ships no interpreter in Chrome and never retargets a handle to a replacement element", async () => {
    expect(runtimeJs).not.toMatch(/Evaluation exceeded step limit|\.acorn=/);
    const page = await browser.newPage();
    try {
      await page.setContent(`<button>Old</button><input type="password" value="private-value">
        <input type="hidden" value="private-field"><script>window.pageOnly = true</script>`);
      await page.addScriptTag({ content: runtimeJs });
      const result = await page.evaluate(async () => {
        const runtime = window.__loopin!;
        const captured = await runtime.captureEvaluation(null, "Test");
        if (!captured.ok) throw new Error(captured.error.message);
        const { documentId, snapshot } = captured;
        const buttons = runtime.queryElements(documentId, "button", false);
        if (!buttons.ok) throw new Error(buttons.error.message);
        const button = document.querySelector("button")!;
        button.replaceWith(button.cloneNode(true));
        const errors: string[] = [];
        for (const id of [documentId, "different-document"]) {
          try {
            runtime.actOnElement(id, buttons.ids[0]!, { type: "highlight", color: "red" });
          } catch (err) { errors.push(String(err)); }
        }
        return { errors, html: snapshot.html, live: await runtime.evaluate("() => 42", null) };
      });
      expect(result.live).toMatchObject({ ok: false, error: { code: "EVAL_ERROR" } });
      expect(result.html).not.toMatch(/private-value|private-field|pageOnly|data-loopin-overlay/);
      expect(result.errors).toEqual([expect.stringContaining("no longer available"), expect.stringContaining("page changed")]);
      expect(await page.locator("button").evaluate((el) => el.style.backgroundColor)).toBe("");
    } finally {
      await page.close();
    }
  });

  it("keeps the overlay out of ARIA snapshots and document.body.innerText, glides on click, and detaches on Stop", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(`
      <!doctype html>
      <html>
        <head><title>GitHub Settings</title></head>
        <body>
          <main>
            <h1>Fine-grained tokens</h1>
            <button id="gen" style="margin: 120px 0 0 180px; padding: 10px 16px;">Generate token</button>
            <p id="out"></p>
          </main>
          <script>
            document.getElementById("gen").addEventListener("click", () => {
              document.getElementById("out").textContent = "clicked!";
            });
          </script>
        </body>
      </html>
    `);

    // Capture closed shadow roots in the test harness only so we can locate the Stop button
    // and dispatch a real trusted Playwright mouse click on it.
    await page.evaluate(() => {
      const orig = Element.prototype.attachShadow;
      const roots = new WeakMap<Element, ShadowRoot>();
      (window as unknown as { __testShadowRoots: WeakMap<Element, ShadowRoot> }).__testShadowRoots =
        roots;
      Element.prototype.attachShadow = function (init: ShadowRootInit) {
        const sr = orig.call(this, init);
        roots.set(this, sr);
        return sr;
      };
    });

    await page.addScriptTag({ content: runtimeJs });

    // Install a listener for the Stop custom event (as the ISOLATED-world bridge does).
    await page.evaluate((eventName) => {
      const w = window as unknown as { __stoppedCount: number };
      w.__stoppedCount = 0;
      window.addEventListener(eventName, () => {
        w.__stoppedCount += 1;
      });
    }, STOP_EVENT_NAME);

    // 1. Snapshot creates the overlay on documentElement (outside body) without polluting YAML or innerText.
    const snap1 = await page.evaluate(() => window.__loopin!.snapshot(false, null, true));
    expect(snap1.ok).toBe(true);
    if (snap1.ok && snap1.result.type === "snapshot") {
      expect(snap1.result.yaml).toContain('button "Generate token"');
      expect(snap1.result.yaml).not.toContain("loopin");
      expect(snap1.result.yaml).not.toContain("Stop");
      expect(snap1.result.yaml).not.toContain("Reading page");
    }

    const bodyText = await page.evaluate(() => document.body.innerText);
    expect(bodyText).not.toContain("loopin");
    expect(bodyText).not.toContain("Stop");

    const hostInHtml = await page.evaluate(() => ({
      onHtml: Boolean(document.documentElement.querySelector(":scope > [data-loopin-overlay]")),
      inBody: Boolean(document.body.querySelector("[data-loopin-overlay]")),
      closedShadow:
        document.documentElement.querySelector(":scope > [data-loopin-overlay]")?.shadowRoot === null,
    }));
    expect(hostInHtml).toEqual({ onHtml: true, inBody: false, closedShadow: true });

    // 2. Clicking via ref animates cursor + triggers the real DOM button click.
    const refMatch =
      snap1.ok && snap1.result.type === "snapshot"
        ? /button "Generate token" \[ref=(e\d+)\]/.exec(snap1.result.yaml)
        : null;
    expect(refMatch?.[1]).toBeTruthy();

    const clickRes = await page.evaluate(
      (ref) => window.__loopin!.click(ref, false, 'Clicking "Generate token"'),
      refMatch![1]!,
    );
    expect(clickRes).toEqual({ ok: true });
    expect(await page.locator("#out").textContent()).toBe("clicked!");

    // 3. Re-snapshotting after mutation still excludes all overlay UI from ARIA output.
    const snap2 = await page.evaluate(() => window.__loopin!.snapshot(false, null, false));
    expect(snap2.ok).toBe(true);
    if (snap2.ok && snap2.result.type === "snapshot") {
      expect(snap2.result.yaml).toContain("clicked!");
      expect(snap2.result.yaml).not.toContain("loopin");
      expect(snap2.result.yaml).not.toContain("Stop");
    }

    // 4. Clicking the top bar's Stop button with a real trusted click removes the overlay and emits the stop event.
    const stopBox = await page.evaluate(() => {
      const host = document.documentElement.querySelector(":scope > [data-loopin-overlay]");
      const roots = (window as unknown as { __testShadowRoots: WeakMap<Element, ShadowRoot> })
        .__testShadowRoots;
      const sr = host ? roots.get(host) : undefined;
      const btn = sr?.querySelector<HTMLButtonElement>(".bar-stop");
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    expect(stopBox).not.toBeNull();
    await page.mouse.click(stopBox!.x, stopBox!.y);

    const afterStop = await page.evaluate(() => ({
      overlayPresent: Boolean(
        document.documentElement.querySelector(":scope > [data-loopin-overlay]"),
      ),
      stoppedCount: (window as unknown as { __stoppedCount: number }).__stoppedCount,
    }));
    expect(afterStop).toEqual({ overlayPresent: false, stoppedCount: 1 });

    await page.close();
  });

  it("ships live evaluation in the Mac page runtime", async () => {
    const page = await browser.newPage();
    try {
      await page.setContent("<title>Native tab</title>");
      await page.addScriptTag({ content: everyTabRuntimeJs });
      expect(await page.evaluate(() => window.__loopin!.evaluate("() => document.title", null)))
        .toEqual({ ok: true, valueJson: '"Native tab"' });
    } finally {
      await page.close();
    }
  });

  it("shows native script descriptions without a Stop button where every tab is shared", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(`<!doctype html><html><body><button>Go</button></body></html>`);
    await page.evaluate(() => {
      const orig = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function (init: ShadowRootInit) {
        const sr = orig.call(this, init);
        (window as unknown as { __testShadowRoot: ShadowRoot }).__testShadowRoot = sr;
        return sr;
      };
    });
    await page.addScriptTag({ content: everyTabRuntimeJs });

    await page.evaluate(() => window.__loopin!.snapshot(false, null, true));
    const bar = await page.evaluate(() => {
      const sr = (window as unknown as { __testShadowRoot?: ShadowRoot }).__testShadowRoot;
      return {
        topBar: Boolean(sr?.querySelector(".top-bar")),
        stopButton: Boolean(sr?.querySelector(".bar-stop")),
      };
    });
    expect(bar).toEqual({ topBar: true, stopButton: false });
    const native = await page.evaluate(async () => {
      const result = await window.__loopin!.evaluate("() => document.title", null, "Reading the title", true);
      const sr = (window as unknown as { __testShadowRoot: ShadowRoot }).__testShadowRoot;
      return { ok: result.ok, label: sr.querySelector(".bar-status")?.textContent };
    });
    expect(native).toEqual({ ok: true, label: "Script · Reading the title" });

    await page.close();
  });

  it("stops describing a finished wait as in progress, and shows the agent's done summary", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(`<!doctype html><html><body><p id="out">Loading</p></body></html>`);
    await page.evaluate(() => {
      const orig = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function (init: ShadowRootInit) {
        const sr = orig.call(this, init);
        (window as unknown as { __overlayRoot: ShadowRoot }).__overlayRoot = sr;
        return sr;
      };
      setTimeout(() => {
        document.getElementById("out")!.textContent = "Ready";
      }, 300);
    });
    await page.addScriptTag({ content: runtimeJs });

    const overlayText = () =>
      page.evaluate(() => {
        const sr = (window as unknown as { __overlayRoot: ShadowRoot }).__overlayRoot;
        return {
          bar: sr.querySelector(".bar-status")?.textContent,
          pill: sr.querySelector(".pill-text")?.textContent,
          motion: sr.querySelector<HTMLElement>(".cursor-wrap")?.dataset.motion,
        };
      });

    const waiting = page.evaluate(() => window.__loopin!.waitFor(null, "Ready", null));
    await expect.poll(overlayText).toEqual({
      bar: 'Waiting for "Ready"',
      pill: 'Waiting for "Ready"',
      motion: "busy",
    });

    expect(await waiting).toEqual({ ok: true });
    expect(await overlayText()).toEqual({ bar: "Viewed just now", pill: "Viewed just now", motion: "idle" });

    // A short script still has a readable purpose after the busy animation settles.
    const description = "Reading the <title> & headings";
    await page.evaluate((text) => window.__loopin!.captureEvaluation(null, text, true), description);
    expect(await overlayText()).toEqual({ bar: description, pill: description, motion: "busy" });
    await expect.poll(overlayText, { timeout: 3500 }).toEqual({
      bar: `Script · ${description}`, pill: `Script · ${description}`, motion: "idle",
    });
    // When the agent says it is finished, the overlay shows its summary in green and stops working.
    expect(await page.evaluate(() => window.__loopin!.done("Ready to review"))).toEqual({ ok: true });
    expect(await overlayText()).toEqual({ bar: "✓ Ready to review", pill: "✓ Ready to review", motion: "done" });
    expect(
      await page.evaluate(() => {
        const sr = (window as unknown as { __overlayRoot: ShadowRoot }).__overlayRoot;
        return {
          kind: sr.querySelector<HTMLElement>(".root")?.dataset.kind,
          barKind: sr.querySelector<HTMLElement>(".top-bar")?.dataset.barKind,
          barActive: sr.querySelector<HTMLElement>(".top-bar")?.dataset.active,
        };
      }),
    ).toEqual({ kind: "done", barKind: "done", barActive: "false" });

    await page.close();
  });

  it("finishes actions in pages that render no frames (background tabs, occluded windows)", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(`
      <!doctype html><title>Frames</title>
      <button id="a" style="margin: 20px">First</button>
      <button id="b" style="margin: 400px 0 0 500px" onclick="this.textContent = 'clicked'">Second</button>
    `);
    await page.addScriptTag({ content: runtimeJs });
    const result = await page.evaluate(async () => {
      const runtime = window.__loopin!;
      const snap = runtime.snapshot(false, null, false);
      const yaml = snap.ok && snap.result.type === "snapshot" ? snap.result.yaml : "";
      const refOf = (name: string) => new RegExp(`button "${name}" \\[ref=(e\\d+)\\]`).exec(yaml)![1]!;
      // Place the cursor, then stop rendering: requestAnimationFrame callbacks never run.
      await runtime.hover(refOf("First"));
      window.requestAnimationFrame = () => 0;
      const clicked = await runtime.click(refOf("Second"), false);
      return { clicked, text: document.getElementById("b")!.textContent };
    });
    expect(result).toEqual({ clicked: { ok: true }, text: "clicked" });
    await page.close();
  });

  it("waits with a single timer, which background tabs do not slow down, and ends early on Stop", async () => {
    const page = await browser.newPage();
    await page.setContent("<!doctype html><title>Wait</title>");
    await page.addScriptTag({ content: runtimeJs });
    const result = await page.evaluate(async () => {
      const runtime = window.__loopin!;
      const realSetTimeout = window.setTimeout;
      const longTimers: number[] = [];
      window.setTimeout = ((handler: () => void, ms = 0) => {
        if (ms >= 300) longTimers.push(ms);
        return realSetTimeout(handler, ms);
      }) as typeof window.setTimeout;
      const waited = await runtime.waitFor(0.3, null, null);
      window.setTimeout = realSetTimeout;
      const stopped = runtime.waitFor(30, null, null);
      runtime.destroyOverlay();
      return { waited, longTimers, stopped: await stopped };
    });
    expect(result.waited).toEqual({ ok: true });
    expect(result.longTimers).toContain(300);
    expect(result.stopped).toMatchObject({ ok: false, error: { code: "TAB_NOT_FOUND" } });
    await page.close();
  });

  it("does not act on an element when sharing ends while the cursor glides to it", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(`<!doctype html><title>Stop</title>
      <button id="a" style="margin: 20px 0 0 20px">First</button>
      <button id="b" style="margin: 420px 0 0 600px" onclick="this.textContent = 'clicked'">Second</button>
      <input id="c" aria-label="Name">`);
    await page.addScriptTag({ content: runtimeJs });
    const result = await page.evaluate(async () => {
      const runtime = window.__loopin!;
      const snap = runtime.snapshot(false, null);
      const yaml = snap.ok && snap.result.type === "snapshot" ? snap.result.yaml : "";
      const refOf = (name: string) => new RegExp(`"${name}" \\[ref=(e\\d+)\\]`).exec(yaml)![1]!;
      await runtime.hover(refOf("First"));
      const clicking = runtime.click(refOf("Second"), false);
      runtime.destroyOverlay();
      const clicked = await clicking;
      await runtime.hover(refOf("First"));
      const typing = runtime.type(refOf("Name"), "text", false, false);
      runtime.destroyOverlay();
      return {
        clicked, typed: await typing, text: document.getElementById("b")!.textContent,
        value: (document.getElementById("c") as HTMLInputElement).value,
      };
    });
    const stopped = { ok: false, error: { code: "TAB_NOT_FOUND" } };
    expect(result).toMatchObject({ clicked: stopped, typed: stopped, text: "Second", value: "" });
    await page.close();
  });

  it("stops an action with the reason given, and knows which site a frame is on", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.route("https://frame.test/**", (route) => route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><button style="margin: 300px" onclick="this.textContent = 'clicked'">Pay</button>`,
    }));
    await page.goto("https://frame.test/pay");
    await page.addScriptTag({ content: runtimeJs });
    const result = await page.evaluate(async () => {
      const runtime = window.__loopin!;
      const clicking = runtime.click(null, false, "Pay", "button");
      runtime.stopActions({ code: "EXECUTION_FAILED", message: "Interrupted" });
      return {
        clicked: await clicking, text: document.querySelector("button")!.textContent,
        on: [["frame.test"], ["other.test"]].map((hosts) => runtime.isOnSite(hosts)),
      };
    });
    expect(result).toEqual({
      clicked: { ok: false, error: { code: "EXECUTION_FAILED", message: "Interrupted" } }, text: "Pay", on: [true, false],
    });
    await page.close();
  });

  it("shows the overlay again when it stops a screenshot, which had hidden it", async () => {
    const page = await browser.newPage();
    await page.setContent("<!doctype html><title>Screenshot</title>");
    await page.evaluate(() => {
      const attach = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function () { return attach.call(this, { mode: "open" }); };
    });
    await page.addScriptTag({ content: runtimeJs });
    const hidden = await page.evaluate(() => {
      const runtime = window.__loopin!;
      runtime.indicate("query", "Reading", false);
      const isHidden = () =>
        document.querySelector("[data-loopin-overlay]")!.shadowRoot!.querySelector("[data-hidden='true']") !== null;
      runtime.setOverlayHidden(true);
      const during = isHidden();
      runtime.stopActions({ code: "EXECUTION_FAILED", message: "Interrupted" });
      return { during, after: isHidden() };
    });
    expect(hidden).toEqual({ during: true, after: false });
    await page.close();
  });

  it("replaces the overlay with a farewell, which goes away by itself", async () => {
    const page = await browser.newPage();
    await page.clock.install();
    await page.setContent("<!doctype html><title>Farewell</title>");
    await page.evaluate(() => {
      const attach = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function () { return attach.call(this, { mode: "open" }); };
    });
    await page.addScriptTag({ content: runtimeJs });
    const overlays = () => page.evaluate(() =>
      [...document.querySelectorAll("[data-loopin-overlay]")].map((host) => ({
        status: host.shadowRoot!.querySelector(".bar-status")?.textContent,
        stop: host.shadowRoot!.querySelectorAll("button").length,
      })));
    await page.evaluate(() => window.__loopin!.destroyOverlay("No longer shared: access removed by frontend"));
    expect(await overlays()).toEqual([{ status: "No longer shared: access removed by frontend", stop: 0 }]);
    await page.clock.runFor(10_000);
    expect(await overlays()).toEqual([]);
    await page.evaluate(() => window.__loopin!.destroyOverlay());
    expect(await overlays()).toEqual([]);
    await page.close();
  });

  it("ticks the top bar relative age every second, then every minute, until expiry", async () => {
    const page = await browser.newPage();
    await page.clock.install({ time: 1_700_000_000_000 });
    await page.setContent("<!doctype html><title>Ticker</title>");
    await page.evaluate(() => {
      const attach = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function () {
        return attach.call(this, { mode: "open" });
      };
    });
    await page.addScriptTag({ content: runtimeJs });

    const barState = () =>
      page.evaluate(() => {
        const sr = document.querySelector("[data-loopin-overlay]")?.shadowRoot;
        const bar = sr?.querySelector<HTMLElement>(".top-bar");
        return {
          visible: bar?.dataset.visible,
          text: sr?.querySelector(".bar-status")?.textContent,
        };
      });

    await page.evaluate(() => {
      window.__loopin!.syncRecent("mutation", Date.now() - 32_000, 'Clicking "Send"', false);
    });
    expect(await barState()).toEqual({ visible: "true", text: "Interacted 32s ago" });

    await page.clock.runFor(1_000);
    expect(await barState()).toEqual({ visible: "true", text: "Interacted 33s ago" });

    await page.clock.runFor(1_000);
    expect(await barState()).toEqual({ visible: "true", text: "Interacted 34s ago" });

    await page.clock.runFor(26_000);
    expect(await barState()).toEqual({ visible: "true", text: "Interacted 1m ago" });

    await page.clock.runFor(60_000);
    expect(await barState()).toEqual({ visible: "true", text: "Interacted 2m ago" });

    await page.clock.runFor(60_000);
    expect(await barState()).toEqual({ visible: "false", text: "Interacted 2m ago" });

    await page.close();
  });

  it("settles a glide that a newer glide interrupts, and leaves the cursor upright on its target", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(`
      <!doctype html><title>Interrupt</title>
      <button id="a" style="margin: 20px 0 0 20px">First</button>
      <button id="b" style="margin: 420px 0 0 600px" onclick="this.textContent = 'clicked'">Second</button>
    `);
    await page.evaluate(() => {
      const orig = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function (init: ShadowRootInit) {
        const sr = orig.call(this, init);
        (window as unknown as { __overlayRoot: ShadowRoot }).__overlayRoot = sr;
        return sr;
      };
    });
    await page.addScriptTag({ content: runtimeJs });
    const result = await page.evaluate(async () => {
      const runtime = window.__loopin!;
      const snap = runtime.snapshot(false, null, false);
      const yaml = snap.ok && snap.result.type === "snapshot" ? snap.result.yaml : "";
      const refOf = (name: string) => new RegExp(`button "${name}" \\[ref=(e\\d+)\\]`).exec(yaml)![1]!;
      const hovering = runtime.hover(refOf("First"));
      const clicking = runtime.click(refOf("Second"), false);
      const [hovered, clicked] = await Promise.all([hovering, clicking]);
      const sr = (window as unknown as { __overlayRoot: ShadowRoot }).__overlayRoot;
      return {
        hovered,
        clicked,
        gliding: sr.querySelector<HTMLElement>(".cursor-wrap")?.dataset.gliding,
        tilt: sr.querySelector<HTMLElement>(".pointer-tilt")?.style.transform,
      };
    });
    expect(result).toEqual({ hovered: { ok: true }, clicked: { ok: true }, gliding: "false", tilt: "" });
    await page.close();
  });

  it("is fully drivable through an evaluate-only host primitive (callAsyncJavaScript semantics)", async () => {
    const page = await browser.newPage();
    await page.setContent(`<!doctype html><title>Plain</title><button>Go</button>`);

    // Like WKWebView's callAsyncJavaScript: a function body whose parameters are the keys of `args`.
    const evaluations: string[] = [];
    const evaluate: EvaluateInPage = (_tabId, functionBody, args) => {
      evaluations.push(functionBody);
      return page.evaluate(
        ({ body, namedArgs }) =>
          new Function(...Object.keys(namedArgs), `return (async () => {\n${body}\n})();`)(
            ...Object.values(namedArgs),
          ),
        { body: functionBody, namedArgs: args },
      );
    };
    const scripting = createEvaluatePageScripting({ evaluate, runtimeSource: async () => runtimeJs });

    expect(await scripting.callRuntime(1, "destroyOverlay", [], "skip")).toBeUndefined();
    expect(await scripting.callRuntime(1, "snapshot", [false, null, false], "error")).toMatchObject({
      ok: false,
      error: { code: "EXECUTION_FAILED" },
    });

    await scripting.ensureRuntime(1, PAGE_RUNTIME_VERSION);
    expect(evaluations.filter((body) => body === runtimeJs)).toHaveLength(1);
    await scripting.ensureRuntime(1, PAGE_RUNTIME_VERSION);
    expect(evaluations.filter((body) => body === runtimeJs)).toHaveLength(1);

    const snap = await scripting.callRuntime(1, "snapshot", [false, null, false], "error");
    expect(snap).toMatchObject({ ok: true, result: { type: "snapshot", title: "Plain" } });
    expect(JSON.stringify(snap)).toContain('button \\"Go\\"');
    await page.close();
  });

  it("snapshots, drives, evaluates, waits for, and screenshots elements inside nested cross-origin iframes", async () => {
    const servers: Server[] = [];
    const serveHtml = async (html: string): Promise<string> => {
      const server = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(html);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      servers.push(server);
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Expected numeric port");
      return `http://127.0.0.1:${addr.port}`;
    };

    try {
      const innerOrigin = await serveHtml(`<!doctype html>
        <html><body style="margin:0;padding:12px">
          <form id="case-form">
            <label>GKE Cluster Name <input id="cluster" type="text" /></label>
            <label>Mode
              <select id="mode">
                <option value="standard">Standard</option>
                <option value="autopilot">Autopilot</option>
              </select>
            </label>
            <button id="submit-btn" type="button">Create Case</button>
            <p id="status"></p>
          </form>
          <script>
            document.getElementById("submit-btn").addEventListener("click", () => {
              const name = document.getElementById("cluster").value;
              const mode = document.getElementById("mode").value;
              setTimeout(() => {
                document.getElementById("status").textContent = "Case ready: " + name + " (" + mode + ")";
              }, 120);
            });
          </script>
        </body></html>`);

      const midOrigin = await serveHtml(`<!doctype html>
        <html><body style="margin:0;padding:16px">
          <h2>Embedded Portal</h2>
          <iframe id="inner-frame" src="${innerOrigin}/form" width="500" height="240" style="border:2px solid #ccc;padding:4px"></iframe>
        </body></html>`);

      const topOrigin = await serveHtml(`<!doctype html>
        <html><head><title>Cloud Console</title></head><body style="margin:0;padding:24px">
          <h1>Support</h1>
          <iframe id="portal-frame" src="${midOrigin}/embed" width="600" height="340" style="border:1px solid #999"></iframe>
        </body></html>`);

      const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
      await page.goto(`${topOrigin}/support`, { waitUntil: "networkidle" });

      // Map Playwright frames to numeric frame IDs (0 = main frame, 1..N = subframes).
      const frameMap = new Map<number, Frame>();
      const assignFrames = (allowCrossOrigin: boolean): number[] => {
        frameMap.clear();
        const frames = page.frames();
        const ids: number[] = [];
        let nextId = 1;
        for (const frame of frames) {
          if (frame === page.mainFrame()) {
            frameMap.set(0, frame);
            ids.unshift(0);
          } else if (allowCrossOrigin) {
            const id = nextId++;
            frameMap.set(id, frame);
            ids.push(id);
          }
        }
        return ids;
      };

      let allowCrossOrigin = false;
      const blockedReports: string[][] = [];

      const evaluate: EvaluateInPage = async (_tabId, functionBody, args, frameId = 0) => {
        const frame = frameMap.get(frameId) ?? (frameId === 0 ? page.mainFrame() : undefined);
        if (!frame) throw new Error(`No frame with id ${frameId}`);
        return frame.evaluate(
          ({ body, namedArgs }) =>
            new Function(...Object.keys(namedArgs), `return (async () => {\n${body}\n})();`)(
              ...Object.values(namedArgs),
            ),
          { body: functionBody, namedArgs: args },
        );
      };

      const scripting = createEvaluatePageScripting({
        evaluate,
        listFrames: async () => assignFrames(allowCrossOrigin),
        runtimeSource: async () => everyTabRuntimeJs,
      });

      const tabPlatform: TabActionPlatform = {
        tabAccess: "activeTab",
        tabs: {
          sessionId: async () => "s1",
          list: async () => [],
          get: async (tabId) => ({
            tabId,
            windowId: 1,
            url: page.url(),
            title: await page.title(),
            status: "complete",
            active: true,
          }),
          create: async () => { throw new Error("Unexpected tab creation"); },
          navigate: async () => undefined,
          close: async () => undefined,
          onUpdated: () => () => undefined,
          onRemoved: () => () => undefined,
        },
        captureScreenshot: async () => (await page.screenshot({ type: "png" })).toString("base64"),
        classifyError: (err) => ({ code: "EXECUTION_FAILED", message: err instanceof Error ? err.message : String(err) }),
        isTransientNavigationError: () => false,
      };

      const capturedCrops: Array<{ x: number; y: number; width: number; height: number; viewportW: number; viewportH: number }> = [];
      const executor = createTabCommandExecutor(
        tabPlatform,
        createPageRuntimeClient({ tabs: tabPlatform.tabs, scripting }),
        {
          onBlockedIframes: (_tabId, origins) => blockedReports.push(origins),
          crop: async (_png, capture) => {
            capturedCrops.push({
              x: capture.clip.x,
              y: capture.clip.y,
              width: capture.clip.width,
              height: capture.clip.height,
              viewportW: capture.viewport.width,
              viewportH: capture.viewport.height,
            });
            return "Q1JPUA==";
          },
        },
      );

      // 1. Without cross-origin host permission: iframe is clearly annotated as inaccessible.
      const blockedSnap = await executor.execute(1, { type: "browser_snapshot" });
      expect(blockedSnap.ok).toBe(true);
      if (blockedSnap.ok && blockedSnap.result.type === "snapshot") {
        expect(blockedSnap.result.yaml).toContain(`[cross-origin=${midOrigin}, inaccessible]`);
        expect(blockedSnap.result.note).toContain(midOrigin);
        expect(blockedSnap.result.note).toContain("activeTab");
      }
      expect(blockedReports.at(-1)).toEqual([midOrigin]);

      // 2. Once cross-origin frames are accessible: full nested 2-level iframe tree is stitched with f1/f2 refs.
      allowCrossOrigin = true;
      const fullSnap = await executor.execute(1, { type: "browser_snapshot" });
      expect(fullSnap.ok).toBe(true);
      if (!fullSnap.ok || fullSnap.result.type !== "snapshot") throw new Error("Expected snapshot");
      expect(fullSnap.result.note).toBeUndefined();
      expect(blockedReports.at(-1)).toEqual([]);

      const yaml = fullSnap.result.yaml;
      expect(yaml).toContain('heading "Embedded Portal"');
      const clusterRef = /textbox "GKE Cluster Name" \[ref=(f\d+e\d+)\]/.exec(yaml)?.[1];
      const modeRef = /combobox "Mode" \[ref=(f\d+e\d+)\]/.exec(yaml)?.[1];
      const submitRef = /button "Create Case" \[ref=(f\d+e\d+)\]/.exec(yaml)?.[1];
      expect(clusterRef).toBeTruthy();
      expect(modeRef).toBeTruthy();
      expect(submitRef).toBeTruthy();

      // 3. Drive form controls inside the 2-level nested cross-origin iframe.
      const typed = await executor.execute(1, {
        type: "browser_type",
        element: "GKE Cluster Name",
        ref: clusterRef!,
        text: "prod-us-central",
      });
      expect(typed.ok).toBe(true);

      const selected = await executor.execute(1, {
        type: "browser_select_option",
        element: "Mode",
        ref: modeRef!,
        values: ["autopilot"],
      });
      expect(selected.ok).toBe(true);

      // Evaluate inside the nested iframe by passing its element ref.
      const evaluated = await executor.execute(1, {
        type: "browser_evaluate",
        element: "Cluster input",
        ref: clusterRef!,
        function: "(el) => ({ value: el.value, origin: location.origin })",
      });
      expect(evaluated).toEqual({
        ok: true,
        result: {
          type: "evaluate",
          valueJson: JSON.stringify({ value: "prod-us-central", origin: innerOrigin }, null, 2),
        },
      });

      // Click Submit and wait for async status text inside the nested iframe.
      const clicked = await executor.execute(1, {
        type: "browser_click",
        element: "Create Case",
        ref: submitRef!,
      });
      expect(clicked.ok).toBe(true);

      const waited = await executor.execute(1, {
        type: "browser_wait_for",
        text: "Case ready: prod-us-central (autopilot)",
      });
      expect(waited.ok).toBe(true);
      if (waited.ok && waited.result.type === "snapshot") {
        expect(waited.result.yaml).toContain("Case ready: prod-us-central (autopilot)");
      }

      // 4. Screenshot an element inside the nested iframe: coordinates are translated into top-frame viewport.
      const shot = await executor.execute(1, {
        type: "browser_take_screenshot",
        element: "Create Case",
        ref: submitRef!,
      });
      expect(shot.ok).toBe(true);
      expect(capturedCrops).toHaveLength(1);
      // Nested inside top(padding 24) -> mid(padding 16 + border 1) -> inner(padding 12 + border 2 + pad 4)
      expect(capturedCrops[0]!.x).toBeGreaterThan(40);
      expect(capturedCrops[0]!.y).toBeGreaterThan(40);
      expect(capturedCrops[0]!.viewportW).toBe(800);
      expect(capturedCrops[0]!.viewportH).toBe(600);

      // 5. Subframes must NOT mount a duplicate top status bar / Stop button.
      for (const frame of page.frames()) {
        if (frame === page.mainFrame()) continue;
        const hasOverlayTopBar = await frame.evaluate(() => {
          const host = document.documentElement.querySelector(":scope > [data-loopin-overlay]");
          return host?.textContent?.includes("Stop") ?? false;
        });
        expect(hasOverlayTopBar).toBe(false);
      }

      await page.close();
    } finally {
      for (const server of servers) server.close();
    }
  });

  it("auto-scopes snapshots to visible aria-modal dialogs, supports --full and --selector, and adds row hints to duplicate buttons", async () => {
    const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
    try {
      await page.setContent(`
        <!doctype html>
        <html>
          <head><title>Services</title></head>
          <body>
            <main>
              <h1>Services</h1>
              <table>
                <tbody>
                  <tr>
                    <td>eu-west-payments-01</td>
                    <td>eu-west</td>
                    <td><button type="button" id="b1">Configure</button></td>
                  </tr>
                  <tr>
                    <td>eu-west-payments-02</td>
                    <td>eu-west</td>
                    <td><button type="button" id="b2">Configure</button></td>
                  </tr>
                </tbody>
              </table>
              <div id="modal" role="dialog" aria-modal="true" aria-labelledby="m-title" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,.4)">
                <div style="background:#fff;width:300px;height:200px;margin:100px auto;padding:16px">
                  <h2 id="m-title">Edit Service</h2>
                  <button type="button" id="apply">Apply Changes</button>
                </div>
              </div>
            </main>
          </body>
        </html>
      `);
      await page.addScriptTag({ content: runtimeJs });

      // 1. Hidden modal does not hide the page; duplicate "Configure" buttons receive distinct `in:` row hints.
      const base = await page.evaluate(() => window.__loopin!.snapshot(false, null, false));
      expect(base.ok).toBe(true);
      if (!base.ok || base.result.type !== "snapshot") throw new Error("expected snapshot");
      expect(base.result.yaml).toContain('button "Configure"');
      expect(base.result.yaml).toContain("in:eu-west-payments-01");
      expect(base.result.yaml).toContain("in:eu-west-payments-02");
      expect(base.result.note).toBeUndefined();

      const b2Ref = /button "Configure" \[ref=(e\d+)\] \[hint="[^"]*eu-west-payments-02/.exec(base.result.yaml)?.[1];
      expect(b2Ref).toBeTruthy();

      // 2. Scoped --selector snapshot keeps refs outside the selector valid.
      const scoped = await page.evaluate(() => window.__loopin!.snapshot(false, null, false, { selector: "h1" }));
      expect(scoped.ok).toBe(true);
      if (scoped.ok && scoped.result.type === "snapshot") {
        expect(scoped.result.yaml).toContain('heading "Services"');
        expect(scoped.result.yaml).not.toContain("Configure");
      }
      const clickAfterScope = await page.evaluate((ref) => window.__loopin!.click(ref, false), b2Ref!);
      expect(clickAfterScope).toEqual({ ok: true });

      // 3. Opening the visible aria-modal dialog auto-scopes snapshots to the modal only.
      await page.evaluate(() => {
        document.getElementById("modal")!.style.display = "block";
      });
      const modalSnap = await page.evaluate(() => window.__loopin!.snapshot(false, null, false));
      expect(modalSnap.ok).toBe(true);
      if (modalSnap.ok && modalSnap.result.type === "snapshot") {
        expect(modalSnap.result.yaml).toContain('button "Apply Changes"');
        expect(modalSnap.result.yaml).not.toContain("eu-west-payments-01");
        expect(modalSnap.result.note).toContain('Scoped to modal dialog "Edit Service"');
      }

      // 4. Passing full: true includes the background page even while the modal is open.
      const fullSnap = await page.evaluate(() => window.__loopin!.snapshot(false, null, false, { full: true }));
      expect(fullSnap.ok).toBe(true);
      if (fullSnap.ok && fullSnap.result.type === "snapshot") {
        expect(fullSnap.result.yaml).toContain("eu-west-payments-01");
        expect(fullSnap.result.yaml).toContain('button "Apply Changes"');
        expect(fullSnap.result.note).toBeUndefined();
      }
    } finally {
      await page.close();
    }
  });
});
