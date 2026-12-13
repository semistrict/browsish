import { brandMark, escapeHtml, renderPage, trimOrigin } from "./page";

const STYLES = `
.doc { max-width: 720px; margin: 0 auto; padding: 0 var(--gutter) 96px; }
.top { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 22px 0; }
.brand { display: inline-flex; align-items: center; gap: 10px; color: var(--ink); text-decoration: none; font-weight: 700; font-size: 18px; letter-spacing: -0.03em; }
.back { color: var(--ink-2); font-size: 14px; text-decoration: none; }
.back:hover { color: var(--ink); }
h1 { margin: 48px 0 0; font-size: clamp(38px, 6vw, 60px); font-weight: 720; line-height: 1; letter-spacing: -0.045em; }
.meta { margin: 16px 0 40px; color: var(--ink-3); font: 12.5px var(--mono); }
section { padding: 28px 0; border-top: 1px solid var(--line); }
h2 { margin: 0 0 14px; font-size: 21px; font-weight: 660; letter-spacing: -0.025em; }
p, li { margin: 0; color: var(--ink-2); font-size: 15.5px; line-height: 1.65; }
ul { margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 12px; }
li::marker { color: var(--blue-soft); }
a { color: var(--blue-soft); text-underline-offset: 3px; }
code { color: var(--ink); }
`;

export function renderPrivacyHtml(origin: string): string {
  const body = `    <div class="doc">
      <header class="top">
        <a class="brand" href="/">${brandMark(28)}<span>loopin</span></a>
        <a class="back" href="/">&larr; Back to loopin</a>
      </header>
      <main>
        <h1>Privacy Policy</h1>
        <p class="meta">Last updated: December 13, 2026 · ${escapeHtml(trimOrigin(origin))}</p>

        <section>
          <h2>Overview</h2>
          <p>
            <strong>loopin</strong> is a Chrome extension and MCP relay service that lets you
            explicitly share individual browser tabs with your own authenticated AI assistant.
            loopin requires no host permissions at installation. You can grant temporary access
            to one tab with <code>activeTab</code> or approve ongoing access to an individual site.
          </p>
        </section>

        <section>
          <h2>Data We Collect and Process</h2>
          <ul>
            <li>
              <strong>Authentication information:</strong> Sign-in is provided by Bouncer
              (<code>bouncer.semistrict.com</code>), which issues an anonymous, app-specific user
              identifier and OAuth tokens. loopin never receives or stores your email address.
            </li>
            <li>
              <strong>Shared tab content.</strong> When you share a tab or ask your assistant to
              open one, loopin can send data from the shared tab (such as page URL, title,
              accessibility snapshot, viewport screenshot, or command output) to your connected client.
            </li>
            <li>
              <strong>Script evaluation.</strong> When your assistant runs a function, the Chrome
              extension makes a temporary copy of the shared frame for a local sandbox. A function
              may read that copy, interact with live elements through supported controls, and return
              results to your assistant. The extension discards the sandbox when the call ends.
            </li>
            <li>
              <strong>Browser inventory.</strong> On request, your authenticated assistant can see
              saved site grants, shared tab access, and open tab positions, windows and active states.
              Unshared tabs have no titles or URLs in this report. It also includes up to 20 recently
              closed shared tabs from this browser session. Chrome keeps these records in
              <code>chrome.storage.session</code>, including the time of closure and, when available,
              the last shared title, URL without query or fragment, and workspace name. Signing out
              or switching encryption modes clears this list. The hosted service excludes the
              inventory response from its command history.
            </li>
            <li>
              <strong>Optional post-quantum end-to-end encrypted mode:</strong> When you enable
              <strong>Encrypted CLI only</strong> in the extension and pair the open-source
              <code>loopin</code> CLI, tab URLs, titles, commands, snapshots, and screenshots are
              encrypted end-to-end (<code>ML-KEM-1024 + P-384</code>, <code>ML-DSA-87</code>,
              <code>AES-256-GCM</code>). In this mode, loopin’s Cloudflare backend acts solely as a
              blind ciphertext relay and does not inspect or store your tab metadata or payloads.
            </li>
            <li>
              <strong>Local extension storage:</strong> Your browser stores your session tokens,
              local encryption keys, and the list of currently shared tabs in
              <code>chrome.storage.local</code> so the extension can maintain your connection.
            </li>
          </ul>
        </section>

        <section>
          <h2>How Data Is Used and Stored</h2>
          <ul>
            <li>
              Data from shared tabs is processed solely to execute the browser actions requested by
              your own authenticated AI assistant.
            </li>
            <li>
              Each user’s session runs in an isolated per-user Durable Object on Cloudflare Workers.
              Recent command results are retained up to the most recent 100 commands in your isolated
              session state to support tool execution and reliability, and are never shared with other
              users.
            </li>
            <li>
              We do <strong>not</strong> sell user data, use it for advertising or tracking, or share
              it with third parties outside providing the core service you explicitly invoke.
            </li>
          </ul>
        </section>

        <section>
          <h2>Your Controls</h2>
          <ul>
            <li>
              <strong>Pause on navigation.</strong> When a tab navigates to another origin, temporary
              access ends. You can revoke saved site access in Chrome’s extension settings.
            </li>
            <li>
              <strong>Stop sharing or sign out:</strong> You can stop sharing any individual tab, stop
              sharing all tabs, or sign out at any time from the loopin popup to revoke your session
              and clear local extension storage.
            </li>
          </ul>
        </section>

        <section>
          <h2>Contact</h2>
          <p>
            For privacy questions or data deletion requests, contact
            <a href="mailto:privacy@semistrict.com">privacy@semistrict.com</a>.
          </p>
        </section>
      </main>
    </div>`;

  return renderPage({
    origin,
    path: "/privacy",
    title: "loopin: Privacy Policy",
    description: "How loopin handles your data: shared tabs, optional site grants, optional end-to-end encryption.",
    styles: STYLES,
    body,
  });
}
