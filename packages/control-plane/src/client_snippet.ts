// Injected Browsish client UI script (toolbar share popover, browser switcher, session takeover
// modal, viewport resize guard, and device access-token refresher), shared by Cloudflare and GCP.

import type { AccessMode } from "./capability_link.ts";
import type { StoredViewportState } from "./viewport_guard.ts";

export const MACOS_DOWNLOAD_URL =
  "https://github.com/semistrict/browsish/releases/latest/download/Browsish-macOS-arm64.dmg";

export function buildInjectedClientSnippet(params: {
  basePath: string;
  mode: AccessMode;
  instanceId: string;
  instanceLabel?: string | null;
  /** Where the Share buttons mint fresh links (see SHARE_LINKS_PATH). */
  shareLinksPath: string;
  /** Where the sidebar checks which tabs have active share links (whole-browser links only). */
  sharedTabsPath: string | null;
  /** The page is a tab link's: it shows one tab. */
  tabLink: boolean;
  /** The site a tab link is locked to, if it is. */
  linkSite: string | null;
  linkTtlMinutes: number;
  /** Where the page refreshes this device's access to the link (device_grants.ts TOKEN_PATH). */
  tokenPath: string;
  /** Seconds until the device's access token runs out; null when it is not a device. */
  accessExpiresIn: number | null;
  accessRefreshLeadSec: number;
  hasDashboard?: boolean;
  account?: {
    identity: string;
    avatarUrl?: string | null;
    isAdmin: boolean;
    issuerHost: string;
    mcpUrl: string;
    trialLabel: string | null;
    trialExhausted: boolean;
  } | null;
  needsUpgrade?: boolean;
  browserViewport?: StoredViewportState | null;
  resizeCooldownMs?: number;
}): string {
  const cfgJson = JSON.stringify(params).replace(/</g, "\\u003c");
  return `<script>
(() => {
  const CFG = ${cfgJson};
  // The browser's own controls (update, sleep, reset, Tailnet, viewport) belong to its own
  // read/write viewers, never a tab link's.
  const ownsBrowserControls = CFG.mode === "rw" && !CFG.tabLink;

  // Keep this device's access to the link live (device_grants.ts): refresh a while before the
  // access token runs out, so reconnections, and the desktop app's own connections (which carry
  // the web view's access cookie), always have a live one. Checked every minute, and on waking:
  // timers stall while a machine sleeps or a phone parks the page.
  if (CFG.accessExpiresIn !== null) {
    // Relative to this machine's clock, which need not agree with the Worker's.
    let accessExpiresAt = Date.now() + CFG.accessExpiresIn * 1000;
    let refreshing = false;
    let lost = false;
    const refreshAccess = async () => {
      if (refreshing || lost) return;
      if (Date.now() < accessExpiresAt - CFG.accessRefreshLeadSec * 1000) return;
      refreshing = true;
      try {
        const res = await fetch(CFG.tokenPath, { method: "POST", credentials: "same-origin", cache: "no-store" });
        if (res.ok) {
          accessExpiresAt = Date.now() + (await res.json()).expires_in * 1000;
        } else if (res.status === 401) {
          // The device lost the link. Once its access runs out, reloading shows why.
          lost = true;
          setTimeout(() => location.reload(), Math.max(0, accessExpiresAt - Date.now()) + 1000);
        }
      } catch {
        // Offline: the next check tries again.
      } finally {
        refreshing = false;
      }
    };
    setInterval(refreshAccess, 60 * 1000);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) void refreshAccess(); });
    addEventListener("online", () => void refreshAccess());
    addEventListener("pageshow", () => void refreshAccess());
    void refreshAccess();
  }

  // Detect software WebGL (e.g. SwiftShader when nested inside another Browsish container).
  // Staying on MainThread + CanvasKit Software 2D canvas allows the outer Browsish capturer
  // to stream the inner canvas pixels instead of dropping an OffscreenCanvas/GPU surface.
  try {
    const _sp = new URLSearchParams(location.search);
    if (_sp.get("worker") !== "1") {
      const _probe = document.createElement("canvas");
      const _gl = _probe.getContext("webgl2") || _probe.getContext("webgl");
      let _isSw = _sp.get("sw") === "1" || !_gl;
      if (!_isSw && _gl) {
        const _dbg = _gl.getExtension("WEBGL_debug_renderer_info");
        const _ren = String(
          (_dbg ? _gl.getParameter(_dbg.UNMASKED_RENDERER_WEBGL) : _gl.getParameter(_gl.RENDERER)) || "",
        );
        _isSw = /swiftshader|llvmpipe|softpipe|mesa offscreen|basic render driver/i.test(_ren);
        const _lose = _gl.getExtension("WEBGL_lose_context");
        if (_lose) _lose.loseContext();
      }
      if (_isSw) {
        window.__browsishForceSW = true;
        if (typeof HTMLCanvasElement !== "undefined") {
          Object.defineProperty(HTMLCanvasElement.prototype, "transferControlToOffscreen", {
            value: undefined,
            configurable: true,
          });
        }
      }
    }
  } catch {}

  // Rewrite root-relative /api/... calls to stay inside /i/<token>/api/...
  const origFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    if (typeof input === "string" && input.startsWith("/api/")) {
      return origFetch(CFG.basePath + input.slice(1), init);
    }
    if (input instanceof Request) {
      const u = new URL(input.url);
      if (u.origin === location.origin && u.pathname.startsWith("/api/")) {
        u.pathname = CFG.basePath + u.pathname.slice(1);
        return origFetch(new Request(u.toString(), input), init);
      }
    }
    return origFetch(input, init);
  };

  // A browser put to sleep stays asleep until woken on purpose (idle_policy.ts). The client's
  // Wake on the "went to sleep" overlay only reconnects, which alone would be told it still
  // sleeps: start the browser first (POST _browsish/boot returns once it is up), then hand the
  // client its click back.
  (() => {
    let replaying = false;
    const wakeFirst = (ev) => {
      if (replaying) {
        replaying = false;
        return;
      }
      const overlay = document.getElementById("wake-overlay");
      if (!overlay || !overlay.classList.contains("asleep")) return;
      if (ev.type === "click" && !overlay.contains(ev.target)) return;
      if (ev.type === "keydown" && ev.key !== "Enter" && ev.key !== " ") return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      overlay.classList.remove("asleep");
      const msg = overlay.querySelector(".wake-msg");
      if (msg) msg.textContent = "Waking your cloud browser…";
      const button = overlay.querySelector(".wake-btn");
      if (button) button.hidden = true;
      origFetch(CFG.basePath + "_browsish/boot", { method: "POST" })
        .catch(() => {})
        .finally(() => {
          replaying = true;
          overlay.click();
        });
    };
    document.addEventListener("click", wakeFirst, true);
    document.addEventListener("keydown", wakeFirst, true);
  })();

  // Rewrite download anchor clicks (/api/downloads/...) to stay under /i/<token>/
  const origCreate = document.createElement.bind(document);
  document.createElement = function(tagName, options) {
    const el = origCreate(tagName, options);
    if (typeof tagName === "string" && tagName.toLowerCase() === "a") {
      const desc = Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, "href");
      if (desc && desc.set && desc.get) {
        Object.defineProperty(el, "href", {
          configurable: true,
          get() { return desc.get.call(this); },
          set(val) {
            if (typeof val === "string" && val.startsWith("/api/")) {
              desc.set.call(this, CFG.basePath + val.slice(1));
            } else {
              desc.set.call(this, val);
            }
          },
        });
      }
    }
    return el;
  };

  // text may be a promise, such as a link minted on click. A ClipboardItem built from a promise
  // keeps the click's permission to write while the text arrives, which Safari requires.
  // \`copiedLabel\` (a string, or a promise of one) says what was copied.
  function copyWithFeedback(btn, text, origLabel, copiedLabel) {
    const done = () =>
      Promise.resolve(copiedLabel).then((label) => {
        btn.textContent = label || "copied!";
        btn.classList.add("browsish-share-copied");
        setTimeout(() => {
          btn.textContent = origLabel;
          btn.classList.remove("browsish-share-copied");
        }, 1500);
      });
    const textPromise = Promise.resolve(text);
    const fallback = () => {
      textPromise.then(
        (value) => window.prompt("Copy link:", value),
        (err) => window.alert((err && err.message) || "Could not create a link. Try again."),
      );
    };
    const clipboard = navigator.clipboard;
    if (clipboard && clipboard.write && typeof ClipboardItem === "function") {
      const blob = textPromise.then((value) => new Blob([value], { type: "text/plain" }));
      blob.catch(() => {}); // the fallback reports the failure
      const item = new ClipboardItem({ "text/plain": blob });
      clipboard.write([item]).then(done, fallback);
    } else if (clipboard && clipboard.writeText) {
      textPromise.then((value) => clipboard.writeText(value)).then(done, fallback);
    } else {
      fallback();
    }
  }

  // Shared links reach their tab only while it is on the site it shows now, unless the sharer
  // unticks "lock to site". A tab link locked to a site shares that lock (the Worker sees to it).
  let shareLocked = true;
  const shareLockBoxes = [];
  function shareLockControl() {
    const label = document.createElement("label");
    label.className = "browsish-share-lock";
    if (CFG.linkSite) {
      label.textContent = "links reach " + CFG.linkSite + " only";
      return label;
    }
    label.title = "Shared links show and use this tab only while it is on the site it is on now";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = shareLocked;
    box.addEventListener("change", () => {
      shareLocked = box.checked;
      for (const other of shareLockBoxes) other.checked = shareLocked;
    });
    shareLockBoxes.push(box);
    label.append(box, document.createTextNode("lock to site"));
    return label;
  }

  // Links open on a new device only for CFG.linkTtlMinutes, so each Share click mints a fresh one.
  // The tab the page shows (the client keeps it on body[data-tab-id]).
  function freshShareLink(which) {
    const query = new URLSearchParams();
    const shown = document.body.dataset.tabId;
    if (shown) query.set("tab", shown);
    if (!shareLocked) query.set("site", "any");
    query.set("mode", which === "readWriteUrl" ? "rw" : "r");
    const qs = query.toString();
    return fetch(CFG.shareLinksPath + (qs ? "?" + qs : ""), { cache: "no-store" })
      .then((res) =>
        res.json().catch(() => ({})).then((body) => {
          if (!res.ok) throw new Error(body.message || "Could not create a link. Try again.");
          if (typeof body[which] !== "string") throw new Error("Could not create a link. Try again.");
          window.dispatchEvent(new CustomEvent("browsish:shared-tabs-changed"));
          return { url: body[which], site: typeof body.site === "string" ? body.site : null };
        }),
      );
  }

  function copyShareLink(btn, which, origLabel) {
    const link = freshShareLink(which);
    copyWithFeedback(
      btn,
      link.then((l) => l.url),
      origLabel,
      link.then((l) => (l.site ? "copied · " + l.site + " only" : "copied!"), () => null),
    );
  }

  function shareLinkTitle(kind) {
    return "Copy a " + kind + " link to this tab (opens on a new device for " +
      CFG.linkTtlMinutes + " minutes)";
  }

  function mountShareUi() {
    const chrome = document.getElementById("chrome");
    const statusPill = document.getElementById("status-pill");
    if (!chrome) return;

    const style = document.createElement("style");
    style.textContent = \`
      .browsish-share-group {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      .browsish-share-btn {
        height: 26px;
        padding: 0 9px;
        border: 1px solid #334155;
        background: #111827;
        color: #cbd5e1;
        border-radius: 6px;
        font-size: 11px;
        font-weight: 500;
        cursor: pointer;
        white-space: nowrap;
      }
      .browsish-share-btn:hover {
        border-color: #38bdf8;
        color: #38bdf8;
      }
      .browsish-share-btn.write {
        border-color: #0369a1;
        color: #7dd3fc;
      }
      .browsish-share-btn.browsish-share-copied {
        border-color: #22c55e;
        color: #86efac;
      }
      .browsish-ro-badge {
        height: 24px;
        padding: 0 8px;
        display: inline-flex;
        align-items: center;
        border-radius: 999px;
        background: rgba(245, 158, 11, 0.14);
        border: 1px solid rgba(245, 158, 11, 0.4);
        color: #fcd34d;
        font-size: 11px;
        font-weight: 600;
        white-space: nowrap;
      }
      body.browsish-readonly #surface {
        pointer-events: none;
        cursor: default;
      }
      body.browsish-readonly #btn-new-tab,
      body.browsish-readonly .tab-close,
      body.browsish-readonly #btn-back,
      body.browsish-readonly #btn-fwd,
      body.browsish-readonly #btn-reload {
        opacity: 0.4;
        pointer-events: none;
      }
      body.browsish-readonly #url-input,
      body.browsish-sitelocked #url-input {
        opacity: 0.75;
        pointer-events: none;
      }
      .browsish-lock-badge {
        height: 24px;
        padding: 0 8px;
        display: inline-flex;
        align-items: center;
        border-radius: 999px;
        background: rgba(56, 189, 248, 0.12);
        border: 1px solid rgba(56, 189, 248, 0.35);
        color: #7dd3fc;
        font-size: 11px;
        font-weight: 600;
        white-space: nowrap;
      }
      /* A tab link shows its shared tab group only: nothing browser-wide.
         Read-only guests can switch tabs, scroll, annotate, and chat, but cannot open/close tabs. */
      body.browsish-tablink.browsish-readonly #btn-new-tab,
      body.browsish-tablink.browsish-readonly .tab-close,
      body.browsish-tablink #btn-inbox,
      body.browsish-tablink #btn-extensions,
      body.browsish-tablink #btn-vault,
      body.browsish-tablink #ext-strip {
        display: none;
      }
      #browsish-switcher-popover {
        position: fixed;
        top: 50px;
        right: 12px;
        width: 280px;
        max-width: calc(100vw - 24px);
        max-height: min(420px, calc(100vh - 108px));
        background: #0d1424;
        border: 1px solid #334155;
        border-radius: 12px;
        box-shadow: 0 18px 48px rgba(0, 0, 0, 0.65);
        color: #e2e8f0;
        font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
        display: none;
        flex-direction: column;
        overflow: hidden;
        z-index: 99999;
      }
      #browsish-switcher-popover.open {
        display: flex;
      }
      @media (max-width: 768px), (pointer: coarse) {
        #browsish-switcher-popover {
          top: auto;
          bottom: calc(62px + env(safe-area-inset-bottom, 0px));
          right: 10px;
          left: 10px;
          width: auto;
          max-width: none;
        }
      }
      .bsw-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 10px 12px;
        border-bottom: 1px solid #1e293b;
      }
      .bsw-title {
        font-size: 12px;
        font-weight: 700;
        color: #94a3b8;
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }
      .bsw-new-btn {
        height: 28px;
        padding: 0 10px;
        border-radius: 7px;
        border: 1px solid #38bdf8;
        background: #0284c7;
        color: #fff;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
      }
      .bsw-new-btn:hover:not(:disabled) {
        background: #0369a1;
      }
      .bsw-new-btn:disabled {
        opacity: 0.55;
        cursor: default;
      }
      .bsw-list {
        overflow-y: auto;
        padding: 6px;
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .bsw-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 9px 10px;
        border-radius: 8px;
        color: #e2e8f0;
        text-decoration: none;
        font-size: 13px;
        font-weight: 500;
        border: 1px solid transparent;
      }
      .bsw-item:hover {
        background: #111b2e;
        border-color: #334155;
      }
      .bsw-item.current {
        background: rgba(56, 189, 248, 0.12);
        border-color: rgba(56, 189, 248, 0.35);
      }
      .bsw-item-left {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }
      .bsw-dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        flex-shrink: 0;
        background: #64748b;
      }
      .bsw-dot.running {
        background: #4ade80;
      }
      .bsw-name {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .bsw-tag {
        font-size: 10.5px;
        color: #7dd3fc;
        font-weight: 600;
        flex-shrink: 0;
      }
      .bsw-msg {
        padding: 12px;
        font-size: 12px;
        color: #94a3b8;
        text-align: center;
      }
      .bsw-foot {
        padding: 8px 12px;
        border-top: 1px solid #1e293b;
        display: flex;
        justify-content: space-between;
        align-items: center;
      }
      .bsw-foot a {
        color: #38bdf8;
        font-size: 12px;
        font-weight: 600;
        text-decoration: none;
      }
      .bsw-foot a:hover {
        text-decoration: underline;
      }
      @keyframes bsw-spin {
        to { transform: rotate(360deg); }
      }
      .bsw-spinner {
        width: 13px;
        height: 13px;
        border-radius: 50%;
        border: 2px solid rgba(56, 189, 248, 0.25);
        border-top-color: #38bdf8;
        animation: bsw-spin 0.75s linear infinite;
        display: inline-block;
        flex-shrink: 0;
      }
      #browsish-switch-overlay {
        position: fixed;
        inset: 0;
        background: rgba(7, 11, 20, 0.72);
        backdrop-filter: blur(6px);
        -webkit-backdrop-filter: blur(6px);
        display: none;
        align-items: center;
        justify-content: center;
        padding: 20px;
        z-index: 100000;
        font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
      }
      #browsish-switch-overlay.show {
        display: flex;
      }
      .bsw-overlay-card {
        background: #0d1424;
        border: 1px solid #334155;
        border-radius: 14px;
        padding: 18px 22px;
        max-width: 320px;
        width: 100%;
        display: flex;
        align-items: center;
        gap: 14px;
        color: #e2e8f0;
        box-shadow: 0 24px 64px rgba(0, 0, 0, 0.65);
      }
      .bsw-overlay-spinner {
        width: 22px;
        height: 22px;
        border-width: 2.5px;
      }
      .bsw-overlay-title {
        font-size: 14px;
        font-weight: 650;
        margin: 0 0 2px;
      }
      .bsw-overlay-sub {
        font-size: 12px;
        color: #94a3b8;
        margin: 0;
      }
      .browsish-share-btn.ts-active {
        border-color: rgba(74, 222, 128, 0.55);
        color: #86efac;
        background: rgba(34, 197, 94, 0.12);
      }
      #browsish-ts-popover,
      #browsish-exit-popover,
      #browsish-mcp-popover {
        position: fixed;
        top: 76px;
        right: 12px;
        width: 320px;
        max-width: calc(100vw - 24px);
        max-height: min(490px, calc(100vh - 108px));
        background: #0d1424;
        border: 1px solid #334155;
        border-radius: 12px;
        box-shadow: 0 18px 48px rgba(0, 0, 0, 0.65);
        color: #e2e8f0;
        font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
        display: none;
        flex-direction: column;
        overflow: hidden;
        z-index: 99999;
      }
      #browsish-ts-popover.open,
      #browsish-exit-popover.open,
      #browsish-mcp-popover.open {
        display: flex;
      }
      #browsish-exit-popover .bts-hdr {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 10px 12px;
        border-bottom: 1px solid #1e293b;
        font-size: 12.5px;
        font-weight: 600;
        color: #f1f5f9;
      }
      #browsish-exit-popover .bts-close {
        background: transparent;
        border: none;
        color: #94a3b8;
        font-size: 16px;
        line-height: 1;
        cursor: pointer;
        padding: 2px 6px;
        border-radius: 4px;
      }
      #browsish-exit-popover .bts-close:hover {
        background: #1e293b;
        color: #f8fafc;
      }
      #browsish-exit-popover .bts-muted {
        color: #94a3b8;
        font-size: 12px;
        line-height: 1.45;
      }
      @media (max-width: 768px), (pointer: coarse) {
        #browsish-ts-popover,
        #browsish-exit-popover,
        #browsish-mcp-popover {
          top: auto;
          bottom: calc(62px + env(safe-area-inset-bottom, 0px));
          right: 10px;
          left: 10px;
          width: auto;
          max-width: none;
        }
      }
      .bts-body {
        padding: 12px;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
        gap: 10px;
        font-size: 12.5px;
      }
      .bts-desc {
        margin: 0;
        color: #94a3b8;
        line-height: 1.45;
      }
      .bts-err {
        padding: 8px 10px;
        border-radius: 8px;
        background: rgba(239, 68, 68, 0.14);
        border: 1px solid rgba(239, 68, 68, 0.4);
        color: #fecaca;
        font-size: 12px;
        line-height: 1.4;
      }
      .bts-card {
        background: #070b14;
        border: 1px solid #1e293b;
        border-radius: 8px;
        padding: 9px 10px;
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .bts-kv {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 12px;
      }
      .bts-k { color: #64748b; }
      .bts-v {
        color: #e2e8f0;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 11.5px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .bts-btn {
        height: 32px;
        padding: 0 12px;
        border-radius: 8px;
        border: 1px solid #334155;
        background: #111827;
        color: #e2e8f0;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        text-decoration: none;
      }
      .bts-btn:hover:not(:disabled) { border-color: #38bdf8; color: #f8fafc; }
      .bts-btn:disabled { opacity: 0.55; cursor: default; }
      .bts-btn-primary {
        background: #0284c7;
        border-color: #38bdf8;
        color: #ffffff;
      }
      .bts-btn-primary:hover:not(:disabled) { background: #0369a1; }
      .bts-btn-danger {
        border-color: rgba(248, 113, 113, 0.4);
        color: #fca5a5;
      }
      .bts-btn-danger:hover:not(:disabled) {
        border-color: #f87171;
        background: rgba(239, 68, 68, 0.14);
      }
      .bts-btn-sm { height: 26px; padding: 0 8px; font-size: 11px; border-radius: 6px; }
      .bts-input {
        width: 100%;
        height: 32px;
        padding: 0 9px;
        border-radius: 7px;
        border: 1px solid #334155;
        background: #060a12;
        color: #e2e8f0;
        font-size: 12px;
        outline: none;
      }
      .bts-input:focus { border-color: #38bdf8; }
      .bts-section-label {
        font-size: 11px;
        font-weight: 700;
        color: #94a3b8;
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }
      .bts-nodes {
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .bts-node {
        width: 100%;
        text-align: left;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 8px 10px;
        border-radius: 8px;
        border: 1px solid #1e293b;
        background: #070b14;
        color: #e2e8f0;
        cursor: pointer;
        font-size: 12.5px;
      }
      .bts-node:hover:not(:disabled) {
        border-color: #38bdf8;
        background: #111b2e;
      }
      .bts-node.active {
        border-color: rgba(74, 222, 128, 0.5);
        background: rgba(34, 197, 94, 0.1);
      }
      .bts-node-meta {
        font-size: 11px;
        color: #64748b;
        display: block;
      }
      .bts-row {
        display: flex;
        gap: 6px;
        align-items: center;
      }
      .bts-details summary {
        cursor: pointer;
        color: #94a3b8;
        font-size: 11.5px;
        user-select: none;
      }
      .bts-details[open] summary { margin-bottom: 8px; color: #cbd5e1; }
      .browsish-share-group.in-menu {
        display: flex;
        flex-direction: column;
        align-items: stretch;
        gap: 2px;
        width: 100%;
      }
      .browsish-share-group.in-menu .browsish-share-btn {
        height: auto;
        width: 100%;
        padding: 7px 9px;
        border: none;
        border-radius: 7px;
        background: transparent;
        color: #e2e8f0;
        font-family: inherit;
        font-size: 12.5px;
        display: flex;
        align-items: center;
        justify-content: flex-start;
        gap: 8px;
        text-align: left;
      }
      .browsish-share-group.in-menu .browsish-share-btn:hover {
        background: rgba(56, 189, 248, 0.12);
        color: #f8fafc;
      }
      .browsish-share-group.in-menu .browsish-share-row {
        display: flex;
        gap: 6px;
        padding: 4px 6px 2px;
      }
      .browsish-share-group.in-menu .browsish-share-row .browsish-share-btn {
        flex: 1;
        justify-content: center;
        border: 1px solid #1e293b;
        background: #111827;
        font-size: 11.5px;
        padding: 5px 8px;
      }
      .browsish-share-group.in-menu .browsish-share-row .browsish-share-btn:hover {
        border-color: #38bdf8;
      }
      .browsish-share-lock {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        color: #94a3b8;
        font-size: 11px;
        white-space: nowrap;
        cursor: pointer;
        user-select: none;
      }
      .browsish-share-lock input {
        margin: 0;
        accent-color: #38bdf8;
      }
      .browsish-share-group.in-menu .browsish-share-lock {
        padding: 2px 8px 4px;
      }
      .browsish-share-lock.in-drawer {
        grid-column: 1 / -1;
        justify-content: center;
        padding: 2px 0 4px;
        font-size: 12.5px;
      }
      .browsish-acct-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        padding: 4px 9px 6px;
        font-size: 11.5px;
        color: #94a3b8;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      }
      .browsish-acct-who {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        min-width: 0;
        flex: 1 1 auto;
      }
      .browsish-acct-avatar {
        width: 22px;
        height: 22px;
        border-radius: 999px;
        flex: 0 0 auto;
        display: block;
      }
      .browsish-acct-id {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        min-width: 0;
      }
      .browsish-acct-pills {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        flex-shrink: 0;
      }
      .browsish-pill {
        display: inline-flex;
        align-items: center;
        height: 18px;
        padding: 0 6px;
        border-radius: 999px;
        font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
        font-size: 10px;
        font-weight: 600;
        border: 1px solid rgba(56, 189, 248, 0.4);
        background: rgba(56, 189, 248, 0.12);
        color: #7dd3fc;
      }
      .browsish-pill.warn {
        border-color: rgba(248, 113, 113, 0.4);
        background: rgba(248, 113, 113, 0.14);
        color: #fca5a5;
      }
      .browsish-menu-sep {
        height: 1px;
        background: rgba(51, 65, 85, 0.55);
        margin: 4px 6px;
      }
      .browsish-share-group.in-menu .browsish-share-btn.update-avail {
        background: rgba(2, 132, 199, 0.22);
        border: 1px solid rgba(56, 189, 248, 0.45);
        color: #7dd3fc;
        font-weight: 600;
        margin: 2px 6px 4px;
        width: calc(100% - 12px);
      }
      .browsish-share-group.in-menu .browsish-share-btn.update-avail:hover {
        background: rgba(2, 132, 199, 0.35);
        color: #f0f9ff;
      }
      .browsish-share-group.in-menu a.browsish-share-btn {
        text-decoration: none;
        box-sizing: border-box;
      }
      .browsish-share-group.in-menu .browsish-share-btn.danger {
        color: #fca5a5;
      }
      .browsish-share-group.in-menu .browsish-share-btn.danger:hover {
        background: rgba(239, 68, 68, 0.14);
        color: #fecaca;
      }
      .bsw-overlay-actions {
        margin-top: 10px;
        display: flex;
        gap: 8px;
      }
      #browsish-resize-notice {
        position: fixed;
        left: 50%;
        bottom: 18px;
        transform: translateX(-50%);
        z-index: 99998;
        display: flex;
        align-items: center;
        gap: 10px;
        max-width: calc(100vw - 24px);
        padding: 8px 10px 8px 14px;
        border-radius: 999px;
        background: rgba(13, 20, 36, 0.94);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        border: 1px solid rgba(56, 189, 248, 0.4);
        box-shadow: 0 12px 36px rgba(0, 0, 0, 0.55);
        color: #e2e8f0;
        font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
        font-size: 12.5px;
      }
      #browsish-resize-notice .brn-text {
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #browsish-resize-notice .brn-btn {
        height: 26px;
        padding: 0 11px;
        border-radius: 999px;
        border: 1px solid #38bdf8;
        background: #0284c7;
        color: #fff;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        flex-shrink: 0;
      }
      #browsish-resize-notice .brn-btn:hover {
        background: #0369a1;
      }
      #browsish-resize-notice .brn-close {
        width: 24px;
        height: 24px;
        border-radius: 50%;
        border: none;
        background: transparent;
        color: #94a3b8;
        font-size: 15px;
        line-height: 1;
        cursor: pointer;
        flex-shrink: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      #browsish-resize-notice .brn-close:hover {
        background: rgba(148, 163, 184, 0.16);
        color: #f8fafc;
      }
      @media (max-width: 600px), (pointer: coarse) and (max-height: 520px) {
        #browsish-resize-notice {
          bottom: calc(64px + env(safe-area-inset-bottom, 0px));
          font-size: 12px;
          padding: 7px 8px 7px 12px;
        }
        .browsish-share-group.in-menu .browsish-share-btn {
          min-height: 40px;
          padding: 9px 11px;
          font-size: 14px;
          border-radius: 9px;
        }
        .browsish-share-group.in-menu .browsish-share-row .browsish-share-btn {
          min-height: 38px;
          font-size: 13px;
          padding: 7px 10px;
        }
        .browsish-share-group.in-menu .browsish-share-lock {
          font-size: 12.5px;
          padding: 4px 10px 6px;
        }
        #browsish-chrome-menu[data-legacy-mobile-menu="1"] {
          top: auto !important;
          bottom: calc(var(--mobile-bar-height, 52px) + 8px);
          left: 10px;
          right: 10px !important;
          width: auto;
          max-height: calc(100dvh - var(--mobile-bar-height, 52px) - env(safe-area-inset-top, 0px) - 20px);
          border-radius: 14px;
          padding: 8px;
          gap: 3px;
          font-size: 14px;
          -webkit-overflow-scrolling: touch;
        }
        #browsish-chrome-menu[data-legacy-mobile-menu="1"] .cm-item,
        #browsish-chrome-menu[data-legacy-mobile-menu="1"] #btn-hud {
          min-height: 40px;
          padding: 9px 11px;
          font-size: 14px;
          border-radius: 9px;
        }
      }
    \`;
    document.head.appendChild(style);

    const menuCloudSlot = document.getElementById("browsish-chrome-menu-cloud");
    const closeChromeMenu = () => window.dispatchEvent(new CustomEvent("browsish:close-chrome-menu"));

    const group = document.createElement("div");
    group.className = menuCloudSlot ? "browsish-share-group in-menu" : "browsish-share-group";

    if (CFG.tabLink) {
      document.body.classList.add("browsish-tablink");
    }
    // The client names it when the tab leaves the site (main.ts onPageWithheld).
    if (CFG.linkSite) {
      document.body.dataset.linkSite = CFG.linkSite;
      document.body.classList.add("browsish-sitelocked");
      const urlEl = document.getElementById("url-input");
      if (urlEl) {
        urlEl.readOnly = true;
        urlEl.tabIndex = -1;
      }
      const lockBadge = document.createElement("span");
      lockBadge.className = "browsish-lock-badge";
      lockBadge.textContent = CFG.linkSite + " only";
      lockBadge.title = "Locked to " + CFG.linkSite + " only";
      group.appendChild(lockBadge);
    }
    if (CFG.sharedTabsPath) {
      document.body.dataset.sharedTabsPath = CFG.sharedTabsPath;
      window.dispatchEvent(new CustomEvent("browsish:shared-tabs-changed"));
    }
    if (CFG.mode === "r") {
      document.body.classList.add("browsish-readonly");
      const badge = document.createElement("span");
      badge.className = "browsish-ro-badge";
      badge.textContent = "view only";
      badge.title = "Read-only link for instance " + CFG.instanceId;
      group.appendChild(badge);
    }

    if (CFG.hasDashboard && CFG.account && menuCloudSlot) {
      const acctRow = document.createElement("div");
      acctRow.className = "browsish-acct-row";
      const acctWho = document.createElement("span");
      acctWho.className = "browsish-acct-who";
      if (CFG.account.avatarUrl) {
        const av = document.createElement("img");
        av.className = "browsish-acct-avatar";
        av.src = CFG.account.avatarUrl;
        av.alt = "";
        av.width = 22;
        av.height = 22;
        acctWho.appendChild(av);
      }
      const acctId = document.createElement("span");
      acctId.className = "browsish-acct-id";
      acctId.textContent = CFG.account.identity;
      acctId.title = "Signed in via " + CFG.account.issuerHost;
      acctWho.appendChild(acctId);
      acctRow.appendChild(acctWho);
      const pills = document.createElement("span");
      pills.className = "browsish-acct-pills";
      if (CFG.account.isAdmin) {
        const p = document.createElement("span");
        p.className = "browsish-pill";
        p.textContent = "admin";
        pills.appendChild(p);
      }
      if (CFG.account.trialLabel) {
        const p = document.createElement("span");
        p.className = "browsish-pill" + (CFG.account.trialExhausted ? " warn" : "");
        p.textContent = CFG.account.trialLabel;
        pills.appendChild(p);
      }
      if (pills.childNodes.length > 0) {
        acctRow.appendChild(pills);
      }
      group.appendChild(acctRow);
    }

    let showSwitchLoading = () => {};
    let showOverlayMessage = () => {};
    let hideSwitchLoading = () => {};
    let overlaySub = null;

    if (CFG.hasDashboard || ownsBrowserControls) {
      const overlay = document.createElement("div");
      overlay.id = "browsish-switch-overlay";
      overlay.setAttribute("role", "status");
      overlay.setAttribute("aria-live", "polite");
      overlay.innerHTML =
        '<div class="bsw-overlay-card">' +
        '<span class="bsw-spinner bsw-overlay-spinner" aria-hidden="true"></span>' +
        '<div><p class="bsw-overlay-title"></p><p class="bsw-overlay-sub"></p><div class="bsw-overlay-actions"></div></div>' +
        '</div>';
      document.body.appendChild(overlay);
      const overlaySpinner = overlay.querySelector(".bsw-overlay-spinner");
      const overlayTitle = overlay.querySelector(".bsw-overlay-title");
      overlaySub = overlay.querySelector(".bsw-overlay-sub");
      const overlayActions = overlay.querySelector(".bsw-overlay-actions");

      let switchTimer = null;
      showSwitchLoading = (msg, sub) => {
        if (switchTimer) clearInterval(switchTimer);
        const startedAt = Date.now();
        if (overlaySpinner) overlaySpinner.style.display = "";
        if (overlayActions) overlayActions.textContent = "";
        if (overlayTitle) overlayTitle.textContent = msg;
        if (overlaySub) overlaySub.textContent = sub;
        overlay.classList.add("show");
        switchTimer = setInterval(() => {
          const secs = Math.floor((Date.now() - startedAt) / 1000);
          if (secs >= 3 && overlaySub) {
            overlaySub.textContent = sub + " (" + secs + "s)";
          }
        }, 1000);
      };
      showOverlayMessage = (msg, sub, actionLabel, onAction) => {
        if (switchTimer) {
          clearInterval(switchTimer);
          switchTimer = null;
        }
        if (overlaySpinner) overlaySpinner.style.display = "none";
        if (overlayTitle) overlayTitle.textContent = msg;
        if (overlaySub) overlaySub.textContent = sub;
        if (overlayActions) {
          overlayActions.textContent = "";
          if (actionLabel && onAction) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "bts-btn bts-btn-primary";
            btn.textContent = actionLabel;
            btn.addEventListener("click", onAction);
            overlayActions.appendChild(btn);
          }
        }
        overlay.classList.add("show");
      };
      hideSwitchLoading = () => {
        if (switchTimer) {
          clearInterval(switchTimer);
          switchTimer = null;
        }
        overlay.classList.remove("show");
      };
      window.addEventListener("pageshow", () => {
        hideSwitchLoading();
      });
    }

    if (ownsBrowserControls) {
      const btnUpdate = document.createElement("button");
      btnUpdate.id = "browsish-update-btn";
      btnUpdate.type = "button";
      btnUpdate.className = "browsish-share-btn update-avail";
      btnUpdate.textContent = "↑ Update browser to latest";
      btnUpdate.title = "Save your profile and restart onto the latest browser image";
      const setUpdateAvailable = (avail) => {
        btnUpdate.style.display = avail ? "" : "none";
        window.dispatchEvent(new CustomEvent("browsish:update-available", { detail: { available: Boolean(avail) } }));
      };
      setUpdateAvailable(Boolean(CFG.needsUpgrade));
      btnUpdate.addEventListener("click", async () => {
        closeChromeMenu();
        btnUpdate.disabled = true;
        showSwitchLoading(
          "Updating browser…",
          "Saving your profile and booting the latest version…",
        );
        try {
          const updateUrl =
            CFG.hasDashboard && CFG.account
              ? "/api/browser/update"
              : CFG.basePath + "_browsish/update";
          const res = await origFetch(updateUrl, { method: "POST" });
          if (res.status === 401) {
            location.href = "/auth/login";
            return;
          }
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            hideSwitchLoading();
            btnUpdate.disabled = false;
            window.alert(data.error || "Failed to update browser");
            return;
          }
          if (overlaySub) overlaySub.textContent = "Reconnecting to updated browser…";
          location.reload();
        } catch (err) {
          hideSwitchLoading();
          btnUpdate.disabled = false;
          window.alert("Update failed: " + (err && err.message ? err.message : String(err)));
        }
      });
      group.appendChild(btnUpdate);

      let checkingUpdate = false;
      const checkForUpdate = async () => {
        if (checkingUpdate) return;
        checkingUpdate = true;
        try {
          const res = await origFetch(CFG.basePath + "_browsish/status", { cache: "no-store" });
          if (res.ok) {
            const data = await res.json();
            setUpdateAvailable(Boolean(data && data.needsUpgrade));
          }
        } catch {}
        finally {
          checkingUpdate = false;
        }
      };
      window.addEventListener("browsish:chrome-menu-opened", () => {
        void checkForUpdate();
      });
      for (const triggerId of ["btn-menu", "m-btn-menu"]) {
        const trigger = document.getElementById(triggerId);
        if (trigger) {
          trigger.addEventListener("click", () => {
            void checkForUpdate();
          });
        }
      }
      setInterval(() => {
        if (document.visibilityState === "visible") void checkForUpdate();
      }, 5 * 60 * 1000);
    }

    const shareRow = menuCloudSlot ? document.createElement("div") : group;
    if (menuCloudSlot) {
      shareRow.className = "browsish-share-row";
    }

    const btnRead = document.createElement("button");
    btnRead.type = "button";
    btnRead.className = "browsish-share-btn";
    btnRead.textContent = menuCloudSlot ? "Share read" : "share read";
    btnRead.title = shareLinkTitle("read-only");
    btnRead.addEventListener("click", () => copyShareLink(btnRead, "readUrl", menuCloudSlot ? "Share read" : "share read"));
    shareRow.appendChild(btnRead);

    if (CFG.mode === "rw") {
      const btnWrite = document.createElement("button");
      btnWrite.type = "button";
      btnWrite.className = "browsish-share-btn write";
      btnWrite.textContent = menuCloudSlot ? "Share write" : "share write";
      btnWrite.title = shareLinkTitle("read/write");
      btnWrite.addEventListener("click", () => copyShareLink(btnWrite, "readWriteUrl", menuCloudSlot ? "Share write" : "share write"));
      shareRow.appendChild(btnWrite);
    }
    if (menuCloudSlot) {
      group.appendChild(shareRow);
      group.appendChild(shareLockControl());
    } else {
      shareRow.appendChild(shareLockControl());
    }

    if (ownsBrowserControls) {
      const tsBtn = document.createElement("button");
      tsBtn.id = "browsish-ts-btn";
      tsBtn.type = "button";
      tsBtn.className = "browsish-share-btn";
      tsBtn.textContent = "tailnet";
      tsBtn.title = "Attach to a Tailscale tailnet / residential exit node";
      group.appendChild(tsBtn);

      const tsPopover = document.createElement("div");
      tsPopover.id = "browsish-ts-popover";
      tsPopover.setAttribute("role", "dialog");
      tsPopover.setAttribute("aria-label", "Tailscale exit node");

      const tsHead = document.createElement("div");
      tsHead.className = "bsw-head";
      const tsTitle = document.createElement("span");
      tsTitle.className = "bsw-title";
      tsTitle.textContent = "Tailscale Exit Node";
      const tsClose = document.createElement("button");
      tsClose.type = "button";
      tsClose.className = "bts-btn bts-btn-sm";
      tsClose.textContent = "×";
      tsClose.setAttribute("aria-label", "Close Tailscale panel");
      tsClose.addEventListener("click", () => closeTsPopover());
      tsHead.appendChild(tsTitle);
      tsHead.appendChild(tsClose);

      const tsBody = document.createElement("div");
      tsBody.className = "bts-body";

      tsPopover.appendChild(tsHead);
      tsPopover.appendChild(tsBody);
      document.body.appendChild(tsPopover);

      let tsState = null;
      let tsEgressIp = null;
      let tsError = null;
      let tsBusy = false;
      let tsPollTimer = null;
      let ispState = null;
      let ispError = null;
      let ispBusy = false;

      function stopTsPoll() {
        if (tsPollTimer) {
          clearInterval(tsPollTimer);
          tsPollTimer = null;
        }
      }

      function closeTsPopover() {
        tsPopover.classList.remove("open");
        stopTsPoll();
      }

      function updateTsButtonBadge(st) {
        const isAccount = Boolean(CFG.hasDashboard);
        const connected = isAccount
          ? Boolean(st && st.configured)
          : Boolean(st && st.backendState === "Running" && !st.authUrl);
        const tsHasExit = Boolean(
          connected &&
            ((st && st.activeExitNode && st.activeExitNode.hostName) ||
              (isAccount && st && st.exitNode)),
        );
        const tsDegraded = Boolean(
          connected &&
            (st.warning ||
              (isAccount && st.runningBrowsers > 0 && st.exitNode && !st.activeExitNode)),
        );

        if (tsDegraded) {
          tsBtn.classList.remove("ts-active");
          const label = (st.activeExitNode && st.activeExitNode.hostName) || st.exitNode || "tailnet";
          tsBtn.textContent = "⚠ " + label;
          return;
        }
        if (tsHasExit) {
          tsBtn.classList.add("ts-active");
          const activeName =
            (st.activeExitNode && st.activeExitNode.hostName) ||
            (isAccount && st.exitNode) ||
            "";
          tsBtn.textContent = "● " + activeName;
          return;
        }
        if (ispState && ispState.available && ispState.selectedPeer) {
          const ispDegraded = Boolean(
            ispState.warning ||
              (ispState.runningBrowsers > 0 &&
                ispState.liveStatus &&
                !ispState.liveStatus.chromeRouted),
          );
          if (ispDegraded) {
            tsBtn.classList.remove("ts-active");
            tsBtn.textContent = "⚠ " + ispState.selectedPeer.label;
          } else {
            tsBtn.classList.add("ts-active");
            tsBtn.textContent = "● " + ispState.selectedPeer.label;
          }
          return;
        }
        if (!connected) {
          tsBtn.classList.remove("ts-active");
          tsBtn.textContent = st && st.authUrl ? "tailnet (login)" : "tailnet";
          return;
        }
        tsBtn.classList.add("ts-active");
        tsBtn.textContent = "● tailnet";
      }

      async function ispApi(subpath, init) {
        const url = subpath === "ip" ? "/api/isp-egress/ip" : "/api/isp-egress";
        const res = await origFetch(url, init);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || "ISP egress request failed (" + res.status + ")");
        }
        return data;
      }

      async function refreshIspStatus(silent) {
        if (!CFG.hasDashboard) return;
        if (!silent) {
          ispError = null;
        }
        try {
          const data = await ispApi("status", { cache: "no-store" });
          ispState = data;
          if (data.egressIp) tsEgressIp = data.egressIp;
          ispError = data.warning || null;
          if (data.available) {
            tsTitle.textContent = "Egress & exit node";
          }
          updateTsButtonBadge(tsState);
        } catch (err) {
          if (!silent) {
            ispError = err && err.message ? err.message : String(err);
          }
        }
        if (tsPopover.classList.contains("open")) {
          renderTsBody();
        }
      }

      async function selectIspMode(mode) {
        ispBusy = true;
        ispError = null;
        renderTsBody();
        try {
          const data = await ispApi("set", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ mode }),
          });
          ispState = data;
          if (data.egressIp !== undefined) tsEgressIp = data.egressIp || null;
          if (data.warning) ispError = data.warning;
          updateTsButtonBadge(tsState);
        } catch (err) {
          ispError = err && err.message ? err.message : String(err);
        } finally {
          ispBusy = false;
          renderTsBody();
        }
      }

      async function tsApi(subpath, init) {
        const url = CFG.hasDashboard
          ? subpath === "ip"
            ? "/api/tailscale/ip"
            : "/api/tailscale"
          : CFG.basePath + "_browsish/tailscale/" + subpath;
        const res = await origFetch(url, init);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || "Tailscale request failed (" + res.status + ")");
        }
        return data;
      }

      async function fetchTsIp() {
        try {
          const data = await tsApi("ip", { cache: "no-store" });
          tsEgressIp = data.ip || null;
        } catch {
          tsEgressIp = null;
        }
        if (tsPopover.classList.contains("open")) {
          renderTsBody();
        }
      }

      async function refreshTsStatus(silent) {
        if (!silent) {
          tsError = null;
          renderTsBody();
        }
        if (CFG.hasDashboard) {
          refreshIspStatus(silent);
        }
        try {
          const data = await tsApi("status", { cache: "no-store" });
          tsState = data;
          if (data.egressIp !== undefined) tsEgressIp = data.egressIp || null;
          tsError = data.warning || null;
          updateTsButtonBadge(data);
          const connected = CFG.hasDashboard
            ? Boolean(data.configured)
            : data.backendState === "Running" && !data.authUrl;
          if (connected || (ispState && ispState.available && ispState.selectedPeer)) {
            stopTsPoll();
            if (!tsEgressIp) {
              fetchTsIp();
            }
          }
        } catch (err) {
          if (!silent) {
            tsError = err && err.message ? err.message : String(err);
          }
        }
        if (tsPopover.classList.contains("open")) {
          renderTsBody();
        }
      }

      function startTsPoll() {
        stopTsPoll();
        tsPollTimer = setInterval(() => {
          if (!tsPopover.classList.contains("open")) {
            stopTsPoll();
            return;
          }
          refreshTsStatus(true);
        }, 2000);
      }

      async function connectTailscale(authKey, exitNode) {
        tsBusy = true;
        tsError = null;
        renderTsBody();
        try {
          const data = await tsApi("connect", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...(authKey ? { authKey } : {}),
              ...(exitNode ? { exitNode } : {}),
            }),
          });
          tsState = data;
          if (data.egressIp !== undefined) tsEgressIp = data.egressIp;
          if (data.warning) tsError = data.warning;
          updateTsButtonBadge(data);
          if (CFG.hasDashboard ? data.configured : data.backendState === "Running" && !data.authUrl) {
            stopTsPoll();
            if (!tsEgressIp) fetchTsIp();
          } else if (data.authUrl) {
            startTsPoll();
          }
        } catch (err) {
          tsError = err && err.message ? err.message : String(err);
        } finally {
          tsBusy = false;
          renderTsBody();
        }
      }

      async function selectExitNode(target) {
        tsBusy = true;
        tsError = null;
        renderTsBody();
        try {
          const data = await tsApi("exit-node", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ exitNode: target || "" }),
          });
          tsState = data;
          tsEgressIp = data.egressIp || null;
          if (data.warning) tsError = data.warning;
          updateTsButtonBadge(data);
        } catch (err) {
          tsError = err && err.message ? err.message : String(err);
        } finally {
          tsBusy = false;
          renderTsBody();
        }
      }

      async function disconnectTailscale() {
        tsBusy = true;
        tsError = null;
        renderTsBody();
        try {
          stopTsPoll();
          const data = await tsApi("disconnect", {
            method: CFG.hasDashboard ? "DELETE" : "POST",
          });
          tsState = data;
          tsEgressIp = null;
          updateTsButtonBadge(data);
        } catch (err) {
          tsError = err && err.message ? err.message : String(err);
        } finally {
          tsBusy = false;
          renderTsBody();
        }
      }

      function renderTsBody() {
        tsBody.textContent = "";

        if (CFG.hasDashboard && ispState && ispState.available) {
          const ispSec = document.createElement("div");
          ispSec.className = "bts-section-label";
          ispSec.textContent = "Built-in ISP IP";
          tsBody.appendChild(ispSec);

          if (ispError) {
            const errEl = document.createElement("div");
            errEl.className = "bts-err";
            errEl.textContent = ispError;
            tsBody.appendChild(errEl);
          }

          const ispCard = document.createElement("div");
          ispCard.className = "bts-card";
          const addIspKv = (k, v) => {
            const row = document.createElement("div");
            row.className = "bts-kv";
            const kEl = document.createElement("span");
            kEl.className = "bts-k";
            kEl.textContent = k;
            const vEl = document.createElement("span");
            vEl.className = "bts-v";
            vEl.textContent = v;
            row.appendChild(kEl);
            row.appendChild(vEl);
            ispCard.appendChild(row);
          };
          const activePeer = ispState.selectedPeer;
          const live = ispState.liveStatus;
          addIspKv(
            "Status",
            !activePeer
              ? "Direct (datacenter IP)"
              : live && live.chromeRouted
                ? "Active · WireGuard" + (live.backend ? " (" + live.backend + ")" : "")
                : ispState.runningBrowsers > 0
                  ? "Connecting / fallback"
                  : "Ready on boot",
          );
          if (activePeer) {
            addIspKv(
              "Assigned ISP",
              activePeer.region ? activePeer.label + " · " + activePeer.region : activePeer.label,
            );
          }
          const ipRow = document.createElement("div");
          ipRow.className = "bts-kv";
          const ipK = document.createElement("span");
          ipK.className = "bts-k";
          ipK.textContent = "Egress IP";
          const ipRight = document.createElement("span");
          ipRight.className = "bts-row";
          const ipV = document.createElement("span");
          ipV.className = "bts-v";
          ipV.textContent = tsEgressIp || (activePeer && activePeer.publicIp) || "—";
          const ipBtn = document.createElement("button");
          ipBtn.type = "button";
          ipBtn.className = "bts-btn bts-btn-sm";
          ipBtn.textContent = "Check";
          ipBtn.addEventListener("click", () => {
            ipBtn.disabled = true;
            ipBtn.textContent = "…";
            fetchTsIp();
          });
          ipRight.appendChild(ipV);
          ipRight.appendChild(ipBtn);
          ipRow.appendChild(ipK);
          ipRow.appendChild(ipRight);
          ispCard.appendChild(ipRow);
          tsBody.appendChild(ispCard);

          const ispNodesWrap = document.createElement("div");
          ispNodesWrap.className = "bts-nodes";
          const addIspBtn = (modeVal, titleText, metaText, isActive) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "bts-node" + (isActive ? " active" : "");
            btn.disabled = ispBusy;
            const left = document.createElement("span");
            const strong = document.createElement("strong");
            strong.textContent = titleText;
            const meta = document.createElement("span");
            meta.className = "bts-node-meta";
            meta.textContent = metaText;
            left.appendChild(strong);
            left.appendChild(meta);
            btn.appendChild(left);
            if (isActive) {
              const tag = document.createElement("span");
              tag.className = "bsw-tag";
              tag.textContent = "active";
              btn.appendChild(tag);
            }
            btn.addEventListener("click", () => selectIspMode(modeVal));
            ispNodesWrap.appendChild(btn);
          };

          const curMode = ispState.mode || "auto";
          const autoMeta =
            activePeer && curMode === "auto"
              ? "Sticky · " + activePeer.label
              : "Automatic sticky ISP IP (default)";
          addIspBtn("auto", "Built-in ISP (Auto)", autoMeta, curMode === "auto");
          if (Array.isArray(ispState.peers) && ispState.peers.length > 1) {
            for (const p of ispState.peers) {
              const metaParts = [p.region, p.publicIp].filter(Boolean);
              addIspBtn(p.id, p.label, metaParts.join(" · ") || p.id, curMode === p.id);
            }
          }
          addIspBtn("direct", "Direct", "Cloudflare datacenter IP", curMode === "direct");
          tsBody.appendChild(ispNodesWrap);

          const tsSecLabel = document.createElement("div");
          tsSecLabel.className = "bts-section-label";
          tsSecLabel.style.marginTop = "12px";
          tsSecLabel.textContent = "Tailscale (optional · overrides ISP when exit node set)";
          tsBody.appendChild(tsSecLabel);
        }

        if (tsError) {
          const errEl = document.createElement("div");
          errEl.className = "bts-err";
          errEl.textContent = tsError;
          tsBody.appendChild(errEl);
        }

        if (!tsState) {
          const msg = document.createElement("div");
          msg.className = "bsw-msg";
          msg.textContent = "Checking Tailscale status…";
          tsBody.appendChild(msg);
          return;
        }

        if (!CFG.hasDashboard && !tsState.installed) {
          const p = document.createElement("p");
          p.className = "bts-desc";
          p.textContent = "Tailscale is not installed in this container image.";
          tsBody.appendChild(p);
          return;
        }

        const isConnected = CFG.hasDashboard
          ? Boolean(tsState.configured)
          : tsState.backendState === "Running" && !tsState.authUrl;

        if (!isConnected) {
          const p = document.createElement("p");
          p.className = "bts-desc";
          if (CFG.hasDashboard) {
            p.innerHTML =
              'Set up once for your account — every browser automatically joins your tailnet &amp; residential exit node. Create a <strong>Reusable + Ephemeral</strong> key in <a href="https://login.tailscale.com/admin/settings/keys" target="_blank" rel="noopener noreferrer" style="color:#38bdf8;">Tailscale Admin → Keys ↗</a>.';
          } else {
            p.textContent =
              "Attach this browser to your Tailscale tailnet and select one of your home/residential exit nodes.";
          }
          tsBody.appendChild(p);

          if (!CFG.hasDashboard) {
            if (tsState.authUrl) {
              const card = document.createElement("div");
              card.className = "bts-card";
              const hint = document.createElement("p");
              hint.className = "bts-desc";
              hint.textContent = "Approve this browser in Tailscale, then return here:";
              const link = document.createElement("a");
              link.className = "bts-btn bts-btn-primary";
              link.href = tsState.authUrl;
              link.target = "_blank";
              link.rel = "noopener noreferrer";
              link.textContent = "Open Tailscale Login ↗";
              const waitRow = document.createElement("div");
              waitRow.className = "bts-row";
              waitRow.style.marginTop = "4px";
              waitRow.innerHTML =
                '<span class="bsw-spinner" aria-hidden="true"></span><span style="font-size:11.5px;color:#94a3b8;">Waiting for Tailscale approval…</span>';
              card.appendChild(hint);
              card.appendChild(link);
              card.appendChild(waitRow);
              tsBody.appendChild(card);
            } else {
              const loginBtn = document.createElement("button");
              loginBtn.type = "button";
              loginBtn.className = "bts-btn bts-btn-primary";
              loginBtn.disabled = tsBusy;
              loginBtn.textContent = tsBusy ? "Starting Tailscale…" : "Sign in with Tailscale";
              loginBtn.addEventListener("click", () => connectTailscale("", ""));
              tsBody.appendChild(loginBtn);
            }
          }

          const keyForm = document.createElement("form");
          keyForm.style.display = "flex";
          keyForm.style.flexDirection = "column";
          keyForm.style.gap = "6px";
          const keyInput = document.createElement("input");
          keyInput.className = "bts-input";
          keyInput.type = "password";
          keyInput.placeholder = "tskey-auth-… (Reusable + Ephemeral)";
          keyInput.autocomplete = "off";
          const exitInput = document.createElement("input");
          exitInput.className = "bts-input";
          exitInput.type = "text";
          exitInput.placeholder = "Optional exit node (IP or name)";
          exitInput.autocomplete = "off";
          const submitKey = document.createElement("button");
          submitKey.type = "submit";
          submitKey.className = "bts-btn" + (CFG.hasDashboard ? " bts-btn-primary" : "");
          submitKey.disabled = tsBusy;
          submitKey.textContent = tsBusy
            ? "Connecting…"
            : CFG.hasDashboard
              ? "Save & connect all browsers"
              : "Connect with key";
          keyForm.addEventListener("submit", (e) => {
            e.preventDefault();
            const k = keyInput.value.trim();
            if (!k) return;
            connectTailscale(k, exitInput.value.trim());
          });
          keyForm.appendChild(keyInput);
          keyForm.appendChild(exitInput);
          keyForm.appendChild(submitKey);

          if (CFG.hasDashboard) {
            tsBody.appendChild(keyForm);
          } else {
            const details = document.createElement("details");
            details.className = "bts-details";
            const summary = document.createElement("summary");
            summary.textContent = "Or connect with an auth key";
            details.appendChild(summary);
            details.appendChild(keyForm);
            tsBody.appendChild(details);
          }
          return;
        }

        // Connected state
        const card = document.createElement("div");
        card.className = "bts-card";
        const addKv = (k, v) => {
          const row = document.createElement("div");
          row.className = "bts-kv";
          const kEl = document.createElement("span");
          kEl.className = "bts-k";
          kEl.textContent = k;
          const vEl = document.createElement("span");
          vEl.className = "bts-v";
          vEl.textContent = v;
          row.appendChild(kEl);
          row.appendChild(vEl);
          card.appendChild(row);
        };
        if (tsState.tailnetName) addKv("Tailnet", tsState.tailnetName);
        if (CFG.hasDashboard && tsState.keyHint) addKv("Auth key", tsState.keyHint);
        if (tsState.self && tsState.self.tailscaleIps && tsState.self.tailscaleIps[0]) {
          addKv("Node IP", tsState.self.tailscaleIps[0]);
        }
        const ipRow = document.createElement("div");
        ipRow.className = "bts-kv";
        const ipK = document.createElement("span");
        ipK.className = "bts-k";
        ipK.textContent = "Egress IP";
        const ipRight = document.createElement("span");
        ipRight.className = "bts-row";
        const ipV = document.createElement("span");
        ipV.className = "bts-v";
        ipV.textContent = tsEgressIp || "—";
        const ipBtn = document.createElement("button");
        ipBtn.type = "button";
        ipBtn.className = "bts-btn bts-btn-sm";
        ipBtn.textContent = "Check";
        ipBtn.addEventListener("click", () => {
          ipBtn.disabled = true;
          ipBtn.textContent = "…";
          fetchTsIp();
        });
        ipRight.appendChild(ipV);
        ipRight.appendChild(ipBtn);
        ipRow.appendChild(ipK);
        ipRow.appendChild(ipRight);
        card.appendChild(ipRow);
        tsBody.appendChild(card);

        const secLabel = document.createElement("div");
        secLabel.className = "bts-section-label";
        secLabel.textContent = "Exit node";
        tsBody.appendChild(secLabel);

        const nodesWrap = document.createElement("div");
        nodesWrap.className = "bts-nodes";

        const selectedExit = CFG.hasDashboard
          ? tsState.exitNode || ""
          : tsState.activeExitNode
            ? tsState.activeExitNode.ip || tsState.activeExitNode.hostName
            : "";

        const directBtn = document.createElement("button");
        directBtn.type = "button";
        directBtn.className = "bts-node" + (!selectedExit ? " active" : "");
        directBtn.disabled = tsBusy;
        directBtn.innerHTML =
          '<span><strong>Direct</strong><span class="bts-node-meta">Cloudflare datacenter IP</span></span>' +
          (!selectedExit ? '<span class="bsw-tag">active</span>' : "");
        directBtn.addEventListener("click", () => selectExitNode(""));
        nodesWrap.appendChild(directBtn);

        const hasLiveRunning = CFG.hasDashboard ? tsState.runningBrowsers > 0 : true;
        const nodes = Array.isArray(tsState.exitNodes) ? tsState.exitNodes : [];
        for (const node of nodes) {
          const matchesSelected = Boolean(
            selectedExit &&
              (selectedExit === node.ip ||
                selectedExit === node.hostName ||
                selectedExit === node.dnsName),
          );
          const matchesLiveActive = Boolean(
            tsState.activeExitNode &&
              (tsState.activeExitNode.id === node.id ||
                tsState.activeExitNode.ip === node.ip),
          );
          const isNodeActive = hasLiveRunning
            ? matchesLiveActive || (!CFG.hasDashboard && Boolean(node.active))
            : Boolean(node.active) || matchesSelected;
          const isNodePendingOrDegraded = hasLiveRunning && matchesSelected && !isNodeActive;
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "bts-node" + (isNodeActive ? " active" : "");
          btn.disabled = tsBusy;
          const left = document.createElement("span");
          left.className = "bsw-item-left";
          const dot = document.createElement("span");
          dot.className = "bsw-dot" + (node.online ? " running" : "");
          const txt = document.createElement("span");
          const titleEl = document.createElement("strong");
          titleEl.textContent = node.hostName;
          const metaEl = document.createElement("span");
          metaEl.className = "bts-node-meta";
          const parts = [node.ip];
          if (node.location) parts.push(node.location);
          else if (node.os) parts.push(node.os);
          if (!node.online) parts.push("offline");
          metaEl.textContent = parts.filter(Boolean).join(" · ");
          txt.appendChild(titleEl);
          txt.appendChild(metaEl);
          left.appendChild(dot);
          left.appendChild(txt);
          btn.appendChild(left);
          if (isNodeActive || isNodePendingOrDegraded) {
            const tag = document.createElement("span");
            tag.className = "bsw-tag";
            tag.textContent = isNodeActive ? "active" : "inactive";
            btn.appendChild(tag);
          }
          btn.addEventListener("click", () => selectExitNode(node.ip || node.hostName));
          nodesWrap.appendChild(btn);
        }
        tsBody.appendChild(nodesWrap);

        if (!nodes.length) {
          const tip = document.createElement("div");
          tip.className = "bts-card";
          tip.innerHTML =
            '<div style="font-size:11.5px;font-weight:600;color:#e2e8f0;margin-bottom:4px;">How to add an exit node</div>' +
            '<ol style="margin:0;padding-left:16px;font-size:11.5px;color:#94a3b8;line-height:1.45;display:flex;flex-direction:column;gap:4px;">' +
            '<li>On a home Mac/Windows/Apple TV, enable <strong>Run as exit node</strong> in Tailscale (on Linux: <code style="color:#e2e8f0;">sudo tailscale set --advertise-exit-node</code>).</li>' +
            '<li>Approve it in <a href="https://login.tailscale.com/admin/machines" target="_blank" rel="noopener noreferrer" style="color:#38bdf8;">Tailscale Admin → Machines ↗</a> → <strong>•••</strong> → <strong>Edit route settings</strong> → <strong>Use as exit node</strong>.</li>' +
            '<li>Click <strong>Refresh</strong> below (or paste its <code style="color:#e2e8f0;">100.x.y.z</code> IP).</li>' +
            '</ol>';
          tsBody.appendChild(tip);
        }

        const customForm = document.createElement("form");
        customForm.className = "bts-row";
        const customInput = document.createElement("input");
        customInput.className = "bts-input";
        customInput.type = "text";
        customInput.placeholder = "Custom exit node IP or name";
        const customGo = document.createElement("button");
        customGo.type = "submit";
        customGo.className = "bts-btn bts-btn-sm";
        customGo.disabled = tsBusy;
        customGo.textContent = "Use";
        customForm.addEventListener("submit", (e) => {
          e.preventDefault();
          const val = customInput.value.trim();
          if (val) selectExitNode(val);
        });
        customForm.appendChild(customInput);
        customForm.appendChild(customGo);
        tsBody.appendChild(customForm);

        const footRow = document.createElement("div");
        footRow.className = "bts-row";
        footRow.style.justifyContent = "space-between";
        footRow.style.marginTop = "2px";
        const refBtn = document.createElement("button");
        refBtn.type = "button";
        refBtn.className = "bts-btn bts-btn-sm";
        refBtn.disabled = tsBusy;
        refBtn.textContent = "Refresh";
        refBtn.addEventListener("click", () => refreshTsStatus(false));
        const discBtn = document.createElement("button");
        discBtn.type = "button";
        discBtn.className = "bts-btn bts-btn-sm bts-btn-danger";
        discBtn.disabled = tsBusy;
        discBtn.textContent = "Disconnect";
        discBtn.addEventListener("click", () => disconnectTailscale());
        footRow.appendChild(refBtn);
        footRow.appendChild(discBtn);
        tsBody.appendChild(footRow);
      }

      function openTsPopover(e) {
        if (e) e.stopPropagation();
        const willOpen = !tsPopover.classList.contains("open");
        tsPopover.classList.toggle("open", willOpen);
        if (willOpen) {
          renderTsBody();
          refreshTsStatus(false);
        } else {
          stopTsPoll();
        }
      }

      tsBtn.addEventListener("click", (e) => {
        closeChromeMenu();
        openTsPopover(e);
      });
      window.addEventListener("browsish:open-tailnet", () => {
        tsPopover.classList.add("open");
        renderTsBody();
        refreshTsStatus(false);
      });

      document.addEventListener("click", (e) => {
        if (!tsPopover.classList.contains("open")) return;
        const target = e.target;
        if (target instanceof Node && !tsPopover.contains(target) && target !== tsBtn) {
          closeTsPopover();
        }
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && tsPopover.classList.contains("open")) {
          closeTsPopover();
        }
      });

      // Quietly reflect existing tailnet / exit node status in the toolbar badge.
      setTimeout(() => {
        refreshTsStatus(true);
      }, 500);

      // Native desktop app "Use This Mac as Exit Node" control (only shown inside Browsish.app).
      const nativeBridge = window.__BROWSISH_NATIVE__;
      if (nativeBridge && typeof nativeBridge.setExitNode === "function") {
        const activeBase = location.origin + CFG.basePath;
        if (typeof nativeBridge.setActiveInstance === "function") {
          nativeBridge.setActiveInstance(activeBase);
        }

        const exitBtn = document.createElement("button");
        exitBtn.type = "button";
        exitBtn.className = "browsish-share-btn browsish-ts-btn";
        exitBtn.title = "Route this browser's internet traffic through this Mac (no Tailscale needed)";
        const exitDot = document.createElement("span");
        exitDot.className = "browsish-ts-dot";
        const exitLabel = document.createElement("span");
        exitLabel.textContent = "Exit: Direct";
        exitBtn.append(exitDot, exitLabel);
        group.appendChild(exitBtn);

        const exitPop = document.createElement("div");
        exitPop.id = "browsish-exit-popover";
        exitPop.setAttribute("role", "dialog");
        exitPop.setAttribute("aria-label", "Local Mac Exit Node");
        document.body.appendChild(exitPop);

        let exitState =
          typeof nativeBridge.getExitNodeState === "function"
            ? nativeBridge.getExitNodeState() || {}
            : {};
        let bridgeState =
          typeof nativeBridge.getDeviceBridgeState === "function"
            ? nativeBridge.getDeviceBridgeState() || {}
            : {};

        const fmtBytes = (b) => {
          const n = Number(b || 0);
          if (n < 1024) return n + " B";
          if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
          return (n / (1024 * 1024)).toFixed(1) + " MB";
        };

        const syncExitUi = () => {
          const st = exitState.state || "off";
          const enabled = !!exitState.enabled;
          exitBtn.classList.remove("connected", "pending");
          if (!enabled || st === "off") {
            exitLabel.textContent = "Exit: Direct";
          } else if (st === "connecting") {
            exitBtn.classList.add("pending");
            exitLabel.textContent = "Exit: Connecting…";
          } else if (st === "active") {
            exitBtn.classList.add("connected");
            exitLabel.textContent =
              typeof exitState.rttMs === "number"
                ? "Exit: This Mac · " + exitState.rttMs + "ms"
                : "Exit: This Mac";
          } else {
            exitBtn.classList.add("pending");
            exitLabel.textContent = "Exit: Error";
          }

          if (!exitPop.classList.contains("open")) return;
          exitPop.textContent = "";

          const hdr = document.createElement("div");
          hdr.className = "bts-hdr";
          const title = document.createElement("span");
          title.textContent = "Local Mac Exit Node";
          const closeBtn = document.createElement("button");
          closeBtn.type = "button";
          closeBtn.className = "bts-close";
          closeBtn.textContent = "×";
          closeBtn.addEventListener("click", () => exitPop.classList.remove("open"));
          hdr.append(title, closeBtn);
          exitPop.appendChild(hdr);

          const body = document.createElement("div");
          body.className = "bts-body";

          const desc = document.createElement("div");
          desc.className = "bts-muted";
          desc.textContent =
            st === "active"
              ? "Active" +
                (typeof exitState.rttMs === "number" ? " · " + exitState.rttMs + "ms" : "") +
                " · " +
                (exitState.activeTcp || 0) +
                " TCP / " +
                (exitState.activeUdp || 0) +
                " UDP · " +
                fmtBytes((exitState.bytesUp || 0) + (exitState.bytesDown || 0))
              : st === "connecting"
                ? "Connecting exit tunnel to this browser…"
                : st === "error"
                  ? "Error: " + (exitState.error || "failed to connect")
                  : "Direct cloud egress. Enable below to browse from this Mac's residential IP without Tailscale.";
          body.appendChild(desc);

          const makeToggle = (labelText, checked, onChange) => {
            const row = document.createElement("label");
            row.style.cssText =
              "display:flex;align-items:center;gap:8px;cursor:pointer;font-size:12px;color:#e2e8f0;padding:4px 0;";
            const cb = document.createElement("input");
            cb.type = "checkbox";
            cb.checked = checked;
            cb.addEventListener("change", () => onChange(cb.checked));
            const sp = document.createElement("span");
            sp.textContent = labelText;
            row.append(cb, sp);
            return row;
          };

          body.appendChild(
            makeToggle("Use This Mac as Exit Node", !!exitState.enabled, (on) => {
              nativeBridge.setExitNode(on, !!exitState.allowLan);
            }),
          );
          body.appendChild(
            makeToggle("Allow Local Network & localhost", !!exitState.allowLan, (lan) => {
              nativeBridge.setExitNode(!!exitState.enabled, lan);
            }),
          );

          // Local Mac Passkeys & Password Managers bridge status
          const sep = document.createElement("div");
          sep.style.cssText = "height:1px;background:rgba(148,163,184,0.18);margin:8px 0;";
          body.appendChild(sep);

          const secTitle = document.createElement("div");
          secTitle.style.cssText = "font-size:11px;font-weight:600;color:#94a3b8;text-transform:uppercase;letter-spacing:0.04em;margin-bottom:4px;";
          secTitle.textContent = "Passkeys & Password Managers";
          body.appendChild(secTitle);

          const pkRow = document.createElement("div");
          pkRow.className = "bts-muted";
          const pkBackend = bridgeState.passkeysBackend || "touch_id_fallback";
          const pkText =
            pkBackend === "apple_passkeys"
              ? "Passkeys: Apple Passwords & iCloud Keychain (entitled)"
              : pkBackend === "touch_id_fallback"
                ? "Passkeys: Mac Touch ID (fallback — Apple entitlement pending)"
                : "Passkeys: Local fallback";
          const brSt = bridgeState.state || "off";
          pkRow.textContent =
            pkText + (brSt === "active" ? " · Connected" : brSt === "connecting" ? " · Connecting…" : "");
          body.appendChild(pkRow);

          const hosts = Array.isArray(bridgeState.hosts) ? bridgeState.hosts : [];
          const installedHosts = hosts.filter((h) => h && h.installed);
          if (installedHosts.length > 0) {
            const list = document.createElement("div");
            list.style.cssText = "display:flex;flex-direction:column;gap:3px;margin-top:4px;";
            for (const h of installedHosts) {
              const row = document.createElement("div");
              row.style.cssText = "display:flex;justify-content:space-between;font-size:11.5px;color:#cbd5e1;";
              const nameEl = document.createElement("span");
              nameEl.textContent = h.label || h.name;
              const badge = document.createElement("span");
              badge.style.cssText =
                h.status === "ready"
                  ? "color:#4ade80;"
                  : "color:#fbbf24;";
              badge.textContent =
                h.status === "ready"
                  ? "Ready"
                  : h.status === "requires_entitlement"
                    ? "Awaiting Apple entitlement"
                    : h.status;
              row.append(nameEl, badge);
              list.appendChild(row);
            }
            body.appendChild(list);
          }

          exitPop.appendChild(body);
        };

        if (typeof nativeBridge.onExitNodeState === "function") {
          nativeBridge.onExitNodeState((next) => {
            exitState = next || {};
            syncExitUi();
          });
        }
        if (typeof nativeBridge.onDeviceBridgeState === "function") {
          nativeBridge.onDeviceBridgeState((next) => {
            bridgeState = next || {};
            syncExitUi();
          });
        }
        syncExitUi();

        exitBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          closeChromeMenu();
          if (exitPop.classList.contains("open")) {
            exitPop.classList.remove("open");
            return;
          }
          const menuBtn = document.getElementById("btn-menu");
          const anchor = menuCloudSlot && menuBtn ? menuBtn : exitBtn;
          const rect = anchor.getBoundingClientRect();
          exitPop.style.top = Math.min(window.innerHeight - 280, rect.bottom + 8) + "px";
          exitPop.style.right = Math.max(8, window.innerWidth - rect.right) + "px";
          exitPop.classList.add("open");
          syncExitUi();
        });
        document.addEventListener("click", (e) => {
          if (!exitPop.classList.contains("open")) return;
          const t = e.target;
          if (t instanceof Node && !exitPop.contains(t) && !exitBtn.contains(t)) {
            exitPop.classList.remove("open");
          }
        });
      }
    }

    const hasAccount = Boolean(CFG.hasDashboard && CFG.account);
    if (hasAccount) {
      const mcpBtn = document.createElement("button");
      mcpBtn.type = "button";
      mcpBtn.className = "browsish-share-btn";
      mcpBtn.textContent = menuCloudSlot ? "MCP server" : "mcp";
      mcpBtn.title = "Connect an MCP client (Claude Code, Cursor, T3 Code)";
      group.appendChild(mcpBtn);

      const mcpPop = document.createElement("div");
      mcpPop.id = "browsish-mcp-popover";
      mcpPop.setAttribute("role", "dialog");
      mcpPop.setAttribute("aria-label", "MCP Server integration");

      const mcpHead = document.createElement("div");
      mcpHead.className = "bsw-head";
      const mcpTitle = document.createElement("span");
      mcpTitle.className = "bsw-title";
      mcpTitle.textContent = "MCP Server";
      const mcpClose = document.createElement("button");
      mcpClose.type = "button";
      mcpClose.className = "bts-btn bts-btn-sm";
      mcpClose.textContent = "×";
      mcpClose.setAttribute("aria-label", "Close MCP panel");
      mcpClose.addEventListener("click", () => mcpPop.classList.remove("open"));
      mcpHead.append(mcpTitle, mcpClose);

      const mcpBody = document.createElement("div");
      mcpBody.className = "bts-body";
      const mcpDesc = document.createElement("p");
      mcpDesc.className = "bts-desc";
      mcpDesc.textContent =
        "Connect any Streamable HTTP MCP client (Claude Code, Cursor, T3 Code, etc.) via OAuth 2.1 (" +
        CFG.account.issuerHost +
        ") to automate this browser, capture screenshots, and record video.";
      const mcpCard = document.createElement("div");
      mcpCard.className = "bts-card";
      const mcpUrlRow = document.createElement("div");
      mcpUrlRow.className = "bts-kv";
      const mcpK = document.createElement("span");
      mcpK.className = "bts-k";
      mcpK.textContent = "Endpoint";
      const mcpV = document.createElement("span");
      mcpV.className = "bts-v";
      mcpV.textContent = CFG.account.mcpUrl;
      mcpUrlRow.append(mcpK, mcpV);
      mcpCard.appendChild(mcpUrlRow);

      const mcpActions = document.createElement("div");
      mcpActions.className = "bts-row";
      const btnCopyMcpUrl = document.createElement("button");
      btnCopyMcpUrl.type = "button";
      btnCopyMcpUrl.className = "bts-btn bts-btn-sm";
      btnCopyMcpUrl.style.flex = "1";
      btnCopyMcpUrl.textContent = "Copy URL";
      btnCopyMcpUrl.addEventListener("click", () =>
        copyWithFeedback(btnCopyMcpUrl, CFG.account.mcpUrl, "Copy URL"),
      );
      const btnCopyClaude = document.createElement("button");
      btnCopyClaude.type = "button";
      btnCopyClaude.className = "bts-btn bts-btn-sm";
      btnCopyClaude.style.flex = "1";
      btnCopyClaude.textContent = "Copy Claude CLI";
      btnCopyClaude.addEventListener("click", () =>
        copyWithFeedback(
          btnCopyClaude,
          "claude mcp add --transport http browsish " + CFG.account.mcpUrl,
          "Copy Claude CLI",
        ),
      );
      mcpActions.append(btnCopyMcpUrl, btnCopyClaude);
      mcpBody.append(mcpDesc, mcpCard, mcpActions);
      mcpPop.append(mcpHead, mcpBody);
      document.body.appendChild(mcpPop);

      mcpBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        closeChromeMenu();
        mcpPop.classList.toggle("open");
      });
      document.addEventListener("click", (e) => {
        if (!mcpPop.classList.contains("open")) return;
        const t = e.target;
        if (t instanceof Node && !mcpPop.contains(t) && !mcpBtn.contains(t)) {
          mcpPop.classList.remove("open");
        }
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && mcpPop.classList.contains("open")) {
          mcpPop.classList.remove("open");
        }
      });

      const macLink = document.createElement("a");
      macLink.className = "browsish-share-btn";
      macLink.href = ${JSON.stringify(MACOS_DOWNLOAD_URL)};
      macLink.textContent = menuCloudSlot ? "Download macOS App" : "macOS app";
      macLink.title = "Download native macOS Metal app (Apple Silicon)";
      macLink.addEventListener("click", () => closeChromeMenu());
      group.appendChild(macLink);
    }

    if (menuCloudSlot && (ownsBrowserControls || hasAccount)) {
      const sep = document.createElement("div");
      sep.className = "browsish-menu-sep";
      group.appendChild(sep);
    }

    if (ownsBrowserControls) {
      const btnSleep = document.createElement("button");
      btnSleep.type = "button";
      btnSleep.className = "browsish-share-btn";
      btnSleep.textContent = menuCloudSlot ? "Sleep browser" : "sleep";
      btnSleep.title = "Save profile and stop container to save resources";
      btnSleep.addEventListener("click", async () => {
        closeChromeMenu();
        btnSleep.disabled = true;
        showSwitchLoading("Putting browser to sleep…", "Saving your profile and stopping container…");
        try {
          const sleepUrl = hasAccount
            ? "/api/browser/sleep"
            : CFG.basePath + "_browsish/sleep";
          const res = await origFetch(sleepUrl, { method: "POST" });
          if (res.status === 401) {
            location.href = "/auth/login";
            return;
          }
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            hideSwitchLoading();
            btnSleep.disabled = false;
            window.alert(data.error || "Failed to sleep browser");
            return;
          }
          showOverlayMessage(
            "Browser is sleeping",
            "Your profile has been saved. Wake it whenever you're ready.",
            "Wake browser",
            () => location.reload(),
          );
        } catch (err) {
          hideSwitchLoading();
          btnSleep.disabled = false;
          window.alert("Sleep failed: " + (err && err.message ? err.message : String(err)));
        }
      });
      group.appendChild(btnSleep);

      if (hasAccount) {
        const btnReset = document.createElement("button");
        btnReset.type = "button";
        btnReset.className = "browsish-share-btn danger";
        btnReset.textContent = menuCloudSlot ? "Reset data dir" : "reset data dir";
        btnReset.title = "Wipe saved cookies, logins, extensions, history, and tabs";
        btnReset.addEventListener("click", async () => {
          closeChromeMenu();
          if (
            !window.confirm(
              "Reset your browser data directory? This stops the browser and permanently clears cookies, logins, extensions, history, and open tabs.",
            )
          ) {
            return;
          }
          btnReset.disabled = true;
          showSwitchLoading(
            "Resetting data directory…",
            "Stopping browser and clearing saved profile…",
          );
          try {
            const res = await origFetch("/api/browser/reset", { method: "POST" });
            if (res.status === 401) {
              location.href = "/auth/login";
              return;
            }
            if (!res.ok) {
              const data = await res.json().catch(() => ({}));
              hideSwitchLoading();
              btnReset.disabled = false;
              window.alert(data.error || "Failed to reset browser data directory");
              return;
            }
            if (overlaySub) overlaySub.textContent = "Starting fresh browser…";
            location.reload();
          } catch (err) {
            hideSwitchLoading();
            btnReset.disabled = false;
            window.alert("Reset failed: " + (err && err.message ? err.message : String(err)));
          }
        });
        group.appendChild(btnReset);
      }
    }

    if (hasAccount) {
      const btnAvatar = document.createElement("button");
      btnAvatar.type = "button";
      btnAvatar.className = "browsish-share-btn";
      btnAvatar.textContent = menuCloudSlot ? "Change avatar" : "avatar";
      btnAvatar.title = "Pick or shuffle your avatar on Bouncer";
      btnAvatar.addEventListener("click", () => {
        closeChromeMenu();
        window.location.href = "/auth/login?return_to=" + encodeURIComponent(window.location.pathname + window.location.search);
      });
      group.appendChild(btnAvatar);

      const btnSignOut = document.createElement("button");
      btnSignOut.type = "button";
      btnSignOut.className = "browsish-share-btn";
      btnSignOut.textContent = menuCloudSlot ? "Sign out" : "sign out";
      btnSignOut.addEventListener("click", () => {
        closeChromeMenu();
        const form = document.createElement("form");
        form.method = "POST";
        form.action = "/auth/logout";
        document.body.appendChild(form);
        form.submit();
      });
      group.appendChild(btnSignOut);
    } else if (ownsBrowserControls) {
      const btnSignIn = document.createElement("button");
      btnSignIn.type = "button";
      btnSignIn.className = "browsish-share-btn";
      btnSignIn.textContent = menuCloudSlot ? "Sign in" : "sign in";
      btnSignIn.title = "Sign in to manage account settings, MCP, and sign out";
      btnSignIn.addEventListener("click", () => {
        closeChromeMenu();
        window.location.href = "/auth/login?return_to=" + encodeURIComponent(window.location.pathname + window.location.search);
      });
      group.appendChild(btnSignIn);
    }

    if (menuCloudSlot) {
      menuCloudSlot.appendChild(group);
    } else if (statusPill && statusPill.parentNode === chrome) {
      chrome.insertBefore(group, statusPill);
    } else {
      chrome.appendChild(group);
    }

    // Backwards-compatibility bridge for already-running containers serving older index.html
    // (before unified mobile menu): route #m-btn-menu to #browsish-chrome-menu so they get
    // immediate desktop parity (including Update, Sleep, Sign out / Sign in) without updating first.
    const chromeMenuEl = document.getElementById("browsish-chrome-menu");
    const mMenuBtn = document.getElementById("m-btn-menu");
    if (chromeMenuEl && mMenuBtn && chromeMenuEl.dataset.unifiedMenu !== "1") {
      chromeMenuEl.dataset.legacyMobileMenu = "1";
      mMenuBtn.addEventListener(
        "click",
        (e) => {
          e.preventDefault();
          e.stopImmediatePropagation();
          const willOpen = !chromeMenuEl.classList.contains("open");
          chromeMenuEl.style.top = "";
          chromeMenuEl.style.right = "";
          chromeMenuEl.classList.toggle("open", willOpen);
          mMenuBtn.classList.toggle("open", willOpen);
          mMenuBtn.setAttribute("aria-expanded", willOpen ? "true" : "false");
          if (willOpen) {
            window.dispatchEvent(new CustomEvent("browsish:chrome-menu-opened", { detail: { anchor: "mobile" } }));
          }
        },
        true,
      );
      window.addEventListener("browsish:close-chrome-menu", () => {
        mMenuBtn.classList.remove("open");
        mMenuBtn.setAttribute("aria-expanded", "false");
      });
    }

    // Floating bottom resize suggestion when opening on a significantly different device size
    // (e.g. phone <-> desktop), guarded by a 10-minute anti-bounce cooldown.
    if (ownsBrowserControls && CFG.browserViewport) {
      const isVeryDifferent = (a, b) => {
        const aw = Math.max(1, Math.round(a.w));
        const ah = Math.max(1, Math.round(a.h));
        const bw = Math.max(1, Math.round(b.w));
        const bh = Math.max(1, Math.round(b.h));
        const dw = Math.abs(aw - bw);
        const dh = Math.abs(ah - bh);
        if ((aw >= ah) !== (bw >= bh) && (dw >= 150 || dh >= 150)) return true;
        if (Math.max(aw, bw) / Math.min(aw, bw) >= 1.35 && dw >= 180) return true;
        if (Math.max(ah, bh) / Math.min(ah, bh) >= 1.35 && dh >= 180) return true;
        return false;
      };
      setTimeout(() => {
        if (document.getElementById("browsish-resize-notice")) return;
        const bv = CFG.browserViewport;
        const cooldownMs = CFG.resizeCooldownMs || 600000;
        if (!bv || Date.now() - bv.lastSizeChangeAt < cooldownMs) return;
        const stage = document.getElementById("stage") || document.getElementById("surface-wrap");
        const rect = stage ? stage.getBoundingClientRect() : null;
        const devW = Math.round((rect && rect.width > 0 ? rect.width : window.innerWidth) || 0);
        const devH = Math.round((rect && rect.height > 0 ? rect.height : window.innerHeight) || 0);
        if (devW < 100 || devH < 100) return;
        if (!isVeryDifferent(bv, { w: devW, h: devH })) return;

        const notice = document.createElement("div");
        notice.id = "browsish-resize-notice";
        notice.setAttribute("role", "status");
        const text = document.createElement("span");
        text.className = "brn-text";
        text.textContent =
          "Browser is " + Math.round(bv.w) + "×" + Math.round(bv.h) + " · Resize to this device?";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "brn-btn";
        btn.textContent = "Resize";
        btn.addEventListener("click", () => {
          notice.remove();
          const fitBtn = document.getElementById("btn-fit-device");
          if (fitBtn) {
            fitBtn.click();
          }
        });
        const close = document.createElement("button");
        close.type = "button";
        close.className = "brn-close";
        close.textContent = "×";
        close.setAttribute("aria-label", "Dismiss resize suggestion");
        close.addEventListener("click", () => notice.remove());
        notice.append(text, btn, close);
        document.body.appendChild(notice);
      }, 1200);
    }

    const displayName = CFG.instanceLabel || CFG.instanceId;
    document.title = "browsish — " + displayName + (CFG.mode === "r" ? " (read-only)" : "");
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountShareUi, { once: true });
  } else {
    mountShareUi();
  }
})();
</script>`;
}
