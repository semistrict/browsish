import {
  encodeClientHello,
  encodeKeyEvent,
  encodeNavAction,
  encodeNavigate,
  encodePointerEvent,
  encodeScrollEvent,
  encodeViewportResize,
} from "./bvs/codec";
import { CURSOR_CSS } from "./bvs/types";
import { BrowsishRenderer } from "./renderer/engine";
import { NET_PROFILES } from "./transport/netsim";
import { BvsWebSocket } from "./transport/ws";

function modifiersFromEvent(e: MouseEvent | KeyboardEvent): number {
  let m = 0;
  if (e.shiftKey) m |= 1;
  if (e.ctrlKey) m |= 2;
  if (e.altKey) m |= 4;
  if (e.metaKey) m |= 8;
  return m;
}

function wsEndpoint(): string {
  const basePath = location.pathname.endsWith(".html")
    ? location.pathname.slice(0, location.pathname.lastIndexOf("/") + 1)
    : location.pathname.endsWith("/")
      ? location.pathname
      : `${location.pathname}/`;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}${basePath}ws`;
}

async function boot() {
  const canvas = document.getElementById("surface") as HTMLCanvasElement;
  const wrap = document.getElementById("viewport-wrap") as HTMLElement;
  const hud = document.getElementById("hud") as HTMLElement;
  const statusPill = document.getElementById("status-pill") as HTMLElement;
  const urlForm = document.getElementById("url-form") as HTMLFormElement;
  const urlInput = document.getElementById("url-input") as HTMLInputElement;
  const btnBack = document.getElementById("btn-back") as HTMLButtonElement;
  const btnFwd = document.getElementById("btn-fwd") as HTMLButtonElement;
  const btnReload = document.getElementById("btn-reload") as HTMLButtonElement;
  const netSelect = document.getElementById("net-select") as HTMLSelectElement;

  const initialNet = new URLSearchParams(location.search).get("net") ?? "direct";
  for (const p of NET_PROFILES) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.label;
    if (p.id === initialNet) opt.selected = true;
    netSelect.appendChild(opt);
  }

  const renderer = await BrowsishRenderer.create(canvas);
  let inputSeq = 0n;

  const currentViewport = () => {
    const rect = wrap.getBoundingClientRect();
    return {
      w: Math.max(320, Math.round(rect.width)),
      h: Math.max(240, Math.round(rect.height)),
      dpr: window.devicePixelRatio || 1,
    };
  };

  const initialVp = currentViewport();
  renderer.resize(initialVp.w, initialVp.h, initialVp.dpr);

  const ws = new BvsWebSocket(wsEndpoint(), netSelect.value, {
    onOpen: () => {
      statusPill.textContent = "connected";
      statusPill.classList.add("connected");
      const vp = currentViewport();
      ws.send(encodeClientHello(vp.w, vp.h, vp.dpr, "browsish-web-canvaskit"));
    },
    onClose: () => {
      statusPill.textContent = "reconnecting…";
      statusPill.classList.remove("connected");
    },
    onMessage: (msg, byteLen) => {
      renderer.recordWireBytes(byteLen);
      renderer.handleMessage(msg);
      if (msg.kind === "PageMeta") {
        if (document.activeElement !== urlInput) {
          urlInput.value = msg.url;
        }
        document.title = msg.title;
        canvas.style.cursor = CURSOR_CSS[msg.cursor] ?? "default";
        btnBack.disabled = !msg.canGoBack;
        btnFwd.disabled = !msg.canGoForward;
      }
    },
  });

  // Resize observer
  const ro = new ResizeObserver(() => {
    const vp = currentViewport();
    renderer.resize(vp.w, vp.h, vp.dpr);
    ws.send(encodeViewportResize(vp.w, vp.h, vp.dpr));
  });
  ro.observe(wrap);

  // Browser chrome controls
  urlForm.addEventListener("submit", (e) => {
    e.preventDefault();
    ws.send(encodeNavigate(urlInput.value.trim()));
    canvas.focus();
  });
  btnBack.addEventListener("click", () => ws.send(encodeNavAction(0)));
  btnFwd.addEventListener("click", () => ws.send(encodeNavAction(1)));
  btnReload.addEventListener("click", () => ws.send(encodeNavAction(2)));
  netSelect.addEventListener("change", () => {
    ws.setNetProfile(netSelect.value);
    canvas.focus();
  });

  // Pointer forwarding
  const sendPointer = (kind: 0 | 1 | 2, e: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    inputSeq += 1n;
    ws.send(encodePointerEvent(inputSeq, kind, e.button, x, y, modifiersFromEvent(e)));
  };
  canvas.addEventListener("pointermove", (e) => sendPointer(0, e));
  canvas.addEventListener("pointerdown", (e) => {
    canvas.focus();
    sendPointer(1, e);
  });
  canvas.addEventListener("pointerup", (e) => sendPointer(2, e));

  // Optimistic 120fps local scroll + async server sync
  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const scrollId = renderer.scroll.hitTest(x, y);
      if (scrollId === null) return;
      inputSeq += 1n;
      const pred = renderer.scroll.applyLocalDelta(scrollId, e.deltaX, e.deltaY, inputSeq);
      if (pred.changed) {
        renderer.markDirty();
      }
      ws.send(
        encodeScrollEvent(inputSeq, scrollId, x, y, e.deltaX, e.deltaY, pred.x, pred.y),
      );
    },
    { passive: false },
  );

  // Keyboard forwarding (when canvas is focused)
  canvas.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    inputSeq += 1n;
    const text = e.key.length === 1 ? e.key : "";
    ws.send(encodeKeyEvent(inputSeq, 0, modifiersFromEvent(e), e.code, e.key, text));
  });
  canvas.addEventListener("keyup", (e) => {
    if (e.metaKey || e.ctrlKey) return;
    inputSeq += 1n;
    ws.send(encodeKeyEvent(inputSeq, 1, modifiersFromEvent(e), e.code, e.key, ""));
  });

  // Perf HUD
  window.setInterval(() => {
    const s = renderer.getStats();
    const net = ws.getNetStats();
    const kbps = (s.wireBytesPerSec / 1024).toFixed(1);
    const totalKb = (s.wireBytesTotal / 1024).toFixed(1);
    const rxQKb = (net.rxQueuedBytes / 1024).toFixed(1);
    const scrollNode = renderer.scroll.getNode(1);
    const localY = Math.round(renderer.scroll.getOffset(1).y);
    const srvY = Math.round(scrollNode?.scrollY ?? 0);
    hud.innerHTML = [
      `<span class="k">renderer</span> <span class="v">CanvasKit (${s.backend})</span>`,
      `<span class="k">fps     </span> <span class="v">${s.fps}</span>  <span class="k">comp</span> <span class="v">${s.lastCompositeMs.toFixed(2)}ms</span>`,
      `<span class="k">compile </span> <span class="v">${s.lastCompileMs.toFixed(2)}ms</span>  <span class="k">layers</span> <span class="v">${s.lastSceneLayers}</span>`,
      `<span class="k">cache   </span> <span class="v">${s.fontsCached}f / ${s.imagesCached}i / ${s.picturesCached}dl</span>`,
      `<span class="k">wire    </span> <span class="v">${kbps} KB/s</span> <span class="k">(${totalKb} KB tot)</span>`,
      `<span class="k">pipe    </span> <span class="v">${net.profile.rttMs}ms / ${net.profile.downlinkKbps ? `${net.profile.downlinkKbps}k` : "∞"}</span> <span class="k">q:${rxQKb}KB</span>`,
      `<span class="k">scroll  </span> <span class="v">local ${localY}px</span> <span class="k">/ srv ${srvY}px</span>`,
    ].join("<br/>");
  }, 150);
}

boot().catch((err) => {
  const hud = document.getElementById("hud");
  if (hud) hud.textContent = `Fatal: ${err instanceof Error ? err.message : String(err)}`;
  console.error(err);
});
