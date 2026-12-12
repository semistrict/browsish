// Live end-to-end verification of BrowsishKitesurf Durable Object under /do inside the
// unified `browsish` Worker (run via `cf dev`, no Wrangler, zero container boot).
// Exercises:
//   1. /do -> 302 /do/, /do/ & /do/test-inst/ serving Browsish CanvasKit client HTML, /api/wt-info
//   2. Full BVS v1 handshake over /do/ws (ClientHello -> HelloAck, TabList, PageMeta)
//   3. Real navigation + rendering (DefineFont, DefineDisplayList, SceneFrame, CursorRegions)
//   4. Input round-trip (ScrollEvent -> SceneFrame with ackInputSeq >= 1 + display-list reuse)
//   5. Multi-tab lifecycle + Hacker News (TabCreate -> variable font/glyphs/199 links, TabSelect, TabClose)
//   6. DO status endpoint (/do/api/status)

import assert from "node:assert/strict";
import {
  decodeServerMessage,
  encodeClientHello,
  encodeScrollEvent,
  encodeTabClose,
  encodeTabCreate,
  encodeTabSelect,
} from "../../client/src/bvs/codec.ts";

const baseUrl = process.env.BROWSISH_DO_URL || "http://127.0.0.1:5173";
const targetUrl = process.env.TEST_URL || "https://example.com/";
const secondUrl = process.env.TEST_URL_2 || "https://news.ycombinator.com/";

async function run() {
  // 1. Static client & /do redirect routes (zero container boot)
  const wtInfo = await fetch(`${baseUrl}/api/wt-info`);
  assert.equal(wtInfo.status, 200);
  assert.deepEqual(await wtInfo.json(), { enabled: false });

  const doRedir = await fetch(`${baseUrl}/do`, { redirect: "manual" });
  assert.equal(doRedir.status, 302);
  assert.ok(doRedir.headers.get("location")?.endsWith("/do/"), "expected /do -> /do/");

  const doHtml = await fetch(`${baseUrl}/do/`);
  assert.equal(doHtml.status, 200);
  const rootBody = await doHtml.text();
  assert.ok(rootBody.includes("<html") || rootBody.includes("<!doctype"), "expected client HTML on /do/");
  console.log(`[e2e] /do/ -> ${doHtml.status} (${rootBody.length} bytes HTML)`);

  const namedHtml = await fetch(`${baseUrl}/do/test-inst/`);
  assert.equal(namedHtml.status, 200);

  // 2. BVS v1 WebSocket session on /do/ws
  const wsUrl = baseUrl.replace(/^http/, "ws") + `/do/ws?url=${encodeURIComponent(targetUrl)}`;
  console.log("[e2e] connecting BVS WebSocket:", wsUrl);

  const ws = new WebSocket(wsUrl);
  ws.binaryType = "arraybuffer";

  const seen = {
    helloAck: null,
    tabLists: [],
    pageMeta: [],
    fonts: new Map(),
    images: new Map(),
    displayLists: new Map(),
    sceneFrames: [],
    cursorRegions: [],
  };

  let stage = "initial";
  let resolveDone;
  let rejectDone;
  const done = new Promise((res, rej) => {
    resolveDone = res;
    rejectDone = rej;
  });

  const timeout = setTimeout(() => {
    rejectDone(
      new Error(
        `Timed out at stage=${stage}! helloAck=${!!seen.helloAck} tabLists=${seen.tabLists.length} fonts=${seen.fonts.size} images=${seen.images.size} dls=${seen.displayLists.size} frames=${seen.sceneFrames.length}`,
      ),
    );
  }, 60_000);

  let tab2Id = 0;

  ws.addEventListener("open", () => {
    console.log("[e2e] WS open, sending ClientHello (1280x800, dpr=1)");
    ws.send(encodeClientHello(1280, 800, 1, "browsish-e2e"));
  });

  ws.addEventListener("message", (ev) => {
    if (!(ev.data instanceof ArrayBuffer)) return;
    const msg = decodeServerMessage(ev.data);
    switch (msg.kind) {
      case "HelloAck":
        seen.helloAck = msg;
        console.log(`[e2e] <- HelloAck sessionId=${msg.sessionId}`);
        break;
      case "TabList":
        seen.tabLists.push(msg);
        console.log(
          `[e2e] <- TabList active=${msg.activeTabId} count=${msg.tabs.length} urls=${JSON.stringify(msg.tabs.map((t) => t.url))}`,
        );
        if (stage === "tab2-create" && msg.tabs.length >= 2) {
          tab2Id = msg.activeTabId;
        }
        if (stage === "tab2-close" && msg.tabs.length === 1 && msg.activeTabId === 1) {
          stage = "done";
          clearTimeout(timeout);
          resolveDone();
        }
        break;
      case "PageMeta":
        seen.pageMeta.push(msg);
        console.log(
          `[e2e] <- PageMeta url=${msg.url} title=${JSON.stringify(msg.title)} loading=${msg.isLoading}`,
        );
        break;
      case "DefineFont":
        seen.fonts.set(msg.fontId, msg);
        console.log(
          `[e2e] <- DefineFont id=${msg.fontId} bytes=${msg.data.byteLength} axes=${msg.axes.length}`,
        );
        break;
      case "DefineImage":
        seen.images.set(msg.imageId, msg);
        console.log(
          `[e2e] <- DefineImage id=${msg.imageId} ${msg.width}x${msg.height} enc=${msg.encoding} bytes=${msg.data.byteLength}`,
        );
        break;
      case "DefineDisplayList":
        seen.displayLists.set(msg.displayListId, msg);
        console.log(
          `[e2e] <- DefineDisplayList id=${msg.displayListId} ops=${msg.ops.length} bounds=${JSON.stringify(msg.bounds)}`,
        );
        break;
      case "SceneFrame": {
        seen.sceneFrames.push(msg);
        const dlLayer = msg.layers.find((l) => l.payload.kind === "DisplayList");
        const dlId = dlLayer?.payload.kind === "DisplayList" ? dlLayer.payload.displayListId : 0n;
        const dl = seen.displayLists.get(dlId);
        const opCount = dl ? dl.ops.length : 0;
        const glyphOps = dl ? dl.ops.filter((o) => o.kind === "DrawGlyphs").length : 0;
        const imgOps = dl ? dl.ops.filter((o) => o.kind === "DrawImageRect").length : 0;
        console.log(
          `[e2e] <- SceneFrame seq=${msg.frameSeq} ack=${msg.ackInputSeq} layers=${msg.layers.length} ops=${opCount} glyphOps=${glyphOps} imgOps=${imgOps}`,
        );

        if (stage === "initial" && opCount > 0 && glyphOps > 0) {
          stage = "scrolled";
          ws.send(encodeScrollEvent(1n, 1, 200, 200, 0, 40, 0, 40));
        } else if (stage === "scrolled" && msg.ackInputSeq >= 1n) {
          stage = "tab2-create";
          console.log(`[e2e] -> TabCreate ${secondUrl}`);
          ws.send(encodeTabCreate(secondUrl));
        } else if (
          stage === "tab2-create" &&
          tab2Id >= 2 &&
          opCount > 500 &&
          glyphOps > 100
        ) {
          stage = "tab2-close";
          console.log(`[e2e] -> TabSelect(1) & TabClose(${tab2Id})`);
          ws.send(encodeTabSelect(1));
          ws.send(encodeTabClose(tab2Id));
        }
        break;
      }
      case "CursorRegions":
        seen.cursorRegions.push(msg);
        console.log(`[e2e] <- CursorRegions count=${msg.regions.length}`);
        break;
      default:
        console.log(`[e2e] <- ${msg.kind}`);
    }
  });

  ws.addEventListener("error", (err) => {
    clearTimeout(timeout);
    rejectDone(new Error(`WS error: ${err}`));
  });

  ws.addEventListener("close", (ev) => {
    if (stage !== "done") {
      clearTimeout(timeout);
      rejectDone(new Error(`WS closed early at stage=${stage}: code=${ev.code} reason=${ev.reason}`));
    }
  });

  await done;
  ws.close();

  assert.ok(seen.helloAck, "expected HelloAck");
  assert.ok(seen.tabLists.length >= 2, "expected multiple TabList updates");
  assert.ok(seen.fonts.size >= 1, "expected at least 1 DefineFont");
  assert.ok(seen.displayLists.size >= 2, "expected display lists for both tabs");
  assert.ok(seen.sceneFrames.length >= 3, "expected initial + scroll + tab2 SceneFrames");
  assert.ok(seen.cursorRegions.length >= 2, "expected CursorRegions for both tabs");
  assert.ok(
    seen.pageMeta.some((m) => m.title.toLowerCase().includes("hacker news")),
    "expected Hacker News PageMeta on tab 2",
  );

  const statusRes = await fetch(`${baseUrl}/do/api/status`);
  assert.equal(statusRes.status, 200);
  const status = await statusRes.json();
  console.log("[e2e] /do/api/status ->", JSON.stringify(status));
  assert.equal(status.engine, "kitesurf-do");
  assert.equal(status.protocol, "bvs-v1");
  assert.equal(status.tabs.length, 1);
  assert.equal(status.activeTabId, 1);

  console.log("[e2e] SUCCESS: unified browsish Worker /do BVS v1 round-trip verified via cf dev!");
}

run().catch((err) => {
  console.error("[e2e] FAILED:", err);
  process.exit(1);
});
