/**
 * Element screenshots end to end in real Chromium: the page runtime reveals an element, the
 * browser captures the viewport (as a host's `captureScreenshot` would), and the core's crop cuts
 * the element out of it, at a device pixel ratio of 2.
 */
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ElementCapture } from "../src/page/runtime-api";
import type { ImageEncoding } from "../src/tabs/viewport-image";
import { buildPageRuntime, buildPageScript } from "./page-bundles";

const VIEWPORT = { width: 400, height: 300 };
const RED = [255, 0, 0];
const BLUE = [0, 0, 255];

let runtimeJs: string;
let viewportImageJs: string;
let browser: Browser;

beforeAll(async () => {
  [runtimeJs, viewportImageJs] = await Promise.all([
    buildPageRuntime("chosen"),
    buildPageScript(fileURLToPath(new URL("../src/tabs/viewport-image.ts", import.meta.url)), "__viewportImage"),
  ]);
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
});

const RED_AND_TALL = `
  <div style="height: 1500px"></div>
  <button aria-label="Red" style="display: block; margin-left: 100px; width: 120px; height: 40px; border: 0; background: rgb(255, 0, 0)"></button>
  <section aria-label="Tall" style="width: 200px; height: 2000px; background: rgb(0, 0, 255)"></section>
`;

async function openPage(body = RED_AND_TALL): Promise<{ page: Page; refs: Map<string, string> }> {
  const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 2 });
  await page.setContent(`<!doctype html><body style="margin: 0">${body}</body>`);
  await page.addScriptTag({ content: runtimeJs });
  await page.addScriptTag({ content: viewportImageJs });
  const yaml = await page.evaluate(() => {
    const snap = window.__loopin!.snapshot(false, null, false);
    return snap.ok && snap.result.type === "snapshot" ? snap.result.yaml : "";
  });
  const refs = new Map([...yaml.matchAll(/- \w+ "(\w+)" \[ref=(\w+)\]/g)].map(([, name, ref]) => [name!, ref!]));
  return { page, refs };
}

/** Reveals `ref`, captures the viewport as PNG, crops it, and samples the result's pixels. */
async function screenshotElement(page: Page, ref: string, output: ImageEncoding) {
  const prepared = await page.evaluate((r) => window.__loopin!.prepareElementCapture(r), ref);
  if (!prepared.ok) throw new Error(prepared.error.message);
  const png = (await page.screenshot({ type: "png" })).toString("base64");
  const cropped = await page.evaluate(
    async ({ png, capture, output }) => {
      const { cropToElement } = (window as unknown as { __viewportImage: typeof import("../src/tabs/viewport-image") })
        .__viewportImage;
      const base64 = await cropToElement(png, capture, output);
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes]));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d")!;
      context.drawImage(bitmap, 0, 0);
      const pixel = (x: number, y: number) => Array.from(context.getImageData(x, y, 1, 1).data.slice(0, 3));
      const [w, h] = [bitmap.width, bitmap.height];
      return {
        base64,
        width: w,
        height: h,
        pixels: [pixel(0, 0), pixel(w - 1, 0), pixel(0, h - 1), pixel(w - 1, h - 1), pixel(w >> 1, h >> 1)],
      };
    },
    { png, capture: prepared.capture as ElementCapture, output },
  );
  return { capture: prepared.capture, ...cropped };
}

const near = (actual: number[], expected: number[], tolerance = 8) =>
  actual.every((value, i) => Math.abs(value - expected[i]!) <= tolerance);

describe("element screenshots", () => {
  it("scrolls an element into view and crops exactly that element at the display's pixel density", async () => {
    const { page, refs } = await openPage();
    const shot = await screenshotElement(page, refs.get("Red")!, { format: "png" });

    expect(shot.capture).toEqual({
      clip: { x: 100, y: 130, width: 120, height: 40 },
      viewport: VIEWPORT,
      truncated: false,
    });
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    expect(shot.base64.startsWith("iVBORw0KGgo")).toBe(true);
    expect([shot.width, shot.height]).toEqual([240, 80]);
    for (const pixel of shot.pixels) expect(pixel).toEqual(RED);
    await page.close();
  });

  it("encodes the crop as JPEG at the requested quality", async () => {
    const { page, refs } = await openPage();
    const shot = await screenshotElement(page, refs.get("Red")!, { format: "jpeg", quality: 50 });
    expect(shot.base64.startsWith("/9j/")).toBe(true);
    expect([shot.width, shot.height]).toEqual([240, 80]);
    for (const pixel of shot.pixels) expect(near(pixel, RED)).toBe(true);
    await page.close();
  });

  it("captures the visible part of an element taller than the viewport, from its top", async () => {
    const { page, refs } = await openPage();
    const shot = await screenshotElement(page, refs.get("Tall")!, { format: "png" });

    expect(shot.capture).toEqual({
      clip: { x: 0, y: 0, width: 200, height: VIEWPORT.height },
      viewport: VIEWPORT,
      truncated: true,
    });
    expect([shot.width, shot.height]).toEqual([400, 600]);
    for (const pixel of shot.pixels) expect(pixel).toEqual(BLUE);
    await page.close();
  });

  it("leaves out what a scrolling container hides", async () => {
    const { page, refs } = await openPage(`
      <div style="height: 400px"></div>
      <div style="margin-left: 50px; width: 150px; height: 100px; overflow: auto; border: 5px solid rgb(0, 255, 0)">
        <div style="height: 30px"></div>
        <section aria-label="Long" style="width: 100px; height: 300px; background: rgb(255, 0, 0)"></section>
        <div style="height: 30px"></div>
      </div>
      <div style="height: 1000px"></div>
    `);
    const shot = await screenshotElement(page, refs.get("Long")!, { format: "png" });

    // The pane's padding box, inside its border: 100px of the section's 300px.
    expect(shot.capture.truncated).toBe(true);
    expect(shot.capture.clip).toMatchObject({ x: 55, width: 100, height: 100 });
    expect([shot.width, shot.height]).toEqual([200, 200]);
    for (const pixel of shot.pixels) expect(pixel).toEqual(RED);
    await page.close();
  });

  it("clips by a scaled container at its visible edge", async () => {
    const { page, refs } = await openPage(`
      <div style="height: 100px"></div>
      <div style="width: 200px; height: 100px; overflow: hidden; border: 10px solid rgb(0, 255, 0); transform: scale(0.5); transform-origin: 0 0">
        <section aria-label="Shrunk" style="width: 100px; height: 300px; background: rgb(255, 0, 0)"></section>
      </div>
      <div style="height: 1000px"></div>
    `);
    const shot = await screenshotElement(page, refs.get("Shrunk")!, { format: "png" });

    // The pane's padding box shows at half size: 100×50 CSS px inside a 5px border, from (5, 105).
    expect(shot.capture).toMatchObject({ clip: { x: 5, y: 105, width: 50, height: 50 }, truncated: true });
    for (const pixel of shot.pixels) expect(pixel).toEqual(RED);
    await page.close();
  });

  it("does not clip an absolutely positioned element by an ancestor it escapes", async () => {
    const { page, refs } = await openPage(`
      <div style="position: relative; height: 200px">
        <div style="width: 50px; height: 50px; overflow: hidden">
          <section aria-label="Escaped" style="position: absolute; left: 20px; top: 20px; width: 160px; height: 80px; background: rgb(0, 0, 255)"></section>
        </div>
      </div>
    `);
    const shot = await screenshotElement(page, refs.get("Escaped")!, { format: "png" });
    expect(shot.capture).toMatchObject({ clip: { x: 20, y: 20, width: 160, height: 80 }, truncated: false });
    for (const pixel of shot.pixels) expect(pixel).toEqual(BLUE);
    await page.close();
  });

  it("measures the element after scroll handlers have moved it", async () => {
    const { page, refs } = await openPage(`
      <header style="height: 64px; background: rgb(0, 255, 0)"></header>
      <div style="height: 1200px"></div>
      <button aria-label="Red" style="display: block; width: 120px; height: 40px; border: 0; background: rgb(255, 0, 0)"></button>
      <div style="height: 1200px"></div>
      <script>
        addEventListener("scroll", () => (document.querySelector("header").style.height = "0px"));
      </script>
    `);
    const shot = await screenshotElement(page, refs.get("Red")!, { format: "png" });
    expect(await page.evaluate(() => document.querySelector("header")!.style.height)).toBe("0px");
    expect([shot.width, shot.height]).toEqual([240, 80]);
    for (const pixel of shot.pixels) expect(pixel).toEqual(RED);
    await page.close();
  });

  it("crops from the visual viewport when the page is pinch-zoomed", async () => {
    const { page, refs } = await openPage(`
      <div style="display: flex; flex-wrap: wrap; width: 400px">
        <div style="width: 200px; height: 150px; background: rgb(0, 255, 0)"></div>
        <div style="width: 200px; height: 150px; background: rgb(0, 255, 0)"></div>
        <div style="width: 200px; height: 150px; background: rgb(0, 255, 0)"></div>
        <section aria-label="Corner" style="width: 200px; height: 150px; background: rgb(0, 0, 255)"></section>
      </div>
    `);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 2 });
    const shot = await screenshotElement(page, refs.get("Corner")!, { format: "png" });

    // At 2× pinch zoom on a 2× display the visual viewport is 200×150 CSS px, 4 image px each.
    expect(shot.capture).toEqual({
      clip: { x: 0, y: 0, width: 200, height: 150 },
      viewport: { width: 200, height: 150 },
      truncated: false,
    });
    expect([shot.width, shot.height]).toEqual([800, 600]);
    for (const pixel of shot.pixels) expect(pixel).toEqual(BLUE);
    await page.close();
  });

  it("refuses a ref the last snapshot did not hand out", async () => {
    const { page } = await openPage();
    const prepared = await page.evaluate(() => window.__loopin!.prepareElementCapture("e999"));
    expect(prepared).toMatchObject({ ok: false, error: { code: "ELEMENT_NOT_FOUND" } });
    await page.close();
  });
});
