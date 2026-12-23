// Server-rendered dark-mode Sign-in, Waitlist, and Quota pages
// for Browsish Cloudflare Workers.

import type { BouncerUser } from "@bouncer/client";
import { DESKTOP_APP_RETURN_URI } from "./bouncer.ts";
import type { UserQuotaSummary } from "./quota.ts";

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Colors, buttons, pills and banners every server-rendered page shares. */
export const SHARED_STYLES = `
  :root {
    color-scheme: dark;
    --bg: #070b14;
    --surface: #0d1424;
    --surface-2: #111b2e;
    --border: #1e293b;
    --border-strong: #334155;
    --text: #e2e8f0;
    --muted: #94a3b8;
    --dim: #64748b;
    --accent: #38bdf8;
    --accent-strong: #0284c7;
    --green: #4ade80;
    --amber: #fcd34d;
    --red: #f87171;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    min-height: 100%;
    background: radial-gradient(1200px 600px at 50% -10%, rgba(56, 189, 248, 0.08), transparent 60%), var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  .logo-mark {
    width: 34px;
    height: 34px;
    border-radius: 9px;
    background: linear-gradient(180deg, #0c172e 0%, #060b16 100%);
    border: 1px solid #1e3a5f;
    box-shadow: 0 0 18px rgba(56, 189, 248, 0.18);
    display: grid;
    place-items: center;
    flex-shrink: 0;
  }
  .btn {
    height: 36px;
    padding: 0 14px;
    border-radius: 8px;
    border: 1px solid var(--border-strong);
    background: #111827;
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    transition: border-color 0.12s ease, background 0.12s ease, color 0.12s ease, opacity 0.12s ease;
    text-decoration: none;
    white-space: nowrap;
  }
  .btn:hover:not(:disabled) {
    border-color: var(--accent);
    color: #f8fafc;
    text-decoration: none;
  }
  .btn:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .btn-primary {
    background: var(--accent-strong);
    border-color: var(--accent);
    color: #ffffff;
  }
  .btn-primary:hover:not(:disabled) {
    background: #0369a1;
    border-color: #7dd3fc;
    color: #ffffff;
  }
  .btn-danger {
    border-color: rgba(248, 113, 113, 0.35);
    color: #fca5a5;
  }
  .btn-danger:hover:not(:disabled) {
    border-color: var(--red);
    background: rgba(239, 68, 68, 0.12);
    color: #fecaca;
  }
  .btn-sm {
    height: 30px;
    padding: 0 10px;
    font-size: 12px;
    border-radius: 6px;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 22px;
    padding: 0 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    border: 1px solid var(--border);
    background: rgba(15, 23, 42, 0.8);
    color: var(--muted);
  }
  .pill-admin {
    border-color: rgba(56, 189, 248, 0.4);
    background: rgba(56, 189, 248, 0.12);
    color: #7dd3fc;
  }
  .pill-running {
    border-color: rgba(74, 222, 128, 0.35);
    background: rgba(34, 197, 94, 0.12);
    color: #86efac;
  }
  .pill-sleeping {
    border-color: rgba(148, 163, 184, 0.3);
    background: rgba(148, 163, 184, 0.08);
    color: #cbd5e1;
  }
  .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
  }
  .banner {
    padding: 10px 12px;
    border-radius: 8px;
    font-size: 13px;
    line-height: 1.45;
    margin-bottom: 16px;
  }
  .banner-error {
    background: rgba(239, 68, 68, 0.12);
    border: 1px solid rgba(239, 68, 68, 0.35);
    color: #fecaca;
  }
  .banner-info {
    background: rgba(56, 189, 248, 0.1);
    border: 1px solid rgba(56, 189, 248, 0.3);
    color: #bae6fd;
  }
`;

const LOGO_SVG = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
  <circle cx="12" cy="12" r="8" stroke="#38bdf8" stroke-width="2.2"/>
  <path d="M5.5 12H18.5M12 5.5V18.5" stroke="#7dd3fc" stroke-width="1.8" stroke-linecap="round"/>
</svg>`;

const MACOS_DOWNLOAD_URL =
  "https://github.com/semistrict/browsish/releases/latest/download/Browsish-macOS-arm64.dmg";

const APPLE_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
  <path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M15.97 6.33c.67-.81 1.12-1.94 1-3.08-.96.04-2.13.64-2.82 1.45-.61.7-.14 1.85-1.01 2.96 1.07.08 2.16-.52 2.83-1.33z"/>
</svg>`;

const BOUNCER_SHIELD_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M12 2.5L4.5 5.5V11.5C4.5 16.5 7.7 20.5 12 21.8C16.3 20.5 19.5 16.5 19.5 11.5V5.5L12 2.5Z"/>
  <circle cx="12" cy="11" r="2"/>
  <path d="M12 13V16"/>
</svg>`;

/** Shell of the centered single-card pages (sign-in, app sign-in, waitlist, trial limit). */
export function renderCardPage(params: {
  title: string;
  maxWidth: number;
  styles: string;
  body: string;
  status?: number;
}): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="referrer" content="same-origin" />
  <title>browsish — ${escapeHtml(params.title)}</title>
  <style>
    ${SHARED_STYLES}
    body {
      display: grid;
      place-items: center;
      min-height: 100dvh;
      padding: calc(24px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(24px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px));
    }
    .card {
      width: 100%;
      max-width: ${params.maxWidth}px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 28px;
      box-shadow: 0 22px 60px rgba(0, 0, 0, 0.5);
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
      margin-bottom: 18px;
    }
    ${params.styles}
  </style>
</head>
<body>
  <main class="card">
    ${params.body}
  </main>
</body>
</html>`;
  return new Response(html, {
    status: params.status ?? 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
    },
  });
}

/** Login-page copy for the `bouncer_error` code a failed sign-in lands with. */
export function friendlyAuthError(code: string | null): string | null {
  if (!code) return null;
  switch (code) {
    case "access_denied":
      return "Access was denied by Bouncer. If this deployment is waitlist-gated, ask an administrator for approval.";
    case "waitlist_pending":
      return "Your account is currently on the waitlist awaiting administrator approval.";
    case "temporarily_unavailable":
      return "Could not reach Bouncer to sign in. Please try again shortly.";
    case "invalid_state":
      return "Your sign-in expired or was started in another browser. Please sign in again.";
    case "expired_token":
      return "The sign-in code expired before it was approved. Please sign in again.";
    case "session_ended":
      return "Your session is no longer active. Please sign in again.";
    case "invalid_client":
      return "Bouncer could not verify this deployment's identity. Please try again shortly.";
    default:
      return "Sign-in did not complete. Please try again.";
  }
}

/**
 * Sign-in from the Browsish desktop app (whose bridge offers `openExternal`): the web view has a
 * cookie jar of its own, so instead of signing in to Bouncer again inside it, the app signs in
 * with a device code (the SDK's `deviceLogin` routes). The user approves the code in their
 * default browser, already signed in to Bouncer there, while this page polls; the approving poll
 * sets the session cookie in the app's own jar, and Bouncer's approval page links back to the
 * app (`DESKTOP_APP_RETURN_URI`). Elsewhere the link stays the ordinary redirect sign-in. A
 * refusal lands on this page's `bouncer_error` banner like any failed sign-in.
 */
const DEVICE_SIGN_IN_SCRIPT = `
(() => {
  const native = window.__BROWSISH_NATIVE__;
  if (!native || typeof native.openExternal !== "function") return;
  const $ = (id) => document.getElementById(id);
  const signIn = $("signin");
  const start = $("signin-start");
  const panel = $("device-signin");
  const status = $("device-status");
  const code = $("device-code");
  const returnTo = signIn.dataset.returnTo || "/";
  let attempt = 0;
  let verificationUrl = null;

  $("signin-hint").textContent = "Opens in your default browser, where you may already be signed in.";
  $("download-app").hidden = true;
  signIn.addEventListener("click", (event) => {
    event.preventDefault();
    signInWithDeviceCode();
  });
  $("device-reopen").addEventListener("click", () => {
    if (verificationUrl) native.openExternal(verificationUrl);
  });
  $("device-cancel").addEventListener("click", () => {
    attempt++;
    show(false);
  });

  function show(signingIn) {
    start.hidden = signingIn;
    panel.hidden = !signingIn;
  }
  function landing() {
    try {
      const url = new URL(returnTo, location.origin);
      return url.origin === location.origin ? url.href : "/";
    } catch {
      return "/";
    }
  }
  function fail(error) {
    location.replace("/?" + new URLSearchParams({ bouncer_error: error || "device_login_failed", return_to: returnTo }));
  }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const post = (path, body) =>
    fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  async function signInWithDeviceCode() {
    const mine = ++attempt;
    verificationUrl = null;
    code.textContent = "";
    status.textContent = "Starting sign-in…";
    show(true);
    let device;
    try {
      const res = await post("/auth/device/start", {
        return_uri: ${JSON.stringify(DESKTOP_APP_RETURN_URI)},
        device_name: native.platform === "ios" ? "Browsish for iOS" : "Browsish for macOS",
      });
      if (!res.ok) throw new Error("device/start " + res.status);
      device = await res.json();
    } catch {
      if (mine === attempt) fail("temporarily_unavailable");
      return;
    }
    if (mine !== attempt) return;
    verificationUrl = device.verification_uri_complete;
    code.textContent = device.user_code;
    status.textContent = "Approve this code in the browser tab that opened.";
    native.openExternal(verificationUrl);

    let interval = device.interval;
    const deadline = Date.now() + device.expires_in * 1000;
    while (mine === attempt) {
      if (Date.now() > deadline) return fail("expired_token");
      await sleep(interval * 1000);
      if (mine !== attempt) return;
      let res;
      let body;
      try {
        res = await post("/auth/device/poll", { device_token: device.device_token, interval });
        body = await res.json();
      } catch {
        continue;
      }
      if (mine !== attempt) return;
      if (body.status === "pending") {
        interval = body.interval || interval;
      } else if (body.status === "approved") {
        if (typeof native.focusApp === "function") native.focusApp();
        location.replace(landing());
        return;
      } else if (res.status < 500) {
        return fail(body.error);
      }
    }
  }
})();
`;

/**
 * Seamless sign-in via the Loopin Chrome extension when Browsish is opened in the same browser:
 * asks the extension (`externally_connectable`, zero install-time host permissions) to mint a
 * single-use Bouncer handoff code (`bhc_...`) from the user's existing Loopin session and
 * redeems it at `/auth/handoff`. Silently falls back to the ordinary sign-in button whenever
 * the extension is absent, signed out, not delegated, or after explicit sign-out / auth errors.
 */
function buildExtensionAutoAuthScript(extensionIds: readonly string[]): string {
  const safeIdsJson = JSON.stringify([...extensionIds]).replace(/</g, "\\u003c");
  return `
(() => {
  if (window.__BROWSISH_NATIVE__) return;
  const runtime = window.chrome && window.chrome.runtime;
  if (!runtime || typeof runtime.sendMessage !== "function") return;
  const params = new URLSearchParams(location.search);
  if (params.has("bouncer_error") || params.has("signed_out")) return;
  const ATTEMPT_KEY = "browsish_ext_auto_auth_ts";
  const COOLDOWN_MS = 15000;
  try {
    const prev = Number(sessionStorage.getItem(ATTEMPT_KEY) || "0");
    if (prev && Date.now() - prev < COOLDOWN_MS) return;
  } catch {}
  const extIds = ${safeIdsJson};
  if (!extIds.length) return;
  const signIn = document.getElementById("signin");
  const hint = document.getElementById("signin-hint");
  const rawReturnTo = (signIn && signIn.dataset && signIn.dataset.returnTo) || "/";
  function safeReturnTo(raw) {
    try {
      const u = new URL(raw || "/", location.origin);
      if (u.origin !== location.origin) return "/";
      return (u.pathname || "/") + u.search + u.hash;
    } catch {
      return "/";
    }
  }
  let cancelled = false;
  let showedHint = false;
  if (signIn) {
    signIn.addEventListener("click", () => { cancelled = true; });
  }
  const hintTimer = setTimeout(() => {
    if (cancelled || !hint || hint.textContent) return;
    hint.textContent = "Signing in via loopin extension…";
    showedHint = true;
  }, 120);
  function clearHint() {
    clearTimeout(hintTimer);
    if (showedHint && hint) {
      hint.textContent = "";
      showedHint = false;
    }
  }
  function ask(extId) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => finish(null), 5000);
      try {
        runtime.sendMessage(extId, { type: "browsish_auth_handoff" }, (res) => {
          const _err = runtime.lastError;
          if (_err) return finish(null);
          finish(res && res.ok === true && typeof res.code === "string" && res.code ? res.code : null);
        });
      } catch {
        finish(null);
      }
    });
  }
  (async () => {
    for (const extId of extIds) {
      if (cancelled) return clearHint();
      const code = await ask(extId);
      if (cancelled) return clearHint();
      if (code) {
        try { sessionStorage.setItem(ATTEMPT_KEY, String(Date.now())); } catch {}
        location.replace("/auth/handoff?" + new URLSearchParams({
          code,
          return_to: safeReturnTo(rawReturnTo),
        }));
        return;
      }
    }
    clearHint();
  })();
})();
`;
}

export function renderLoginPage(params: {
  issuerHost: string;
  waitlist: boolean;
  newUserLimitMinutes?: number;
  errorMessage?: string | null;
  returnTo?: string;
  extensionIds?: readonly string[];
  autoAuth?: boolean;
}): Response {
  const loginHref =
    params.returnTo && params.returnTo !== "/"
      ? `/auth/login?return_to=${encodeURIComponent(params.returnTo)}`
      : "/auth/login";
  const errHtml = params.errorMessage
    ? `<div class="banner banner-error">${escapeHtml(params.errorMessage)}</div>`
    : "";
  const limitMins = params.newUserLimitMinutes ?? 0;
  const waitlistNote = params.waitlist
    ? `<p class="hint">Access is waitlist-gated. Approved accounts and allowlisted domains enter immediately.</p>`
    : limitMins > 0
      ? `<p class="hint">Open access via ${escapeHtml(params.issuerHost)} — new accounts include ${limitMins} free browser minutes.</p>`
      : `<p class="hint">Passwordless email magic-link authentication via ${escapeHtml(params.issuerHost)}.</p>`;
  const autoAuthScript =
    params.autoAuth !== false && params.extensionIds && params.extensionIds.length > 0
      ? `<script>${buildExtensionAutoAuthScript(params.extensionIds)}</script>`
      : "";

  return renderCardPage({
    title: "sign in",
    maxWidth: 410,
    styles: `
    .brand-title {
      font-size: 20px;
      font-weight: 700;
      letter-spacing: -0.02em;
      margin: 0;
    }
    .brand-sub {
      font-size: 12px;
      color: var(--muted);
      margin: 2px 0 0;
    }
    .desc {
      margin: 0 0 22px;
      font-size: 13.5px;
      color: var(--muted);
      line-height: 1.55;
    }
    .cta {
      width: 100%;
      height: 42px;
      font-size: 14px;
    }
    [hidden] { display: none !important; }
    .hint {
      margin: 16px 0 0;
      font-size: 12px;
      color: var(--dim);
      line-height: 1.5;
      text-align: center;
    }
    .signin-hint:empty { display: none; }
    .signin-hint { margin: 8px 0 0; }
    .device-status {
      margin: 0 0 12px;
      font-size: 13.5px;
      color: var(--text);
      text-align: center;
    }
    .device-code {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 26px;
      font-weight: 700;
      letter-spacing: 0.12em;
      text-align: center;
      padding: 14px 0;
      border: 1px dashed var(--border-strong);
      border-radius: 10px;
      background: var(--surface-2);
      min-height: 62px;
    }
    .device-actions {
      display: flex;
      gap: 10px;
      margin-top: 14px;
    }
    .device-actions > * { flex: 1; }`,
    body: `<div class="brand">
      <div class="logo-mark">${LOGO_SVG}</div>
      <div>
        <h1 class="brand-title">browsish</h1>
        <p class="brand-sub">Vector-streamed cloud Chromium</p>
      </div>
    </div>
    <p class="desc">Sign in to open your persistent remote browser.</p>
    ${errHtml}
    <div id="signin-start">
      <a id="signin" class="btn btn-primary cta" href="${escapeHtml(loginHref)}" data-return-to="${escapeHtml(params.returnTo ?? "/")}">
        ${BOUNCER_SHIELD_SVG}
        Sign in with ${escapeHtml(params.issuerHost)}
      </a>
      <p id="signin-hint" class="hint signin-hint"></p>
    </div>
    <section id="device-signin" class="device" hidden>
      <p id="device-status" class="device-status" role="status"></p>
      <div id="device-code" class="device-code" aria-label="Sign-in code"></div>
      <p class="hint">Check that the browser shows this same code before you approve.</p>
      <div class="device-actions">
        <button id="device-reopen" class="btn" type="button">Open browser again</button>
        <button id="device-cancel" class="btn" type="button">Cancel</button>
      </div>
    </section>
    <a id="download-app" class="btn cta" style="margin-top:10px;" href="${MACOS_DOWNLOAD_URL}">
      ${APPLE_ICON_SVG}
      Download Browsish for macOS
    </a>
    ${waitlistNote}
    <p class="hint"><a href="/privacy">Privacy</a></p>
    <script>${DEVICE_SIGN_IN_SCRIPT}</script>${autoAuthScript}`,
  });
}

export function renderWaitlistPage(params: {
  session: BouncerUser;
  issuerHost: string;
}): Response {
  const shortSub =
    params.session.sub.length > 18
      ? `${params.session.sub.slice(0, 14)}…`
      : params.session.sub;

  return renderCardPage({
    title: "waitlist",
    maxWidth: 430,
    styles: `
    h1 {
      margin: 0;
      font-size: 19px;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
    p {
      margin: 0 0 16px;
      font-size: 13.5px;
      color: var(--muted);
      line-height: 1.55;
    }
    .mono {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      color: var(--text);
    }
    .actions {
      display: flex;
      gap: 10px;
      margin-top: 20px;
    }
    .actions > * { flex: 1; }`,
    body: `<div class="brand">
      <div class="logo-mark">${LOGO_SVG}</div>
      <h1>You’re on the waitlist</h1>
    </div>
    <p>Your account (<span class="mono">${escapeHtml(shortSub)}</span>) is signed in via ${escapeHtml(params.issuerHost)}, but an administrator has not approved access yet.</p>
    <p>Once approved, click <strong>Check status</strong> below to open your browser.</p>
    <div class="actions">
      <a class="btn btn-primary" href="/auth/login">Check status</a>
      <form method="POST" action="/auth/logout" style="margin:0;display:flex;">
        <button class="btn" type="submit" style="width:100%;">Sign out</button>
      </form>
    </div>`,
  });
}

export function renderQuotaExceededPage(quota: UserQuotaSummary): Response {
  const limitMins = Math.max(1, Math.round((quota.limitMs ?? 600_000) / 60_000));
  return renderCardPage({
    title: "trial limit reached",
    maxWidth: 440,
    status: 403,
    styles: `
    .title {
      margin: 0 0 10px;
      font-size: 19px;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
    .desc {
      margin: 0 0 20px;
      font-size: 13.5px;
      color: var(--muted);
      line-height: 1.55;
    }
    .actions {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
    }`,
    body: `<h1 class="title">Free trial limit reached</h1>
    <p class="desc">
      This account has used its ${limitMins} free cloud browser minutes. Your saved profile stays intact if your account is upgraded, or you can self-host Browsish anytime from GitHub.
    </p>
    <div class="actions">
      <form method="POST" action="/auth/logout" style="margin:0;">
        <button class="btn btn-primary" type="submit">Sign out</button>
      </form>
      <a class="btn" href="https://github.com/semistrict/browsish" target="_blank" rel="noopener noreferrer">Self-host on GitHub ↗</a>
    </div>`,
  });
}

/** What a tab link answers once its tab has closed (or the browser stopped, closing it). */
export function renderTabClosedPage(): Response {
  const response = renderCardPage({
    title: "tab closed",
    maxWidth: 440,
    status: 410,
    styles: `
    .title {
      margin: 0 0 10px;
      font-size: 19px;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
    .desc {
      margin: 0;
      font-size: 13.5px;
      color: var(--muted);
      line-height: 1.55;
    }`,
    body: `<h1 class="title">This tab has closed</h1>
    <p class="desc">The link showed a single browser tab, and that tab is no longer open. Ask whoever shared it for a new link.</p>`,
  });
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}

/** What a capability link answers, once its opening window has passed, a browser that is not its device. */
export function renderExpiredLinkPage(params: { ttlMinutes: number; linkPath: string }): Response {
  const response = renderCardPage({
    title: "link expired",
    maxWidth: 440,
    status: 403,
    styles: `
    .title {
      margin: 0 0 10px;
      font-size: 19px;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
    .desc {
      margin: 0 0 14px;
      font-size: 13.5px;
      color: var(--muted);
      line-height: 1.55;
    }
    .actions {
      display: flex;
      gap: 10px;
      margin-top: 20px;
    }`,
    body: `<h1 class="title">This link has expired</h1>
    <p class="desc">
      A browsish link opens on a new device only within ${params.ttlMinutes} minutes of being shared. It keeps working on the devices that opened it in time, for as long as they keep using it.
    </p>
    <p class="desc">Ask whoever shared it for a new link. If this is your browser, sign in to open it.</p>
    <div class="actions">
      <a class="btn btn-primary" href="/?return_to=${encodeURIComponent(params.linkPath)}">Sign in</a>
    </div>`,
  });
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}

export function renderBootingPage(params: {
  basePath: string;
  initialStage: string;
  initialDetail: string;
  snapshotSizeBytes?: number;
  needsUpgrade?: boolean;
}): Response {
  const cfgJson = JSON.stringify({
    basePath: params.basePath,
    initialStage: params.initialStage,
    initialDetail: params.initialDetail,
    snapshotSizeBytes: params.snapshotSizeBytes ?? 0,
    needsUpgrade: Boolean(params.needsUpgrade),
  }).replace(/</g, "\\u003c");

  const sizeBadge =
    params.snapshotSizeBytes && params.snapshotSizeBytes > 0
      ? `<span class="pill">${escapeHtml(
          params.snapshotSizeBytes < 1024 * 1024
            ? `${Math.round(params.snapshotSizeBytes / 1024)} KB profile`
            : `${(params.snapshotSizeBytes / (1024 * 1024)).toFixed(1)} MB profile`,
        )}</span>`
      : "";
  const upgradeBadge = params.needsUpgrade
    ? `<span class="pill pill-admin">Updating image</span>`
    : "";

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="referrer" content="no-referrer" />
  <title>browsish — starting browser…</title>
  <style>
    ${SHARED_STYLES}
    body {
      display: grid;
      place-items: center;
      min-height: 100dvh;
      padding: calc(24px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(24px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px));
    }
    .card {
      width: 100%;
      max-width: 420px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 26px;
      box-shadow: 0 22px 60px rgba(0, 0, 0, 0.55);
    }
    .head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 18px;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 11px;
    }
    .brand h1 {
      margin: 0;
      font-size: 18px;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
    .badges {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .status-row {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 13px 14px;
      border-radius: 10px;
      background: #060a12;
      border: 1px solid var(--border);
      margin-bottom: 16px;
    }
    .spinner {
      width: 20px;
      height: 20px;
      border-radius: 50%;
      border: 2.5px solid rgba(56, 189, 248, 0.22);
      border-top-color: var(--accent);
      animation: boot-spin 0.75s linear infinite;
      flex-shrink: 0;
    }
    .spinner.done {
      border-color: var(--green);
      animation: none;
    }
    .spinner.err {
      border-color: var(--red);
      animation: none;
    }
    @keyframes boot-spin {
      to { transform: rotate(360deg); }
    }
    .status-text {
      min-width: 0;
      flex: 1;
    }
    .status-title {
      margin: 0 0 2px;
      font-size: 14px;
      font-weight: 650;
      color: var(--text);
    }
    .status-detail {
      margin: 0;
      font-size: 12px;
      color: var(--muted);
      line-height: 1.4;
    }
    .elapsed {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11.5px;
      color: var(--dim);
      flex-shrink: 0;
    }
    .steps {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 6px;
      margin-bottom: 14px;
    }
    .step {
      display: flex;
      flex-direction: column;
      gap: 5px;
      font-size: 11px;
      color: var(--dim);
    }
    .step-bar {
      height: 3px;
      border-radius: 999px;
      background: var(--border);
      transition: background 0.2s ease;
    }
    .step.active { color: var(--accent); font-weight: 600; }
    .step.active .step-bar { background: var(--accent); }
    .step.done { color: var(--green); }
    .step.done .step-bar { background: var(--green); }
    .hint {
      margin: 0;
      font-size: 12px;
      color: var(--dim);
      line-height: 1.45;
    }
    .err-box {
      display: none;
      margin-top: 14px;
    }
    .err-box.show {
      display: block;
    }
    .err-actions {
      display: flex;
      gap: 8px;
      margin-top: 10px;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="head">
      <div class="brand">
        <div class="logo-mark">${LOGO_SVG}</div>
        <h1>browsish</h1>
      </div>
      <div class="badges">${upgradeBadge}${sizeBadge}</div>
    </div>

    <div class="status-row" role="status" aria-live="polite">
      <span id="boot-spinner" class="spinner" aria-hidden="true"></span>
      <div class="status-text">
        <p id="boot-title" class="status-title">Waking your browser…</p>
        <p id="boot-detail" class="status-detail">${escapeHtml(params.initialDetail)}</p>
      </div>
      <span id="boot-elapsed" class="elapsed">0s</span>
    </div>

    <div class="steps" aria-hidden="true">
      <div class="step" data-step="starting"><div class="step-bar"></div><span>Container</span></div>
      <div class="step" data-step="profile"><div class="step-bar"></div><span>Profile</span></div>
      <div class="step" data-step="launching"><div class="step-bar"></div><span>Chromium</span></div>
      <div class="step" data-step="ready"><div class="step-bar"></div><span>Ready</span></div>
    </div>

    <p class="hint">Your cloud browser sleeps when idle to save resources. You’ll connect automatically as soon as Chromium is ready.</p>

    <div id="err-box" class="err-box">
      <div id="err-msg" class="banner banner-error" style="margin-bottom:0;"></div>
      <div class="err-actions">
        <button id="retry-btn" class="btn btn-primary btn-sm" type="button">Retry</button>
      </div>
    </div>
  </main>

  <script>
  (() => {
    const CFG = ${cfgJson};
    const STAGE_ORDER = ["checking", "starting", "profile", "launching", "tailscale", "ready"];
    const STAGE_TITLES = {
      checking: "Waking your browser…",
      starting: "Starting cloud container…",
      profile: "Mounting saved profile…",
      launching: "Launching Chromium…",
      tailscale: "Connecting to Tailscale…",
      ready: "Browser ready!",
    };

    const spinnerEl = document.getElementById("boot-spinner");
    const titleEl = document.getElementById("boot-title");
    const detailEl = document.getElementById("boot-detail");
    const elapsedEl = document.getElementById("boot-elapsed");
    const errBox = document.getElementById("err-box");
    const errMsg = document.getElementById("err-msg");
    const retryBtn = document.getElementById("retry-btn");
    const stepEls = Array.from(document.querySelectorAll(".step"));

    const startedAt = Date.now();
    let stopped = false;
    let pollTimer = null;

    function renderStage(stage, detail) {
      const s = STAGE_TITLES[stage] ? stage : "starting";
      titleEl.textContent = STAGE_TITLES[s];
      if (detail) detailEl.textContent = detail;
      const idx = STAGE_ORDER.indexOf(s);
      for (const el of stepEls) {
        const stepKey = el.getAttribute("data-step");
        const stepIdx = STAGE_ORDER.indexOf(stepKey);
        el.classList.remove("active", "done");
        if (s === "ready" || idx > stepIdx) {
          el.classList.add("done");
        } else if (idx === stepIdx || (s === "tailscale" && stepKey === "launching") || (s === "checking" && stepKey === "starting")) {
          el.classList.add("active");
        }
      }
      if (s === "ready") {
        spinnerEl.className = "spinner done";
      }
    }

    function showError(msg) {
      stopped = true;
      if (pollTimer) clearInterval(pollTimer);
      spinnerEl.className = "spinner err";
      titleEl.textContent = "Could not start browser";
      errMsg.textContent = msg;
      errBox.classList.add("show");
    }

    const elapsedTimer = setInterval(() => {
      if (stopped) {
        clearInterval(elapsedTimer);
        return;
      }
      elapsedEl.textContent = Math.floor((Date.now() - startedAt) / 1000) + "s";
    }, 500);

    async function pollStatus() {
      if (stopped) return;
      try {
        const res = await fetch(CFG.basePath + "_browsish/status", { cache: "no-store" });
        // Refused: this device's access token ran out while the page waited (a machine asleep).
        // Reloading refreshes it, or shows why the link no longer opens.
        if (res.status === 403) {
          stopped = true;
          location.reload();
          return;
        }
        if (!res.ok) return;
        const data = await res.json();
        if (data.ready) {
          stopped = true;
          clearInterval(pollTimer);
          clearInterval(elapsedTimer);
          renderStage("ready", "Connecting to your browser…");
          location.reload();
          return;
        }
        if (data.bootProgress) {
          if (data.bootProgress.error) {
            showError(data.bootProgress.error);
            return;
          }
          renderStage(data.bootProgress.stage, data.bootProgress.detail);
        }
      } catch {}
    }

    async function triggerBoot() {
      try {
        const res = await fetch(CFG.basePath + "_browsish/boot", { method: "POST" });
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          if (data.ready) {
            stopped = true;
            clearInterval(pollTimer);
            clearInterval(elapsedTimer);
            renderStage("ready", "Connecting to your browser…");
            location.reload();
            return;
          }
        } else {
          const data = await res.json().catch(() => ({}));
          if (data && data.error === "quota_exceeded") {
            location.reload();
            return;
          }
          showError((data && data.error) || ("Boot failed (HTTP " + res.status + ")"));
        }
      } catch (err) {
        if (!stopped) {
          showError("Network error while starting browser: " + (err && err.message ? err.message : String(err)));
        }
      }
    }

    retryBtn.addEventListener("click", () => {
      stopped = false;
      errBox.classList.remove("show");
      spinnerEl.className = "spinner";
      renderStage("starting", "Retrying browser startup…");
      pollTimer = setInterval(pollStatus, 500);
      void triggerBoot();
    });

    renderStage(CFG.initialStage, CFG.initialDetail);
    pollTimer = setInterval(pollStatus, 500);
    void triggerBoot();
  })();
  </script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

