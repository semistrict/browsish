#!/usr/bin/env node
// End-to-end test of typing ahead (docs/PROTOCOL.md): a viewer draws what is typed before the page
// does, and once everything has settled shows the page exactly, pixel for pixel, as if it had not.
//
// Nothing here is timed. A relay between the viewer and Browsish keeps the server's messages back
// while a key is pressed, so whatever shows then the viewer drew by itself; then it lets them
// through. Per field:
//   - ahead: with the messages kept back, the letters are there (or, where they cannot be
//     guessed, nothing has changed), and look as they do in the end;
//   - settled: the screen is what the viewer draws of the scene alone.
// Then what may come in between (SITUATIONS): a paste, another tab, a lost connection, another
// viewer. And of the whole page in the end: it is what a viewer that never types ahead shows, and
// close to Chromium's own screenshot.
//
// Usage: node tests/e2e/test_typing_ahead.mjs --bin target/release/browsish-chrome/chrome \
//          [--server ...] [--client-dir client/dist] [--chrome chrome] [--only NAME] [--out DIR]

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { parseArgs } from "node:util";

import { startRelay } from "../slow_net/relay.mjs";
import { api, evaluateInTab, openTab, sleep, startBrowsish, startHeadlessChrome, waitFor } from "./harness.mjs";

const { values: opts } = parseArgs({
  options: {
    bin: { type: "string" },
    server: { type: "string" },
    "client-dir": { type: "string" },
    chrome: { type: "string", default: process.env.CHROME_BIN ?? "chrome" },
    port: { type: "string", default: "4921" },
    "cdp-port": { type: "string", default: "9391" },
    /** Only the fields whose name has this in it. */
    only: { type: "string", default: "" },
    /** Where the screenshots of what fails go. */
    out: { type: "string", default: "/tmp/typing-ahead" },
  },
});
assert.ok(opts.bin, "pass --bin (a Browsish Chrome bundle's chrome)");
// Chromium rasterizes, as in the Cloudflare container, so that its screenshots show the page.
process.env.BROWSISH_ENABLE_RASTER = "1";

const VIEW = { width: 1280, height: 800 };
const BOX = { width: 300, height: 56 };

/**
 * The fields. `html` has `ID` for the field's id; `keys` are typed one by one (more than one
 * letter is a key's name). `ahead`: whether what is typed can show before the page has it.
 * `value` is what the field holds in the end. `guess` is how many pixels of the guess may
 * differ from what the page then draws: kerning and ligatures are not guessed, nor what is under
 * the caret of a letter that was not typed here. It is null where the guess itself is wrong.
 */
const FIELDS = {
  plain: { html: `<input id=ID>`, keys: [..."Hello, world 42"] },
  "after text it has": { html: `<input id=ID value="It has ">`, keys: [..."more"], value: "It has more" },
  "after a letter it has": { html: `<input id=ID value=now>`, keys: [..."here"], value: "nowhere", guess: 30 },
  "a letter at a time": { html: `<input id=ID>`, keys: [..."wow"], letterByLetter: true },
  "tall line": { html: `<input id=ID style="line-height:33px;font-size:15px">`, keys: [..."tall"] },
  "half a pixel off": { html: `<input id=ID style="margin:0.5px 0 0 0.5px;font-size:15.5px">`, keys: [..."half"] },
  monospace: { html: `<input id=ID style="font:14px monospace">`, keys: [..."x = f(y);"] },
  "small and spaced out": { html: `<input id=ID style="font-size:11px;letter-spacing:2px">`, keys: [..."spaced"] },
  "light on dark": { html: `<input id=ID style="background:#123;color:#fed;caret-color:#0f0;font-size:20px">`, keys: [..."night"] },
  "on a gradient": { html: `<input id=ID style="background:linear-gradient(#fff,#8cf);border:0;height:30px">`, keys: [..."sky"] },
  "caret hidden": { html: `<input id=ID style="caret-color:transparent">`, keys: [..."none"] },
  "bold font": { html: `<input id=ID style="font-weight:bold">`, keys: [..."heavy"] },
  "text area": { html: `<textarea id=ID rows=2></textarea>`, keys: [..."some notes"] },
  "text area, second line": { html: `<textarea id=ID rows=2>one\n</textarea>`, keys: [..."two"], value: "one\ntwo" },
  backspace: { html: `<input id=ID>`, keys: [..."helq", "Backspace", ..."lo!!", "Backspace"], value: "hello!" },
  "in a shadow tree": { html: `<x-field id=ID></x-field>`, keys: [..."shadow"] },
  "in a frame": { html: `<iframe id=ID srcdoc="<body style='margin:0' spellcheck=false><input style='caret-animation:manual'>" style="border:0;width:200px;height:30px"></iframe>`, keys: [..."framed"] },
  "in a scrolled box": {
    html: `<div style="height:40px;width:220px;overflow:auto"><div style="height:60px"></div><input id=ID><div style="height:60px"></div></div>`,
    keys: [..."scrolled"],
    setUp: `f.parentNode.scrollTop = 50`,
  },
  "moved by a transform": { html: `<div style="transform:translate(12px,3px)"><input id=ID></div>`, keys: [..."moved"] },
  "six characters at most": { html: `<input id=ID maxlength=6>`, keys: [..."12345678"], value: "123456" },
  "kerned letters": { html: `<input id=ID style="font-size:24px">`, keys: [..."AVAToTo"], guess: Infinity },
  ligatures: { html: `<input id=ID style="font-size:20px">`, keys: [..."office"], guess: Infinity },

  password: { html: `<input id=ID type=password>`, keys: [..."secret"], ahead: false },
  centered: { html: `<input id=ID style="text-align:center">`, keys: [..."middle"], ahead: false },
  "right to left": { html: `<input id=ID dir=rtl>`, keys: [..."right"], ahead: false },
  "shown in capitals": { html: `<input id=ID style="text-transform:uppercase">`, keys: [..."capital"], ahead: false },
  "read only": { html: `<input id=ID readonly value=fixed>`, keys: [..."no"], value: "fixed", ahead: false },
  "caret in the middle": { html: `<input id=ID value=ends>`, keys: [..."xy"], setUp: `f.setSelectionRange(2, 2)`, value: "enxyds", ahead: false },
  "text selected": { html: `<input id=ID value=replaced>`, keys: [..."new"], setUp: `f.select()`, value: "new", ahead: false },
  "scrolled sideways": { html: `<input id=ID style="width:80px" value="longer than it is wide">`, keys: [..."er"], setUp: `f.setSelectionRange(99, 99)`, value: "longer than it is wideer", ahead: false },
  "taken letter by letter": { html: `<div id=ID contenteditable style="border:1px solid"></div>`, keys: [..."rich"], ahead: false },

  // What is drawn ahead is wrong here, and must be gone in the end.
  "digits only": { html: `<input id=ID onbeforeinput="if(/[^0-9]/.test(event.data??''))event.preventDefault()">`, keys: [..."1a2b3"], value: "123", guess: null },
  "nothing at all": { html: `<input id=ID onkeydown="event.preventDefault()">`, keys: [..."abc"], value: "", guess: null },
  "made capital by the page": { html: `<input id=ID oninput="this.value=this.value.toUpperCase()">`, keys: [..."loud"], value: "LOUD", guess: null },
  "grouped by the page": { html: `<input id=ID oninput="this.value=this.value.replace(/ /g,'').replace(/(.{4})(?=.)/g,'$1 ')">`, keys: [..."4242424242"], value: "4242 4242 42", guess: null },
  "changed later by the page": { html: `<input id=ID oninput="setTimeout(()=>{this.value=this.value.replaceAll('u','v')},120)">`, keys: [..."sum"], value: "svm", guess: null },
  "drawn late by its page": {
    html: `<input id=ID onkeydown="requestAnimationFrame(() => { const until = performance.now() + 400; while (performance.now() < until); })">`,
    keys: [..."late"],
  },
  "cleared by Enter": { html: `<input id=ID onkeydown="if(event.key==='Enter')this.value=''">`, keys: [..."sent", "Enter"], value: "", guess: null },
  "a new line by Enter": { html: `<textarea id=ID rows=2></textarea>`, keys: [..."ab", "Enter", ..."cd"], value: "ab\ncd", guess: null },
  "wrapped lines": { html: `<textarea id=ID rows=2 style="width:90px"></textarea>`, keys: [..."wrap these words"], guess: null },
  "to the edge and past it": { html: `<input id=ID style="width:70px">`, keys: [..."past the edge"], guess: null },
  "a dozen arrows": { html: `<input id=ID>`, keys: [..."bd", "ArrowLeft", "c", "End", "e", "Home", "a"], value: "abcde", guess: null },
  "on to the next field": {
    html: `<input id=ID maxlength=2 size=3 oninput="if(this.value.length===2)this.nextElementSibling.focus()"><input size=6>`,
    keys: [..."12345"],
    value: "12",
    guess: null,
  },
  tab: { html: `<input id=ID size=5><input size=6>`, keys: [..."one", "Tab", ..."two"], value: "one", guess: null },
};

const CODES = { Backspace: 8, Tab: 9, Enter: 13, End: 35, Home: 36, ArrowLeft: 37 };

function pageHtml(fields) {
  const boxes = fields.map((html, i) => {
    const [left, top] = boxAt(i);
    return `<div class=box style="left:${left}px;top:${top}px">${html.replaceAll("ID", `f${i}`)}</div>`;
  });
  // The caret does not blink, or no two screenshots of a page would be the same.
  return `<!doctype html><html><head><meta charset=utf-8><title>typing</title><style>
body{margin:0;font:16px sans-serif;background:#fff}
input,textarea,[contenteditable]{font:16px sans-serif;caret-animation:manual;outline:none;resize:none}
.box{position:absolute;width:${BOX.width}px;height:${BOX.height}px;overflow:hidden}
</style></head><body spellcheck=false><script>
customElements.define("x-field", class extends HTMLElement {
  connectedCallback() { this.attachShadow({ mode: "open" }).innerHTML = "<input style='caret-animation:manual;outline:none'>"; }
});
</script>${boxes.join("")}</body></html>`;
}

/** In the page: the element the letters of field `i` go to. */
const fieldOf = (i) => `(() => {
  const e = document.getElementById("f${i}");
  return e.shadowRoot?.querySelector("input") ?? e.contentDocument?.querySelector("input") ?? e;
})()`;

/**
 * A blank page that compares pictures, all of them or their `rect`. Channels of a pixel may differ
 * by `tolerance`; `resize` makes the first as large as the second.
 */
async function startComparer(cdp) {
  const page = await openTab(cdp, "about:blank");
  await page.evaluate(`globalThis.compare = async (a, b, { rect, tolerance = 0, resize = false }) => {
    const load = async (png) => createImageBitmap(await (await fetch("data:image/png;base64," + png)).blob());
    const [first, second] = [await load(a), await load(b)];
    const sizes = [first, second].map((image) => image.width + "x" + image.height);
    if (!resize && sizes[0] !== sizes[1]) throw new Error("pictures of " + sizes.join(" and "));
    const [x, y, w, h] = rect ?? [0, 0, second.width, second.height];
    const pixels = (image) => {
      const ctx = new OffscreenCanvas(w, h).getContext("2d");
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(image, -x, -y, second.width, second.height);
      return { data: ctx.getImageData(0, 0, w, h).data, w };
    };
    const [p, q] = [pixels(first), pixels(second)];
    let differing = 0, most = 0, sum = 0;
    let box = null;
    for (let i = 0; i < p.data.length; i += 4) {
      const d = Math.max(...[0, 1, 2].map((c) => Math.abs(p.data[i + c] - q.data[i + c])));
      sum += d;
      if (d <= tolerance) continue;
      differing += 1;
      most = Math.max(most, d);
      const x = (i / 4) % p.w, y = Math.floor(i / 4 / p.w);
      box = box ? [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)] : [x, y, x, y];
    }
    return { differing, most, mean: sum / (p.data.length / 4), box };
  }`);
  return (a, b, how = {}) => page.evaluate(`compare(${JSON.stringify(a)}, ${JSON.stringify(b)}, ${JSON.stringify(how)})`);
}

/** Letters that come and go like those of a bad connection, the same on every run. */
function randomly(seed) {
  let state = seed;
  return (n) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 16) % n;
  };
}

/**
 * What may come in between, each in a field of its own (`f0`, ...) that has the focus. `act` types
 * and returns what the field is to hold in the end.
 */
const SITUATIONS = {
  "a paste while typing": async ({ viewer, relay, type }) => {
    relay.hold("toViewer");
    await type("ab");
    await viewer.evaluate(`(() => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "XYZ");
      window.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    })()`);
    await type("cd");
    await sleep(300);
    relay.release("toViewer");
    return "abXYZcd";
  },
  "messages held up both ways": async ({ relay, type }) => {
    const random = randomly(7);
    let text = "";
    for (let i = 0; i < 60; i++) {
      const direction = random(2) ? "toViewer" : "toServer";
      if (random(3) === 0) relay.hold(direction);
      if (random(3) === 0) relay.release(direction);
      if (random(5) === 0) {
        await type(["Backspace"]);
        text = text.slice(0, -1);
      } else {
        const letter = "abcdefgh"[random(8)];
        await type(letter);
        text += letter;
      }
      await sleep(random(50));
    }
    relay.release("toServer");
    relay.release("toViewer");
    return text;
  },
  "another tab and back": async ({ viewer, relay, type, tabId }) => {
    relay.hold("toViewer");
    await type("left");
    await viewer.evaluate(`window.__browsish.tabCreate("about:blank")`);
    relay.release("toViewer");
    await waitFor("the other tab", async () => (await viewer.state()).activeTabId !== tabId);
    await viewer.evaluate(`window.__browsish.tabSelect(${tabId})`);
    await waitFor("the tab again", async () => (await viewer.state()).activeTabId === tabId);
    return "left";
  },
  "a lost connection": async ({ viewer, relay, type }) => {
    relay.hold("toViewer");
    await type("lost");
    await sleep(300);
    relay.drop();
    await waitFor("the connection to be gone", async () => !(await viewer.state()).connected);
    relay.release("toViewer");
    await waitFor("the viewer to connect again", async () => (await viewer.state()).connected, 30_000);
    await type("no");
    return "lostno";
  },
  "another viewer typing": async ({ relay, type, open, viewer, inPage }) => {
    const other = await open();
    // The viewers have a connection each: only the page says whose letter came first.
    const pageHas = (text) =>
      waitFor(`the page to have "${text}"`, async () => (await inPage("document.activeElement.value")) === text);
    try {
      await other.evaluate(`document.getElementById("surface").focus()`);
      relay.hold("toViewer");
      await type("ab");
      await pageHas("ab");
      await pressIn(other, "o");
      await pageHas("abo");
      await type("cd");
      await sleep(300);
      relay.release("toViewer");
      await waitFor("both to be done", async () => (await viewer.state()).typing.waiting === 0);
    } finally {
      await other.send("Page.close");
    }
    return "abocd";
  },
  "a caret that blinks": async ({ relay, type, inPage }) => {
    await inPage(`document.activeElement.style.caretAnimation = "auto"`);
    for (const letter of "blinking") {
      relay.hold("toViewer");
      await type(letter);
      await sleep(180);
      relay.release("toViewer");
    }
    await sleep(700);
    await inPage(`document.activeElement.style.caretAnimation = "manual"`);
    return "blinking";
  },
};

async function pressIn(viewer, key) {
  const text = key.length === 1 ? key : key === "Enter" ? "\r" : "";
  const event = {
    key,
    code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
    windowsVirtualKeyCode: CODES[key] ?? key.toUpperCase().charCodeAt(0),
  };
  await viewer.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...event, text, unmodifiedText: text });
  await viewer.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
}

/** Where box `i` is, in CSS px. */
const boxAt = (i) => [20 + (i % 4) * (BOX.width + 12), 10 + Math.floor(i / 4) * (BOX.height + 12), BOX.width, BOX.height];

/** Types in every field with a viewer of `dpr` device pixels per CSS px; returns what failed. */
async function run(dpr, port, cdpPort) {
  const fields = Object.entries(FIELDS).filter(([name]) => name.includes(opts.only));
  const log = (line) => console.log(`${dpr}x ${line}`);
  const situations = Object.entries(SITUATIONS).filter(([name]) => name.includes(opts.only));
  const failures = [];
  const stops = [];
  try {
    const pages = {
      "/": pageHtml(fields.map(([, { html }]) => html)),
      "/situations": pageHtml(situations.map(() => FIELDS.plain.html)),
    };
    const site = http.createServer((req, res) => {
      const html = pages[req.url];
      res.writeHead(html ? 200 : 404, { "Content-Type": "text/html" }).end(html);
    });
    await new Promise((r) => site.listen(0, "127.0.0.1", r));
    stops.push(() => new Promise((r) => (site.close(r), site.closeAllConnections())));
    const siteUrl = `http://127.0.0.1:${site.address().port}`;
    const browsish = await startBrowsish({
      bin: opts.bin,
      server: opts.server,
      clientDir: opts["client-dir"],
      port,
      cdpPort,
      startUrl: `${siteUrl}/`,
    });
    stops.push(browsish.stop);
    const chrome = await startHeadlessChrome({ bin: opts.chrome, cdpPort: cdpPort + 1 });
    stops.push(chrome.stop);
    const relay = await startRelay({ listenHost: "127.0.0.1", listenPort: port + 1, serverPort: port });
    stops.push(relay.stop);
    const plainRelay = await startRelay({
      listenHost: "127.0.0.1",
      listenPort: port + 2,
      serverPort: port,
      without: ["typing"],
    });
    stops.push(plainRelay.stop);
    const compare = await startComparer(chrome.cdp);

    const open = async (relayPort) => {
      const page = await openTab(chrome.cdp, "about:blank");
      await page.send("Emulation.setDeviceMetricsOverride", { ...VIEW, deviceScaleFactor: dpr, mobile: false });
      await page.send("Page.navigate", { url: `http://127.0.0.1:${relayPort}/?hud=0&bare=1&transport=ws` });
      const state = () => page.evaluate("window.__browsish?.getState?.() ?? null");
      await waitFor("the viewer to draw", async () => (await state())?.frameSeq > 0, 60_000);
      return { ...page, state, screenshot: async () => (await page.send("Page.captureScreenshot", { format: "png" })).data };
    };
    /** Waits until `viewer` has shown the same scene for a while, and nothing is on its way. */
    const settle = async (viewer) => {
      let since = Date.now();
      let last = null;
      await waitFor("the page to be still", async () => {
        const { frameSeq, typing } = await viewer.state();
        const now = `${frameSeq} ${typing.waiting}`;
        if (now !== last) [last, since] = [now, Date.now()];
        return typing.waiting === 0 && Date.now() - since > 450;
      }, 20_000);
    };
    const viewer = await open(port + 1);
    const { tabs } = await api(browsish.base, "/api/tabs");
    const inPage = (expression) => evaluateInTab(browsish.base, tabs[0].tab_id, expression);
    await waitFor("the page", () => inPage(`document.querySelectorAll(".box").length === ${fields.length}`));
    await settle(viewer);

    const mouse = (type, x, y) =>
      viewer.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1 });
    const click = async (x, y) => {
      await mouse("mousePressed", x, y);
      await mouse("mouseReleased", x, y);
    };
    const type = async (keys) => {
      for (const key of keys) await pressIn(viewer, key);
    };
    const fail = async (name, why, shots) => {
      failures.push(`${dpr}x ${name}: ${why}`);
      log(`[FAIL] ${name}: ${why}`);
      await fs.mkdir(opts.out, { recursive: true });
      for (const [shot, png] of Object.entries(shots)) {
        await fs.writeFile(path.join(opts.out, `${dpr}x ${name} ${shot}.png`.replaceAll(" ", "_")), Buffer.from(png, "base64"));
      }
    };
    /** Waits for field `i` to hold `value` and all to be still, and takes the pictures of that. */
    const settledShots = async (i, value) => {
      await waitFor(`the field to hold ${JSON.stringify(value)}`, async () => {
        const now = await inPage(`(() => { const f = ${fieldOf(i)}; return f.value ?? f.textContent; })()`);
        if (now !== value) throw new Error(`it holds ${JSON.stringify(now)}`);
        return true;
      });
      await settle(viewer);
      return { settled: await viewer.screenshot(), plain: await viewer.evaluate("window.__browsish.capturePngBase64()") };
    };
    const isThePages = (left) =>
      left.differing === 0 ? [] : [`once settled, ${left.differing} px are not the page's (by up to ${left.most}, in ${left.box})`];
    const deviceBox = (i) => boxAt(i).map((v) => v * dpr);
    /** What is on the screen, and what the viewer draws of the scene alone, which rounds colors otherwise. */
    const leftOver = (shots, i) => compare(shots.settled, shots.plain, { rect: deviceBox(i), tolerance: 2 });

    for (const [i, [name, field]] of fields.entries()) {
      const { keys, setUp, value = keys.join(""), ahead = true, guess = 0, letterByLetter = false } = field;
      const shots = {};
      try {
        const [x, y, w, h] = await inPage(`(() => {
          const f = ${fieldOf(i)};
          ${setUp && setUp.includes("scroll") ? setUp : ""};
          const r = f.getBoundingClientRect(), o = f.ownerDocument.defaultView.frameElement?.getBoundingClientRect();
          return [r.x + (o?.x ?? 0), r.y + (o?.y ?? 0), r.width, r.height];
        })()`);
        const rect = deviceBox(i);
        await settle(viewer);
        await click(Math.min(x + w, boxAt(i)[0] + BOX.width) - 6, y + h / 2);
        await waitFor("the field to have the focus", () => inPage(`(() => { const f = ${fieldOf(i)}; return f.getRootNode().activeElement === f; })()`));
        if (setUp && !setUp.includes("scroll")) await inPage(`(() => { const f = ${fieldOf(i)}; ${setUp}; })()`);
        await settle(viewer);
        shots.before = await viewer.screenshot();
        const counts = (await viewer.state()).typing;

        relay.hold("toViewer");
        try {
          for (const key of letterByLetter ? keys.slice(0, -1) : []) {
            await type(key);
            relay.release("toViewer");
            await settle(viewer);
            relay.hold("toViewer");
          }
          await type(letterByLetter ? keys.slice(-1) : keys);
          await sleep(300);
          shots.ahead = await viewer.screenshot();
        } finally {
          relay.release("toViewer");
        }
        Object.assign(shots, await settledShots(i, value));

        const typed = await compare(shots.before, shots.ahead, { rect });
        const left = await leftOver(shots, i);
        const off = await compare(shots.ahead, shots.settled, { rect });
        const after = (await viewer.state()).typing;
        const judged = `${after.right - counts.right} right, ${after.wrong - counts.wrong} wrong`;
        const problems = isThePages(left);
        if (ahead && typed.differing === 0) problems.push("nothing showed before the page had it");
        if (!ahead && typed.differing > 0) problems.push(`${typed.differing} px changed before the page had it`);
        if (ahead && guess !== null && off.differing > guess) {
          problems.push(`${off.differing} px of the guess were off (by up to ${off.most}, in ${off.box}; ${guess} allowed)`);
        }
        if (ahead && guess !== null && after.wrong > counts.wrong) problems.push("a guess was judged wrong");
        if (problems.length > 0) await fail(name, `${problems.join("; ")} (${judged})`, shots);
        else log(`[PASS] ${name}: ${ahead ? `${off.differing} px of the guess off` : "nothing guessed"}, ${judged}`);
      } catch (err) {
        shots.error = await viewer.screenshot();
        await fail(name, err.message, shots);
      }
    }

    // The whole page: against a viewer that never typed ahead, and Chromium's own picture.
    const shots = { typed: await viewer.screenshot() };
    const plain = await open(port + 2);
    await settle(plain);
    // The first viewer's pointer.
    await plain.evaluate(`document.getElementById("mp-cursor-layer").style.display = "none"`);
    shots.plain = await plain.screenshot();
    await plain.send("Page.close");
    const reference = await fetch(`${browsish.base}/api/tabs/${tabs[0].tab_id}/reference.png`);
    shots.chromium = Buffer.from(await reference.arrayBuffer()).toString("base64");
    const same = await compare(shots.typed, shots.plain);
    const close = await compare(shots.typed, shots.chromium, { resize: true });
    log(`the page in the end: ${same.differing} px unlike a viewer that does not type ahead; ${close.mean.toFixed(2)} of 255 from Chromium's screenshot`);
    if (same.differing > 0 || !(close.mean < 3)) await fail("the page in the end", JSON.stringify({ same, close }), shots);

    await viewer.evaluate(`window.__browsish.navigate("${siteUrl}/situations")`);
    await waitFor("the page of situations", () =>
      inPage(`location.pathname === "/situations" && document.querySelectorAll(".box").length === ${situations.length}`),
    );
    for (const [i, [name, act]] of situations.entries()) {
      const shots = {};
      try {
        await settle(viewer);
        const [x, y] = boxAt(i);
        await click(x + 60, y + 10);
        await waitFor("the field to have the focus", () => inPage(`document.activeElement?.id === "f${i}"`));
        await settle(viewer);
        const counts = (await viewer.state()).typing;
        const value = await act({ viewer, relay, type, inPage, tabId: tabs[0].tab_id, open: () => open(port + 2) });
        Object.assign(shots, await settledShots(i, value));
        const problems = isThePages(await leftOver(shots, i));
        const after = (await viewer.state()).typing;
        const [right, wrong] = [after.right - counts.right, after.wrong - counts.wrong];
        if (wrong > 0 && name !== "another viewer typing") problems.push(`${wrong} guesses were judged wrong`);
        if (problems.length > 0) await fail(name, problems.join("; "), shots);
        else log(`[PASS] ${name} (${right} right, ${wrong} wrong)`);
      } catch (err) {
        for (const direction of ["toServer", "toViewer"]) relay.release(direction);
        shots.error = await viewer.screenshot();
        await fail(name, err.message, shots);
      }
    }
  } finally {
    for (const stop of stops.reverse()) await stop();
  }
  return failures;
}

const port = Number(opts.port);
const cdpPort = Number(opts["cdp-port"]);
const failures = (await Promise.all([run(1, port, cdpPort), run(2, port + 10, cdpPort + 10)])).flat();
if (failures.length > 0) {
  console.error(`typing ahead e2e: ${failures.length} failed (screenshots in ${opts.out})\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
console.log("typing ahead e2e: OK");
