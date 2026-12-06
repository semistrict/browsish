// Server-rendered dark-mode Sign-in, Waitlist, and Instance Dashboard pages
// for Browsish Cloudflare Workers.

import type { BouncerUser } from "@bouncer/client";
import type { AccountTailscalePublicConfig } from "./user_account.ts";
import { formatRemainingDuration, type UserQuotaSummary } from "./quota.ts";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const SHARED_STYLES = `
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

export function renderLoginPage(params: {
  issuerHost: string;
  waitlist: boolean;
  newUserLimitMinutes?: number;
  errorMessage?: string | null;
  returnTo?: string;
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

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="referrer" content="same-origin" />
  <title>browsish — sign in</title>
  <style>
    ${SHARED_STYLES}
    body {
      display: grid;
      place-items: center;
      padding: 24px 16px;
    }
    .card {
      width: 100%;
      max-width: 410px;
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
    .hint {
      margin: 16px 0 0;
      font-size: 12px;
      color: var(--dim);
      line-height: 1.5;
      text-align: center;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="brand">
      <div class="logo-mark">${LOGO_SVG}</div>
      <div>
        <h1 class="brand-title">browsish</h1>
        <p class="brand-sub">Vector-streamed cloud Chromium</p>
      </div>
    </div>
    <p class="desc">Sign in to launch and manage your persistent remote browser instances.</p>
    ${errHtml}
    <a class="btn btn-primary cta" href="${escapeHtml(loginHref)}">
      ${BOUNCER_SHIELD_SVG}
      Sign in with ${escapeHtml(params.issuerHost)}
    </a>
    <a class="btn cta" style="margin-top:10px;" href="${MACOS_DOWNLOAD_URL}">
      ${APPLE_ICON_SVG}
      Download Browsish for macOS
    </a>
    ${waitlistNote}
  </main>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
    },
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

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="referrer" content="same-origin" />
  <title>browsish — waitlist</title>
  <style>
    ${SHARED_STYLES}
    body {
      display: grid;
      place-items: center;
      padding: 24px 16px;
    }
    .card {
      width: 100%;
      max-width: 430px;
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
    .actions > * { flex: 1; }
  </style>
</head>
<body>
  <main class="card">
    <div class="brand">
      <div class="logo-mark">${LOGO_SVG}</div>
      <h1>You’re on the waitlist</h1>
    </div>
    <p>Your account (<span class="mono">${escapeHtml(shortSub)}</span>) is signed in via ${escapeHtml(params.issuerHost)}, but an administrator has not approved access yet.</p>
    <p>Once approved, click <strong>Check status</strong> below to open your browser dashboard.</p>
    <div class="actions">
      <a class="btn btn-primary" href="/auth/login">Check status</a>
      <form method="POST" action="/auth/logout" style="margin:0;display:flex;">
        <button class="btn" type="submit" style="width:100%;">Sign out</button>
      </form>
    </div>
  </main>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
    },
  });
}

export interface DashboardInitialInstance {
  slug: string;
  instanceId: string;
  label: string;
  startUrl: string | null;
  createdAt: number;
  lastOpenedAt: number;
  owned: boolean;
  readWriteUrl: string;
  readUrl: string;
  running?: boolean;
  needsUpgrade?: boolean;
  snapshotSizeBytes?: number;
  activeClients?: number;
}

export function renderQuotaExceededPage(quota: UserQuotaSummary): Response {
  const limitMins = Math.max(1, Math.round((quota.limitMs ?? 600_000) / 60_000));
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="referrer" content="same-origin" />
  <title>browsish — trial limit reached</title>
  <style>
    ${SHARED_STYLES}
    body {
      display: grid;
      place-items: center;
      padding: 24px 16px;
    }
    .card {
      width: 100%;
      max-width: 440px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 28px;
      box-shadow: 0 22px 60px rgba(0, 0, 0, 0.5);
    }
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
    }
  </style>
</head>
<body>
  <main class="card">
    <h1 class="title">Free trial limit reached</h1>
    <p class="desc">
      This account has used its ${limitMins} free cloud browser minutes. Your saved profile stays intact if your account is upgraded, or you can self-host Browsish anytime from GitHub.
    </p>
    <div class="actions">
      <a class="btn btn-primary" href="/">Back to dashboard</a>
      <a class="btn" href="https://github.com/semistrict/browsish" target="_blank" rel="noopener noreferrer">Self-host on GitHub ↗</a>
    </div>
  </main>
</body>
</html>`;
  return new Response(html, {
    status: 403,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
    },
  });
}

export function renderDashboardPage(params: {
  session: BouncerUser;
  issuerHost: string;
  origin?: string;
  initialInstances?: DashboardInitialInstance[];
  tailscale?: AccountTailscalePublicConfig;
  quota?: UserQuotaSummary;
}): Response {
  const displayIdentity =
    params.session.username ||
    params.session.name ||
    (params.session.sub.length > 18
      ? `${params.session.sub.slice(0, 14)}…`
      : params.session.sub);

  const adminPill = params.session.isAdmin
    ? `<span class="pill pill-admin">admin</span>`
    : "";

  const quota = params.quota;
  const trialPill =
    quota && quota.tier === "trial"
      ? quota.exhausted
        ? `<span class="pill" style="background:rgba(248,113,113,0.14);border:1px solid rgba(248,113,113,0.38);color:#fca5a5;">Trial ended (${Math.round((quota.limitMs ?? 600_000) / 60_000)}m / ${Math.round((quota.limitMs ?? 600_000) / 60_000)}m)</span>`
        : `<span class="pill pill-admin" title="New signup free browser minutes remaining">${escapeHtml(formatRemainingDuration(quota.remainingMs ?? 0))} / ${Math.round((quota.limitMs ?? 600_000) / 60_000)}m left</span>`
      : "";

  const trialBanner =
    quota && quota.tier === "trial" && quota.exhausted
      ? `<div class="banner banner-error" style="display:block;margin-bottom:14px;">Your ${Math.round((quota.limitMs ?? 600_000) / 60_000)}-minute free cloud browser trial has ended. You can self-host Browsish anytime from <a href="https://github.com/semistrict/browsish" target="_blank" rel="noopener noreferrer" style="color:#7dd3fc;">GitHub ↗</a>.</div>`
      : "";

  const mcpUrl = params.origin ? `${params.origin.replace(/\/+$/, "")}/mcp` : "/mcp";
  const mcpUrlJson = JSON.stringify(mcpUrl).replace(/</g, "\\u003c");
  const initialJson = JSON.stringify(params.initialInstances ?? []).replace(
    /</g,
    "\\u003c",
  );
  const initialTailscaleJson = JSON.stringify(
    params.tailscale ?? {
      configured: false,
      keyHint: null,
      exitNode: "",
      version: 0,
      tailnetName: null,
      exitNodes: [],
      updatedAt: 0,
    },
  ).replace(/</g, "\\u003c");

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="referrer" content="same-origin" />
  <title>browsish — your browsers</title>
  <style>
    ${SHARED_STYLES}
    .page {
      max-width: 820px;
      margin: 0 auto;
      padding: calc(20px + env(safe-area-inset-top, 0px)) 16px calc(48px + env(safe-area-inset-bottom, 0px));
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding-bottom: 18px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 22px;
      flex-wrap: wrap;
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
    .user-bar {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .user-id {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      color: var(--muted);
    }
    .toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 14px;
      flex-wrap: wrap;
    }
    .toolbar-left {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .toolbar h2 {
      margin: 0;
      font-size: 16px;
      font-weight: 700;
      letter-spacing: -0.01em;
      color: var(--text);
    }
    .toolbar-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .custom-panel {
      display: none;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px;
      margin-bottom: 16px;
    }
    .custom-panel.open {
      display: block;
    }
    .launch-form {
      display: grid;
      grid-template-columns: 1fr 1.5fr auto;
      gap: 10px;
      align-items: end;
    }
    @media (max-width: 640px) {
      .launch-form {
        grid-template-columns: 1fr;
      }
    }
    .field label {
      display: block;
      font-size: 11.5px;
      color: var(--muted);
      margin-bottom: 5px;
    }
    .field input {
      width: 100%;
      height: 36px;
      padding: 0 11px;
      border-radius: 8px;
      border: 1px solid var(--border-strong);
      background: #060a12;
      color: var(--text);
      font-size: 13px;
      outline: none;
    }
    .field input:focus {
      border-color: var(--accent);
    }
    .instances {
      display: grid;
      gap: 10px;
    }
    .inst-row {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      display: flex;
      align-items: stretch;
      justify-content: space-between;
      gap: 0;
      overflow: hidden;
      transition: border-color 0.14s ease, background 0.14s ease, box-shadow 0.14s ease;
    }
    .inst-row:hover {
      border-color: rgba(56, 189, 248, 0.55);
      background: var(--surface-2);
      box-shadow: 0 6px 24px rgba(2, 132, 199, 0.12);
    }
    .inst-enter {
      flex: 1;
      min-width: 0;
      padding: 15px 16px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      color: inherit;
      text-decoration: none;
      cursor: pointer;
    }
    .inst-enter:hover {
      text-decoration: none;
    }
    .inst-main {
      min-width: 0;
      flex: 1;
    }
    .inst-top {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 4px;
    }
    .inst-label {
      font-size: 15px;
      font-weight: 650;
      color: var(--text);
    }
    .inst-meta {
      font-size: 12px;
      color: var(--dim);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 460px;
    }
    .inst-enter-hint {
      font-size: 12px;
      font-weight: 600;
      color: var(--accent);
      white-space: nowrap;
      opacity: 0.85;
      flex-shrink: 0;
    }
    .inst-row:hover .inst-enter-hint {
      opacity: 1;
    }
    .inst-row.entering {
      border-color: var(--accent);
      background: rgba(56, 189, 248, 0.08);
      box-shadow: 0 0 0 1px rgba(56, 189, 248, 0.35), 0 8px 28px rgba(2, 132, 199, 0.18);
    }
    .spinner {
      width: 14px;
      height: 14px;
      border-radius: 50%;
      border: 2px solid rgba(56, 189, 248, 0.25);
      border-top-color: var(--accent);
      animation: browsish-spin 0.75s linear infinite;
      display: inline-block;
      flex-shrink: 0;
    }
    .spinner-lg {
      width: 24px;
      height: 24px;
      border-width: 2.5px;
    }
    @keyframes browsish-spin {
      to { transform: rotate(360deg); }
    }
    .inst-enter-hint {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    #entering-overlay {
      position: fixed;
      inset: 0;
      background: rgba(7, 11, 20, 0.72);
      backdrop-filter: blur(6px);
      -webkit-backdrop-filter: blur(6px);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 20px;
      z-index: 9999;
    }
    #entering-overlay.show {
      display: flex;
    }
    .entering-card {
      background: var(--surface);
      border: 1px solid var(--border-strong);
      border-radius: 14px;
      padding: 20px 24px;
      max-width: 340px;
      width: 100%;
      display: flex;
      align-items: center;
      gap: 14px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.65);
    }
    .entering-title {
      font-size: 14.5px;
      font-weight: 650;
      color: var(--text);
      margin: 0 0 3px;
    }
    .entering-sub {
      font-size: 12px;
      color: var(--muted);
      margin: 0;
      line-height: 1.4;
    }
    .inst-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 10px 14px 10px 8px;
      border-left: 1px solid rgba(30, 41, 59, 0.7);
      flex-wrap: wrap;
      flex-shrink: 0;
    }
    @media (max-width: 640px) {
      .inst-row {
        flex-direction: column;
      }
      .inst-actions {
        border-left: none;
        border-top: 1px solid rgba(30, 41, 59, 0.7);
        padding: 10px 14px;
      }
      .inst-meta {
        max-width: 100%;
      }
    }
    .empty {
      background: var(--surface);
      border: 1px dashed var(--border-strong);
      border-radius: 12px;
      padding: 40px 20px;
      text-align: center;
      color: var(--muted);
      font-size: 14px;
    }
    .empty p { margin: 0 0 18px; }
    #feedback { display: none; }
    #feedback.show { display: block; }
    .btn-ts-active {
      border-color: rgba(74, 222, 128, 0.5);
      background: rgba(34, 197, 94, 0.12);
      color: #86efac;
    }
    .ts-panel {
      display: none;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 18px;
      margin-bottom: 18px;
    }
    .ts-panel.open { display: block; }
    .ts-panel-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 10px;
      flex-wrap: wrap;
    }
    .ts-panel-head h3 {
      margin: 0;
      font-size: 14.5px;
      font-weight: 650;
    }
    .ts-desc {
      margin: 0 0 12px;
      font-size: 12.5px;
      color: var(--muted);
      line-height: 1.5;
    }
    .ts-grid {
      display: grid;
      grid-template-columns: 1.4fr 1fr auto;
      gap: 10px;
      align-items: end;
    }
    @media (max-width: 640px) {
      .ts-grid { grid-template-columns: 1fr; }
    }
    .ts-summary {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      padding: 10px 12px;
      background: #060a12;
      border: 1px solid var(--border);
      border-radius: 9px;
      margin-bottom: 12px;
      font-size: 12.5px;
    }
    .ts-mono {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      color: var(--text);
    }
    .ts-nodes {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
      gap: 8px;
      margin-bottom: 12px;
    }
    .ts-node-btn {
      text-align: left;
      padding: 10px 12px;
      border-radius: 9px;
      border: 1px solid var(--border);
      background: #060a12;
      color: var(--text);
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 13px;
    }
    .ts-node-btn:hover:not(:disabled) {
      border-color: var(--accent);
      background: var(--surface-2);
    }
    .ts-node-btn.active {
      border-color: rgba(74, 222, 128, 0.55);
      background: rgba(34, 197, 94, 0.1);
    }
    .ts-node-sub {
      display: block;
      font-size: 11px;
      color: var(--dim);
      margin-top: 2px;
    }
    .ts-foot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      margin-top: 10px;
    }
    .ts-guide {
      margin: 12px 0;
      padding: 10px 12px;
      background: #060a12;
      border: 1px solid var(--border);
      border-radius: 9px;
      font-size: 12.5px;
      color: var(--muted);
      line-height: 1.5;
    }
    .ts-guide summary {
      cursor: pointer;
      font-weight: 600;
      color: var(--text);
      user-select: none;
    }
    .ts-guide[open] summary {
      margin-bottom: 8px;
    }
    .ts-guide ol {
      margin: 0;
      padding-left: 18px;
      display: grid;
      gap: 6px;
    }
    .ts-guide code {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11.5px;
      color: var(--text);
      background: rgba(148, 163, 184, 0.12);
      padding: 1px 5px;
      border-radius: 4px;
    }
  </style>
</head>
<body>
  <div class="page">
    <header>
      <div class="brand">
        <div class="logo-mark">${LOGO_SVG}</div>
        <h1>browsish</h1>
      </div>
      <div class="user-bar">
        <a class="btn btn-sm" href="${MACOS_DOWNLOAD_URL}" title="Download notarized native macOS Metal app (Apple Silicon)">
          ${APPLE_ICON_SVG}
          macOS App
        </a>
        ${adminPill}
        ${trialPill}
        <span class="user-id" title="Bouncer account (${escapeHtml(params.issuerHost)})">${escapeHtml(displayIdentity)}</span>
        <form method="POST" action="/auth/logout" style="margin:0;">
          <button class="btn btn-sm" type="submit">Sign out</button>
        </form>
      </div>
    </header>

    ${trialBanner}
    <div id="feedback" class="banner banner-error" role="alert"></div>

    <div class="toolbar">
      <div class="toolbar-left">
        <h2>Your browsers</h2>
        <span id="browser-count" class="pill">0</span>
      </div>
      <div class="toolbar-actions">
        <button id="new-browser-btn" class="btn btn-primary" type="button">+ New browser</button>
        <button id="mcp-toggle-btn" class="btn btn-sm" type="button" aria-expanded="false" aria-controls="mcp-panel">MCP</button>
        <button id="ts-toggle-btn" class="btn btn-sm" type="button" aria-expanded="false" aria-controls="ts-panel">Tailnet</button>
        <button id="custom-toggle-btn" class="btn btn-sm" type="button" aria-expanded="false" aria-controls="custom-panel">Custom…</button>
        <button id="refresh-btn" class="btn btn-sm" type="button" title="Refresh status">Refresh</button>
      </div>
    </div>

    <section id="mcp-panel" class="ts-panel" aria-label="MCP Server integration">
      <div class="ts-panel-head">
        <h3>MCP Server (Playwright + Browser Management)</h3>
        <span class="pill pill-admin">OAuth 2.1 via ${escapeHtml(params.issuerHost)}</span>
      </div>
      <p class="ts-desc">Connect any Streamable HTTP MCP client (Claude Code, Cursor, T3 Code, etc.) to manage your Browsish instances, run real Playwright MCP tools, and capture screenshots.</p>
      <div class="ts-summary">
        <span id="mcp-endpoint-text" class="ts-mono">${escapeHtml(mcpUrl)}</span>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button id="mcp-copy-url" class="btn btn-sm" type="button">Copy URL</button>
          <button id="mcp-copy-claude" class="btn btn-sm" type="button">Copy Claude CLI</button>
        </div>
      </div>
    </section>

    <section id="ts-panel" class="ts-panel" aria-label="Account Tailscale settings">
      <div class="ts-panel-head">
        <h3>Account Tailscale Exit Node (applies to all your browsers)</h3>
        <span id="ts-status-pill" class="pill">Not configured</span>
      </div>
      <div id="ts-panel-body"></div>
    </section>

    <section id="custom-panel" class="custom-panel" aria-label="Custom browser launch options">
      <form id="create-form" class="launch-form">
        <div class="field">
          <label for="inst-name">Name (optional)</label>
          <input id="inst-name" name="label" type="text" maxlength="48" placeholder="work, research, personal…" autocomplete="off" />
        </div>
        <div class="field">
          <label for="inst-url">Start URL (optional)</label>
          <input id="inst-url" name="startUrl" type="url" maxlength="2048" placeholder="https://news.ycombinator.com" autocomplete="off" />
        </div>
        <button id="create-btn" class="btn btn-primary" type="submit">Create &amp; enter</button>
      </form>
    </section>

    <section>
      <div id="instance-list" class="instances"></div>
    </section>
  </div>

  <div id="entering-overlay" role="status" aria-live="polite" aria-hidden="true">
    <div class="entering-card">
      <span class="spinner spinner-lg" aria-hidden="true"></span>
      <div>
        <p id="entering-title" class="entering-title">Opening browser…</p>
        <p id="entering-sub" class="entering-sub">Waking your cloud browser container…</p>
      </div>
    </div>
  </div>

  <script>
  (() => {
    const INITIAL_INSTANCES = ${initialJson};
    const INITIAL_TAILSCALE = ${initialTailscaleJson};
    const MCP_URL = ${mcpUrlJson} === "/mcp" ? (location.origin + "/mcp") : ${mcpUrlJson};
    const listEl = document.getElementById("instance-list");
    const countEl = document.getElementById("browser-count");
    const feedbackEl = document.getElementById("feedback");
    const newBrowserBtn = document.getElementById("new-browser-btn");
    const mcpToggleBtn = document.getElementById("mcp-toggle-btn");
    const mcpPanel = document.getElementById("mcp-panel");
    const mcpEndpointText = document.getElementById("mcp-endpoint-text");
    const mcpCopyUrlBtn = document.getElementById("mcp-copy-url");
    const mcpCopyClaudeBtn = document.getElementById("mcp-copy-claude");
    const tsToggleBtn = document.getElementById("ts-toggle-btn");
    const tsPanel = document.getElementById("ts-panel");
    const tsPanelBody = document.getElementById("ts-panel-body");
    const tsStatusPill = document.getElementById("ts-status-pill");
    const customToggleBtn = document.getElementById("custom-toggle-btn");
    const customPanel = document.getElementById("custom-panel");
    const createForm = document.getElementById("create-form");
    const createBtn = document.getElementById("create-btn");
    const refreshBtn = document.getElementById("refresh-btn");
    const enteringOverlay = document.getElementById("entering-overlay");
    const enteringTitle = document.getElementById("entering-title");
    const enteringSub = document.getElementById("entering-sub");

    let creating = false;
    let navigating = false;
    let enteringTimer = null;

    function showEntering(title, sub) {
      navigating = true;
      if (enteringTimer) clearInterval(enteringTimer);
      const startedAt = Date.now();
      enteringTitle.textContent = title;
      enteringSub.textContent = sub;
      enteringOverlay.classList.add("show");
      enteringOverlay.setAttribute("aria-hidden", "false");
      enteringTimer = setInterval(() => {
        const secs = Math.floor((Date.now() - startedAt) / 1000);
        if (secs >= 3) {
          enteringSub.textContent = sub + " (" + secs + "s)";
        }
      }, 1000);
    }
    function hideEntering() {
      navigating = false;
      if (enteringTimer) {
        clearInterval(enteringTimer);
        enteringTimer = null;
      }
      enteringOverlay.classList.remove("show");
      enteringOverlay.setAttribute("aria-hidden", "true");
      for (const el of listEl.querySelectorAll(".inst-row.entering")) {
        el.classList.remove("entering");
        const hint = el.querySelector(".inst-enter-hint");
        if (hint) hint.textContent = "Enter →";
      }
    }

    function showError(msg) {
      feedbackEl.textContent = msg;
      feedbackEl.className = "banner banner-error show";
    }
    function clearError() {
      feedbackEl.textContent = "";
      feedbackEl.className = "banner banner-error";
    }
    function formatBytes(n) {
      if (!n || n <= 0) return "";
      if (n < 1024 * 1024) return Math.round(n / 1024) + " KB saved";
      return (n / (1024 * 1024)).toFixed(1) + " MB saved";
    }
    function formatRelative(ms) {
      if (!ms) return "";
      const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
      if (sec < 60) return "just now";
      if (sec < 3600) return Math.floor(sec / 60) + "m ago";
      if (sec < 86400) return Math.floor(sec / 3600) + "h ago";
      return Math.floor(sec / 86400) + "d ago";
    }

    async function copyLink(btn, url, label) {
      const done = () => {
        btn.textContent = "Copied!";
        setTimeout(() => { btn.textContent = label; }, 1400);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        try {
          await navigator.clipboard.writeText(url);
          done();
          return;
        } catch {}
      }
      window.prompt("Copy link:", url);
    }

    async function createInstance(label, startUrl, triggerBtn) {
      if (creating) return;
      creating = true;
      clearError();
      const origText = triggerBtn ? triggerBtn.textContent : "";
      newBrowserBtn.disabled = true;
      createBtn.disabled = true;
      if (triggerBtn) triggerBtn.textContent = "Starting…";
      showEntering(
        label ? "Starting " + label + "…" : "Starting new browser…",
        "Provisioning your cloud Chromium instance…",
      );
      try {
        const res = await fetch("/api/instances", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ label: label || "", startUrl: startUrl || "" }),
        });
        if (res.status === 401) {
          location.href = "/auth/login";
          return;
        }
        const data = await res.json();
        if (!res.ok) {
          hideEntering();
          showError(data.error || "Failed to start browser");
          return;
        }
        if (data.readWriteUrl) {
          enteringSub.textContent = "Booting Chromium and connecting…";
          location.href = data.readWriteUrl;
          return;
        }
        hideEntering();
        await loadInstances();
      } catch (err) {
        hideEntering();
        showError("Request failed: " + (err && err.message ? err.message : String(err)));
      } finally {
        creating = false;
        if (!navigating) {
          newBrowserBtn.disabled = false;
          createBtn.disabled = false;
          if (triggerBtn) triggerBtn.textContent = origText;
        }
      }
    }

    function renderInstances(items, hydrated) {
      countEl.textContent = String(items.length);
      listEl.textContent = "";
      if (!items.length) {
        const empty = document.createElement("div");
        empty.className = "empty";
        const p = document.createElement("p");
        p.textContent = "You haven’t started a browser yet.";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-primary";
        btn.textContent = "+ Start your first browser";
        btn.addEventListener("click", () => createInstance("", "", btn));
        empty.appendChild(p);
        empty.appendChild(btn);
        listEl.appendChild(empty);
        return;
      }

      for (const item of items) {
        const row = document.createElement("div");
        row.className = "inst-row";

        const enterLink = document.createElement("a");
        enterLink.className = "inst-enter";
        enterLink.href = item.readWriteUrl;
        enterLink.addEventListener("click", (e) => {
          fetch("/api/instances/" + encodeURIComponent(item.slug) + "/open", {
            method: "POST",
            keepalive: true,
          }).catch(() => {});
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
            return;
          }
          row.classList.add("entering");
          const isUpgrade = Boolean(item.needsUpgrade);
          enterHint.innerHTML =
            '<span class="spinner" aria-hidden="true"></span>' +
            (isUpgrade ? "Upgrading…" : item.running ? "Opening…" : "Waking…");
          showEntering(
            (isUpgrade ? "Upgrading " : item.running ? "Opening " : "Waking ") + item.label + "…",
            isUpgrade
              ? "Migrating saved profile to latest image (one-time)…"
              : item.running
                ? "Connecting to your running browser…"
                : "Starting container and restoring saved session…",
          );
        });

        const main = document.createElement("div");
        main.className = "inst-main";

        const top = document.createElement("div");
        top.className = "inst-top";

        const label = document.createElement("span");
        label.className = "inst-label";
        label.textContent = item.label;
        top.appendChild(label);

        const pill = document.createElement("span");
        if (!hydrated && item.running === undefined) {
          pill.className = "pill";
          pill.textContent = "Checking…";
        } else if (item.running) {
          pill.className = "pill pill-running";
          const clients = item.activeClients > 0 ? " · " + item.activeClients + " live" : "";
          pill.innerHTML = '<span class="dot"></span>Running' + clients;
        } else if (item.snapshotSizeBytes > 0) {
          pill.className = "pill pill-sleeping";
          pill.innerHTML = '<span class="dot"></span>Sleeping';
        } else {
          pill.className = "pill";
          pill.textContent = "Ready";
        }
        top.appendChild(pill);
        main.appendChild(top);

        const metaParts = [];
        if (item.startUrl) metaParts.push(item.startUrl);
        const snapText = formatBytes(item.snapshotSizeBytes);
        if (snapText) metaParts.push(snapText);
        const openedText = formatRelative(item.lastOpenedAt);
        if (openedText) metaParts.push("opened " + openedText);
        if (!metaParts.length) metaParts.push(item.slug);

        const meta = document.createElement("div");
        meta.className = "inst-meta";
        meta.textContent = metaParts.join(" · ");
        main.appendChild(meta);

        enterLink.appendChild(main);

        const enterHint = document.createElement("span");
        enterHint.className = "inst-enter-hint";
        enterHint.textContent = "Enter →";
        enterLink.appendChild(enterHint);

        const actions = document.createElement("div");
        actions.className = "inst-actions";

        const renameBtn = document.createElement("button");
        renameBtn.type = "button";
        renameBtn.className = "btn btn-sm";
        renameBtn.textContent = "Rename";
        renameBtn.addEventListener("click", async (e) => {
          e.preventDefault();
          e.stopPropagation();
          const next = window.prompt("Rename browser:", item.label);
          if (next === null) return;
          const trimmed = next.trim();
          if (!trimmed || trimmed === item.label) return;
          clearError();
          renameBtn.disabled = true;
          try {
            const res = await fetch("/api/instances/" + encodeURIComponent(item.slug), {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ label: trimmed }),
            });
            if (!res.ok) {
              const body = await res.json().catch(() => ({}));
              showError(body.error || "Failed to rename browser");
            }
            await loadInstances();
          } catch (err) {
            showError("Rename failed: " + (err && err.message ? err.message : String(err)));
            renameBtn.disabled = false;
          }
        });
        actions.appendChild(renameBtn);

        const shareBtn = document.createElement("button");
        shareBtn.type = "button";
        shareBtn.className = "btn btn-sm";
        shareBtn.textContent = "Share";
        shareBtn.title = "Copy read-only share link";
        shareBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          copyLink(shareBtn, item.readUrl, "Share");
        });
        actions.appendChild(shareBtn);

        if (item.running) {
          const sleepBtn = document.createElement("button");
          sleepBtn.type = "button";
          sleepBtn.className = "btn btn-sm";
          sleepBtn.textContent = "Sleep";
          sleepBtn.addEventListener("click", async (e) => {
            e.preventDefault();
            e.stopPropagation();
            clearError();
            sleepBtn.disabled = true;
            sleepBtn.textContent = "Sleeping…";
            try {
              const res = await fetch("/api/instances/" + encodeURIComponent(item.slug) + "/sleep", {
                method: "POST",
              });
              if (!res.ok) {
                const body = await res.json().catch(() => ({}));
                showError(body.error || "Failed to sleep browser");
              }
              await loadInstances();
            } catch (err) {
              showError("Sleep failed: " + (err && err.message ? err.message : String(err)));
              sleepBtn.disabled = false;
              sleepBtn.textContent = "Sleep";
            }
          });
          actions.appendChild(sleepBtn);
        }

        const isOwned = item.owned !== false;
        const rmBtn = document.createElement("button");
        rmBtn.type = "button";
        rmBtn.className = "btn btn-sm btn-danger";
        rmBtn.textContent = isOwned ? "Remove" : "Forget";
        rmBtn.addEventListener("click", async (e) => {
          e.preventDefault();
          e.stopPropagation();
          const promptMsg = isOwned
            ? 'Remove "' + item.label + '"? Its saved browser profile will be deleted.'
            : 'Remove "' + item.label + '" from your list? (This shared link will not be destroyed.)';
          if (!window.confirm(promptMsg)) {
            return;
          }
          clearError();
          rmBtn.disabled = true;
          try {
            const res = await fetch("/api/instances/" + encodeURIComponent(item.slug), {
              method: "DELETE",
            });
            if (!res.ok) {
              const body = await res.json().catch(() => ({}));
              showError(body.error || "Failed to remove browser");
            }
            await loadInstances();
          } catch (err) {
            showError("Remove failed: " + (err && err.message ? err.message : String(err)));
            rmBtn.disabled = false;
          }
        });
        actions.appendChild(rmBtn);

        row.appendChild(enterLink);
        row.appendChild(actions);
        listEl.appendChild(row);
      }
    }

    async function loadInstances() {
      refreshBtn.disabled = true;
      try {
        const res = await fetch("/api/instances", { cache: "no-store" });
        if (res.status === 401) {
          location.href = "/auth/login";
          return;
        }
        const data = await res.json();
        if (!res.ok) {
          showError(data.error || "Failed to load browsers");
          return;
        }
        renderInstances(Array.isArray(data.instances) ? data.instances : [], true);
      } catch (err) {
        showError("Failed to load browsers: " + (err && err.message ? err.message : String(err)));
      } finally {
        refreshBtn.disabled = false;
      }
    }

    let tsCfg = INITIAL_TAILSCALE;
    let tsBusy = false;
    let tsEgressIp = null;

    function updateTsChrome() {
      if (tsCfg && tsCfg.configured) {
        tsToggleBtn.classList.add("btn-ts-active");
        const activeLabel =
          (tsCfg.activeExitNode && tsCfg.activeExitNode.hostName) ||
          tsCfg.exitNode ||
          "Direct";
        tsToggleBtn.textContent = "● Tailnet: " + activeLabel;
        tsStatusPill.className = "pill pill-running";
        tsStatusPill.innerHTML = '<span class="dot"></span>' + (tsCfg.tailnetName || "Configured");
      } else {
        tsToggleBtn.classList.remove("btn-ts-active");
        tsToggleBtn.textContent = "Tailnet";
        tsStatusPill.className = "pill";
        tsStatusPill.textContent = "Not configured";
      }
    }

    async function loadTailscale(opts) {
      const wake = Boolean(opts && opts.wake);
      if (wake) {
        clearError();
        tsBusy = true;
        renderTailscalePanel();
      }
      try {
        const res = await fetch(wake ? "/api/tailscale?wake=1" : "/api/tailscale", {
          cache: "no-store",
        });
        if (!res.ok) return;
        const data = await res.json();
        tsCfg = data;
        if (data.egressIp !== undefined) tsEgressIp = data.egressIp;
        if (data.warning) showError("Tailscale sync note: " + data.warning);
        updateTsChrome();
        if (wake && data.runningBrowsers > 0) {
          loadInstances();
        }
      } catch (err) {
        if (wake) {
          showError("Tailscale refresh failed: " + (err && err.message ? err.message : String(err)));
        }
      } finally {
        if (wake) {
          tsBusy = false;
        }
        if (tsPanel.classList.contains("open")) renderTailscalePanel();
      }
    }

    async function saveTailscale(payload) {
      clearError();
      tsBusy = true;
      renderTailscalePanel();
      try {
        const res = await fetch("/api/tailscale", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          showError(data.error || "Failed to update Tailscale settings");
          return;
        }
        tsCfg = data;
        if (data.egressIp !== undefined) tsEgressIp = data.egressIp;
        if (data.warning) showError("Tailscale sync note: " + data.warning);
        updateTsChrome();
        if (data.syncedRunning > 0) {
          loadInstances();
        }
      } catch (err) {
        showError("Tailscale request failed: " + (err && err.message ? err.message : String(err)));
      } finally {
        tsBusy = false;
        renderTailscalePanel();
      }
    }

    async function disconnectTailscaleAccount() {
      if (!window.confirm("Disconnect Tailscale for your account? All browsers will return to direct egress.")) {
        return;
      }
      clearError();
      tsBusy = true;
      renderTailscalePanel();
      try {
        const res = await fetch("/api/tailscale", { method: "DELETE" });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          showError(data.error || "Failed to disconnect Tailscale");
          return;
        }
        tsCfg = data;
        tsEgressIp = null;
        updateTsChrome();
      } catch (err) {
        showError("Disconnect failed: " + (err && err.message ? err.message : String(err)));
      } finally {
        tsBusy = false;
        renderTailscalePanel();
      }
    }

    async function checkTailscaleIp(btn) {
      clearError();
      if (btn) {
        btn.disabled = true;
        btn.textContent = "Checking…";
      }
      try {
        const res = await fetch("/api/tailscale/ip?wake=1", { cache: "no-store" });
        if (res.ok) {
          const data = await res.json();
          tsEgressIp = data.ip || null;
          if (data.warning) showError("Tailscale sync note: " + data.warning);
          if (data.ip) loadTailscale();
        }
      } finally {
        renderTailscalePanel();
      }
    }

    function renderTailscalePanel() {
      updateTsChrome();
      tsPanelBody.textContent = "";

      const desc = document.createElement("p");
      desc.className = "ts-desc";
      desc.innerHTML =
        'Set up once for your account — every browser you start or open automatically joins your tailnet and uses your residential exit node. Create a <strong>Reusable + Ephemeral</strong> auth key in <a href="https://login.tailscale.com/admin/settings/keys" target="_blank" rel="noopener noreferrer">Tailscale Admin → Keys ↗</a>.';
      tsPanelBody.appendChild(desc);

      if (!tsCfg || !tsCfg.configured) {
        const form = document.createElement("form");
        form.className = "ts-grid";
        form.innerHTML =
          '<div class="field"><label for="ts-key-input">Reusable Tailscale Auth Key</label><input id="ts-key-input" type="password" placeholder="tskey-auth-…" autocomplete="off" required /></div>' +
          '<div class="field"><label for="ts-exit-input">Default Exit Node (optional)</label><input id="ts-exit-input" type="text" placeholder="apple-tv or 100.x.y.z" autocomplete="off" /></div>' +
          '<button class="btn btn-primary" type="submit"' + (tsBusy ? " disabled" : "") + '>' + (tsBusy ? "Connecting…" : "Save & connect") + '</button>';
        form.addEventListener("submit", (e) => {
          e.preventDefault();
          const authKey = form.querySelector("#ts-key-input").value.trim();
          const exitNode = form.querySelector("#ts-exit-input").value.trim();
          if (!authKey) return;
          saveTailscale({ authKey, exitNode });
        });
        tsPanelBody.appendChild(form);
        return;
      }

      const summary = document.createElement("div");
      summary.className = "ts-summary";
      const leftInfo = document.createElement("div");
      leftInfo.innerHTML =
        'Key: <span class="ts-mono"></span> · Exit: <span class="ts-mono"></span>';
      const spans = leftInfo.querySelectorAll(".ts-mono");
      spans[0].textContent = tsCfg.keyHint || "configured";
      spans[1].textContent = tsCfg.exitNode || "Direct";
      summary.appendChild(leftInfo);

      const rightInfo = document.createElement("div");
      rightInfo.style.display = "flex";
      rightInfo.style.alignItems = "center";
      rightInfo.style.gap = "8px";
      const ipSpan = document.createElement("span");
      ipSpan.className = "ts-mono";
      ipSpan.textContent = tsEgressIp ? "IP: " + tsEgressIp : "IP: —";
      const ipBtn = document.createElement("button");
      ipBtn.type = "button";
      ipBtn.className = "btn btn-sm";
      ipBtn.disabled = tsBusy;
      ipBtn.textContent = "Check IP";
      ipBtn.addEventListener("click", () => checkTailscaleIp(ipBtn));
      rightInfo.appendChild(ipSpan);
      rightInfo.appendChild(ipBtn);
      summary.appendChild(rightInfo);
      tsPanelBody.appendChild(summary);

      const nodesWrap = document.createElement("div");
      nodesWrap.className = "ts-nodes";

      const directBtn = document.createElement("button");
      directBtn.type = "button";
      directBtn.className = "ts-node-btn" + (!tsCfg.exitNode ? " active" : "");
      directBtn.disabled = tsBusy;
      directBtn.innerHTML =
        '<span><strong>Direct</strong><span class="ts-node-sub">Cloudflare datacenter IP</span></span>' +
        (!tsCfg.exitNode ? '<span class="pill pill-running">active</span>' : "");
      directBtn.addEventListener("click", () => saveTailscale({ exitNode: "" }));
      nodesWrap.appendChild(directBtn);

      const nodes = Array.isArray(tsCfg.exitNodes) ? tsCfg.exitNodes : [];
      for (const node of nodes) {
        const target = node.ip || node.hostName;
        const isActive =
          Boolean(node.active) ||
          (tsCfg.exitNode &&
            (tsCfg.exitNode === node.ip ||
              tsCfg.exitNode === node.hostName ||
              tsCfg.exitNode === node.dnsName));
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ts-node-btn" + (isActive ? " active" : "");
        btn.disabled = tsBusy;
        const info = document.createElement("span");
        const strong = document.createElement("strong");
        strong.textContent = node.hostName;
        const sub = document.createElement("span");
        sub.className = "ts-node-sub";
        const parts = [node.ip];
        if (node.location) parts.push(node.location);
        else if (node.os) parts.push(node.os);
        if (!node.online) parts.push("offline");
        sub.textContent = parts.filter(Boolean).join(" · ");
        info.appendChild(strong);
        info.appendChild(sub);
        btn.appendChild(info);
        if (isActive) {
          const p = document.createElement("span");
          p.className = "pill pill-running";
          p.textContent = "active";
          btn.appendChild(p);
        }
        btn.addEventListener("click", () => saveTailscale({ exitNode: target }));
        nodesWrap.appendChild(btn);
      }
      tsPanelBody.appendChild(nodesWrap);

      const guide = document.createElement("details");
      guide.className = "ts-guide";
      if (!nodes.length) {
        guide.open = true;
      }
      const runningNote =
        !nodes.length && !tsCfg.runningBrowsers
          ? tsCfg.totalBrowsers === 0
            ? ' <strong>Note:</strong> Create a browser first so Browsish can join your tailnet and list exit nodes.'
            : ' <strong>Note:</strong> Click <strong>Refresh exit nodes</strong> below to wake a browser and discover your tailnet’s exit nodes.'
          : "";
      guide.innerHTML =
        '<summary>How to add a residential exit node</summary>' +
        '<ol>' +
        '<li><strong>Advertise on a home device:</strong> on macOS, Windows, or Apple TV open Tailscale → <strong>Exit Nodes</strong> → <strong>Run as exit node</strong>. On Linux / Raspberry Pi run <code>sudo tailscale set --advertise-exit-node</code>.</li>' +
        '<li><strong>Approve in Tailscale Admin:</strong> open <a href="https://login.tailscale.com/admin/machines" target="_blank" rel="noopener noreferrer">Tailscale Admin → Machines ↗</a>, click <strong>•••</strong> next to the device → <strong>Edit route settings</strong> → enable <strong>Use as exit node</strong>.</li>' +
        '<li><strong>Select it here:</strong> click <strong>Refresh exit nodes</strong> below (or paste the device’s <code>100.x.y.z</code> IP / hostname into Custom exit node).' + runningNote + '</li>' +
        '</ol>';
      tsPanelBody.appendChild(guide);

      const customExitForm = document.createElement("form");
      customExitForm.className = "ts-grid";
      customExitForm.innerHTML =
        '<div class="field"><label for="ts-custom-exit">Custom exit node (IP or MagicDNS name)</label><input id="ts-custom-exit" type="text" placeholder="apple-tv or 100.x.y.z" autocomplete="off" /></div>' +
        '<div class="field"><label for="ts-rotate-key">Replace auth key (optional)</label><input id="ts-rotate-key" type="password" placeholder="tskey-auth-…" autocomplete="off" /></div>' +
        '<button class="btn btn-primary" type="submit"' + (tsBusy ? " disabled" : "") + '>' + (tsBusy ? "Applying…" : "Apply to all") + '</button>';
      customExitForm.querySelector("#ts-custom-exit").value = tsCfg.exitNode || "";
      customExitForm.addEventListener("submit", (e) => {
        e.preventDefault();
        const exitNode = customExitForm.querySelector("#ts-custom-exit").value.trim();
        const authKey = customExitForm.querySelector("#ts-rotate-key").value.trim();
        saveTailscale({
          ...(authKey ? { authKey } : {}),
          exitNode,
        });
      });
      tsPanelBody.appendChild(customExitForm);

      const foot = document.createElement("div");
      foot.className = "ts-foot";
      const refBtn = document.createElement("button");
      refBtn.type = "button";
      refBtn.className = "btn btn-sm";
      refBtn.disabled = tsBusy;
      refBtn.textContent = tsBusy ? "Refreshing…" : "Refresh exit nodes";
      refBtn.addEventListener("click", () => loadTailscale({ wake: true }));
      const discBtn = document.createElement("button");
      discBtn.type = "button";
      discBtn.className = "btn btn-sm btn-danger";
      discBtn.disabled = tsBusy;
      discBtn.textContent = "Disconnect Tailscale";
      discBtn.addEventListener("click", () => disconnectTailscaleAccount());
      foot.appendChild(refBtn);
      foot.appendChild(discBtn);
      tsPanelBody.appendChild(foot);
    }

    if (mcpEndpointText) {
      mcpEndpointText.textContent = MCP_URL;
    }
    if (mcpToggleBtn && mcpPanel) {
      mcpToggleBtn.addEventListener("click", () => {
        const isOpen = mcpPanel.classList.toggle("open");
        mcpToggleBtn.setAttribute("aria-expanded", isOpen ? "true" : "false");
      });
    }
    if (mcpCopyUrlBtn) {
      mcpCopyUrlBtn.addEventListener("click", () => copyLink(mcpCopyUrlBtn, MCP_URL, "Copy URL"));
    }
    if (mcpCopyClaudeBtn) {
      mcpCopyClaudeBtn.addEventListener("click", () =>
        copyLink(mcpCopyClaudeBtn, "claude mcp add --transport http browsish " + MCP_URL, "Copy Claude CLI"),
      );
    }

    tsToggleBtn.addEventListener("click", () => {
      const open = tsPanel.classList.toggle("open");
      tsToggleBtn.setAttribute("aria-expanded", String(open));
      if (open) {
        renderTailscalePanel();
        loadTailscale();
      }
    });

    newBrowserBtn.addEventListener("click", () => {
      createInstance("", "", newBrowserBtn);
    });

    customToggleBtn.addEventListener("click", () => {
      const open = customPanel.classList.toggle("open");
      customToggleBtn.setAttribute("aria-expanded", String(open));
      if (open) {
        document.getElementById("inst-name").focus();
      }
    });

    createForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const label = document.getElementById("inst-name").value.trim();
      const startUrl = document.getElementById("inst-url").value.trim();
      createInstance(label, startUrl, createBtn);
    });

    refreshBtn.addEventListener("click", () => loadInstances());
    window.addEventListener("pageshow", (e) => {
      hideEntering();
      newBrowserBtn.disabled = false;
      createBtn.disabled = false;
      newBrowserBtn.textContent = "+ New browser";
      createBtn.textContent = "Create & enter";
      if (e.persisted) loadInstances();
    });

    // Render server-supplied list immediately for instant 1-click enter,
    // then hydrate live running/sleeping status in the background.
    updateTsChrome();
    renderInstances(INITIAL_INSTANCES, false);
    loadInstances();
  })();
  </script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
    },
  });
}
