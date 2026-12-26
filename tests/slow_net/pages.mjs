// The pages the slow-network benchmark views, and the stamp that measures them.
//
// Every page paints a *stamp* in its top left corner: black and white cells spelling the time it
// was painted and how many key presses the page had handled. A probe in the viewer reads the
// stamp back off the viewer's canvas on every display frame. So "how old is what the viewer
// shows" and "how long until a key press shows" are read from pixels, whatever protocol brought
// them there.

import crypto from "node:crypto";
import http from "node:http";
import zlib from "node:zlib";

const CELL = 10;
const COLUMNS = 24;
const TIME_BITS = 24; // ms since the epoch the driver gives: 4.6 hours
const COUNT_BITS = 12;
const CHECK_BITS = 12;
const BITS = TIME_BITS + COUNT_BITS + CHECK_BITS;
const STAMP = { cell: CELL, columns: COLUMNS, rows: BITS / COLUMNS, TIME_BITS, COUNT_BITS, CHECK_BITS };

// Runs in both pages: a stamp torn between two paints fails its check.
const stampCheck = `(time, count) => (Math.imul(time ^ (count << 7), 0x9e3779b1) >>> 0) % ${2 ** CHECK_BITS}`;

const PAGE_SCRIPT = `
  const S = ${JSON.stringify(STAMP)}, check = ${stampCheck};
  const epoch = Number(new URLSearchParams(location.search).get("epoch"));
  const cells = document.querySelectorAll("#stamp i");
  let count = 0;
  const stamp = () => {
    const time = Date.now() - epoch;
    let i = 0;
    for (const [value, bits] of [[time, S.TIME_BITS], [count, S.COUNT_BITS], [check(time, count), S.CHECK_BITS]]) {
      for (let b = bits - 1; b >= 0; b--) cells[i++].style.background = (value >>> b) & 1 ? "#fff" : "#000";
    }
  };
  const every = (ms, change) => {
    let last = 0;
    const frame = (now) => {
      if (now - last >= ms) { last = now; change?.(); stamp(); }
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  };
  addEventListener("keydown", () => { count += 1; onKey?.(count); stamp(); });
  let onKey = null;
`;

const WORDS =
  "remote browser draws vector page locally while network carries only what changed between frames and input returns".split(" ");
const paragraph = (i) =>
  Array.from({ length: 60 }, (_, w) => WORDS[(i * 7 + w * w) % WORDS.length]).join(" ");
const article = (paragraphs) =>
  Array.from({ length: paragraphs }, (_, i) => `<h3>Section ${i + 1}</h3><p>${paragraph(i)}</p>`).join("");

const document = ({ title, body, style = "", script, stampPosition = "absolute" }) => `<!doctype html>
<html><head><meta charset=utf-8><title>${title}</title><style>
body{margin:0;padding:40px 24px 24px;font:15px/1.5 sans-serif}
#stamp{position:${stampPosition};left:0;top:0;width:${CELL * COLUMNS}px;display:flex;flex-wrap:wrap}
#stamp i{width:${CELL}px;height:${CELL}px;background:#000}
${style}</style></head><body><div id=stamp>${"<i></i>".repeat(BITS)}</div>${body}
<script>${PAGE_SCRIPT}${script}</script></body></html>`;

/** A text field whose letters are all as wide, and whose red caret says how many there are. */
const FIELD = { top: 40, height: 24, width: 990, letter: 10 };
const FIELD_STYLE = `#field{position:absolute;left:0;top:${FIELD.top}px;width:${FIELD.width}px;height:${FIELD.height}px;
box-sizing:border-box;border:0;padding:0;outline:none;font:14px monospace;background:#fff;caret-color:#f00;caret-animation:manual}`;

export const IMAGES = 12;
const GALLERY_STYLE = "#gallery{display:flex;flex-wrap:wrap;gap:6px}#gallery img{width:120px;height:120px}";
const IMAGE_SIDE = 128; // incompressible RGB: about 49 KB each

/** What the viewer does with each page, and what the page does meanwhile. */
export const WORKLOADS = {
  // Text typed into a long document that is otherwise still: small changes to a large layer.
  typing: {
    keyEveryMs: 150,
    html: () =>
      document({
        title: "typing",
        body: `<p id=typed style="height:48px;overflow:hidden">Typed: </p>${article(60)}`,
        script: `onKey = (n) => { typed.textContent += "abcdefgh "[n % 9]; }; stamp();`,
      }),
  },
  // The same into a text field, which a viewer may draw before the page does.
  field: {
    keyEveryMs: 150,
    field: true,
    html: () =>
      document({
        title: "field",
        style: FIELD_STYLE,
        body: `<input id=field><div style="height:40px"></div>${article(60)}`,
        script: `
          const ctx = document.createElement("canvas").getContext("2d");
          ctx.font = getComputedStyle(field).font;
          field.style.letterSpacing = ${FIELD.letter} - ctx.measureText("a").width + "px";
          field.focus(); stamp();`,
      }),
  },
  // A dashboard of numbers changing 20 times a second, with a key press now and then.
  ticker: {
    keyEveryMs: 500,
    live: true,
    html: () =>
      document({
        title: "ticker",
        style: "#grid{display:grid;grid-template-columns:repeat(10,1fr);gap:4px;font:13px monospace}#grid b{padding:4px;background:#eef}",
        body: `<div id=grid>${"<b>0.00</b>".repeat(200)}</div>${article(20)}`,
        script: `
          const grid = document.querySelectorAll("#grid b"); let tick = 0;
          every(50, () => { tick++; for (let i = 0; i < 40; i++) {
            const n = (tick * 37 + i * 11) % grid.length; grid[n].textContent = ((tick * 7919 + n * 104729) % 100000 / 100).toFixed(2);
          } });`,
      }),
  },
  // The first key press loads a gallery; the rest are typed while its images arrive.
  images: {
    keyEveryMs: 250,
    images: IMAGES,
    html: () =>
      document({
        title: "images",
        style: GALLERY_STYLE,
        body: `<div id=gallery></div>${article(20)}`,
        script: `
          const run = new URLSearchParams(location.search).get("run");
          onKey = (n) => { if (n === 1) for (let i = 0; i < ${IMAGES}; i++) {
            const img = new Image(); img.src = "/image?id=" + run + "-" + i; gallery.append(img);
          } };
          stamp();`,
      }),
  },
  // A long document scrolled up and down while a header in it stays live.
  scroll: {
    keyEveryMs: 500,
    live: true,
    wheel: true,
    html: () =>
      document({
        title: "scroll",
        stampPosition: "fixed",
        body: article(120),
        script: `
          const heads = document.querySelectorAll("h3"); let tick = 0;
          every(100, () => { tick++; for (let i = 0; i < heads.length; i += 4) heads[i].textContent = "Section " + (i + 1) + " - update " + tick; });`,
      }),
  },
};

/** A still page with the images of the `images` workload. */
function gallery(run) {
  const images = Array.from({ length: IMAGES }, (_, i) => `<img src="/image?id=${run}-${i}">`);
  return document({ title: "gallery", style: GALLERY_STYLE, body: `<div id=gallery>${images.join("")}</div>`, script: "stamp();" });
}

/** An uncompressible PNG, a different one for every `id`. */
function noisePng(id) {
  const crc = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(8 + body.length);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), 4 + body.length);
    return out;
  };
  const row = 1 + IMAGE_SIDE * 3;
  const pixels = crypto
    .createCipheriv("aes-128-ctr", crypto.createHash("md5").update(id).digest(), Buffer.alloc(16))
    .update(Buffer.alloc(row * IMAGE_SIDE));
  for (let y = 0; y < IMAGE_SIDE; y++) pixels[y * row] = 0; // no row filter
  const header = Buffer.alloc(13);
  header.writeUInt32BE(IMAGE_SIDE, 0);
  header.writeUInt32BE(IMAGE_SIDE, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    crc("IHDR", header),
    crc("IDAT", zlib.deflateSync(pixels, { level: 1 })),
    crc("IEND", Buffer.alloc(0)),
  ]);
}

/** Serves the workloads and the gallery on 127.0.0.1; `url(name, params)` is where one is. */
export async function startPages() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/image") {
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
      res.end(noisePng(url.searchParams.get("id")));
      return;
    }
    if (url.pathname === "/gallery") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(gallery(url.searchParams.get("run")));
      return;
    }
    const workload = WORKLOADS[url.pathname.slice(1)];
    res.writeHead(workload ? 200 : 404, { "Content-Type": "text/html; charset=utf-8" });
    res.end(workload?.html() ?? "");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: (workload, params) =>
      `http://127.0.0.1:${server.address().port}/${workload}?${new URLSearchParams(params)}`,
    stop: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/**
 * Evaluated in the viewer: samples the stamp shown on every display frame, with the letters in the
 * `field` of a page that has one, and when keys were pressed, both in ms since `epoch`.
 * `window.__stampProbe.take()` returns them since the last take.
 */
export const probeScript = (epoch, { field = false } = {}) => `(() => {
  const S = ${JSON.stringify(STAMP)}, F = ${JSON.stringify(field ? FIELD : null)}, check = ${stampCheck}, epoch = ${epoch};
  const surface = document.getElementById("surface");
  const copy = new OffscreenCanvas(S.cell * S.columns, S.cell * S.rows);
  const ctx = copy.getContext("2d", { willReadFrequently: true });
  const line = F && new OffscreenCanvas(F.width, 1).getContext("2d", { willReadFrequently: true });
  let samples = [], keys = [];
  const read = () => {
    const { width, height } = copy;
    ctx.drawImage(surface, 0, 0, width, height, 0, 0, width, height);
    const px = ctx.getImageData(0, 0, width, height).data;
    let i = 0;
    const number = (bits) => {
      let value = 0;
      for (let b = 0; b < bits; b++, i++) {
        const x = (i % S.columns + 0.5) * S.cell | 0, y = ((i / S.columns | 0) + 0.5) * S.cell | 0;
        value = value * 2 + (px[(y * width + x) * 4] > 127 ? 1 : 0);
      }
      return value;
    };
    const time = number(S.TIME_BITS), count = number(S.COUNT_BITS);
    return number(S.CHECK_BITS) === check(time, count) && time > 0 ? { time, count } : null;
  };
  /** How many letters are left of the caret; null while there is none. */
  const letters = () => {
    line.drawImage(surface, 0, F.top + F.height / 2, F.width, 1, 0, 0, F.width, 1);
    const px = line.getImageData(0, 0, F.width, 1).data;
    for (let x = F.width - 1; x >= 0; x--) {
      if (px[x * 4] > 200 && px[x * 4 + 1] < 80 && px[x * 4 + 2] < 80) return Math.round(x / F.letter);
    }
    return null;
  };
  const frame = () => {
    const stamp = read();
    const typed = F ? letters() : stamp?.count;
    samples.push([Date.now() - epoch, stamp?.time ?? null, stamp?.count ?? null, typed ?? null]);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  addEventListener("keydown", () => keys.push(Date.now() - epoch), { capture: true });
  window.__stampProbe = {
    take: () => { const taken = { samples, keys }; samples = []; keys = []; return taken; },
    last: () => samples.findLast((s) => s[1] !== null) ?? null,
  };
})()`;
