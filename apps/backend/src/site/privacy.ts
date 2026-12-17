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
            <strong>loopin</strong> connects your AI assistant to shared browser tabs.
            Loopin for Mac shares every tab while signed in. In Chrome, you choose which
            existing tabs to share. The extension requires no host permissions at installation. You can grant temporary access
            to one tab with <code>activeTab</code> or approve ongoing access to an individual site.
            Loopin is open source. You can inspect the
            <a href="https://github.com/semistrict/loopin">extension and CLI</a> and the
            <a href="https://github.com/semistrict/loopin/tree/main/apps/backend">server code on GitHub</a>.
          </p>
        </section>

        <section>
          <h2>Who Can Read Your Tab Data</h2>
          <ul>
            <li>
              <strong>Encrypted CLI only.</strong> This is the default in Chrome and Loopin for Mac.
              Updates preserve your saved choice. This setting blocks hosted MCP and allows
              the open-source CLI, including its local stdio MCP server (<code>loopin mcp</code>).
              Your browser and CLI encrypt commands
              and results end to end. The loopin relay cannot read your tab URLs, titles,
              page content, screenshots, browser inventory, commands or results. The CLI
              decrypts results locally for your assistant. Using the CLI sends no tab data to Browsish.
            </li>
            <li>
              <strong>What the relay can see.</strong> To deliver an encrypted message, the relay
              uses your app-specific account ID, browser and connection IDs, and device certificates
              or key IDs. It can see when a browser connects, its extension and API versions,
              and each message’s ID, size, timing and type (pairing, request or reply).
              For example, it can tell that your CLI sent a request and your browser replied,
              but it cannot tell which page you read from the encrypted messages.
            </li>
            <li>
              <strong>Hosted MCP.</strong> This backup is for agents that cannot run the CLI.
              To allow it, turn off <strong>Encrypted CLI only</strong> under
              <strong>End-to-end encryption</strong> in the browser popup. When enabled, loopin processes
              the URLs and titles of tabs you authorize. It can read commands and results,
              including page snapshots and screenshots, to serve your connected assistant.
              CLI traffic remains encrypted end to end, but using the CLI alone does not
              disable the separate hosted connection.
            </li>
            <li>
              <strong>What is shared with Browsish?</strong> Only when you choose
              <strong>Open in Browsish</strong> does the extension send a copy of the selected
              site session to Browsish so you can continue there. This separate handoff can
              include the tab URL and title, cookies, local storage, session storage and
              IndexedDB data. The extension encrypts the transfer for Browsish, which
              decrypts it to restore the session.
            </li>
          </ul>
        </section>

        <section>
          <h2>Data We Collect and Process</h2>
          <ul>
            <li>
              <strong>Authentication information.</strong> Bouncer
              (<code>bouncer.semistrict.com</code>) issues an app-specific account identifier,
              device certificates and sign-in tokens. Loopin uses these to identify your account
              and connect your devices.
            </li>
            <li>
              <strong>Script evaluation.</strong> When your assistant runs a function, the Chrome
              extension makes a temporary copy of the selected frame for a local sandbox. A function
              may read that copy, interact with live elements through supported controls, and return
              results to your assistant. The extension discards the sandbox when the call ends.
            </li>
            <li>
              <strong>Browser inventory.</strong> On request, your authenticated assistant can see
              saved site grants, tab access, open tab positions, windows and active states.
              Tabs you have not authorized appear without titles or URLs. The report includes
              up to 20 recently closed tabs that had assistant access during this browser
              session. Chrome keeps these records in <code>chrome.storage.session</code>,
              including the time of closure and, when available, the last authorized title,
              URL without query or fragment, and workspace name. Signing out or switching
              encryption modes clears this list.
            </li>
            <li>
              <strong>Local extension storage.</strong> Chrome stores session tokens,
              local encryption keys, device information, preferences and the list of
              authorized tabs in <code>chrome.storage.local</code> to maintain your connection.
            </li>
            <li>
              <strong>Problem reports.</strong> Only when you or your assistant explicitly run
              <code>loopin report</code> or the MCP <code>report_problem</code> tool does loopin
              send a problem report to our server. By default, a report includes your description
              and basic diagnostics (versions, OS, error code and connected browser names) without
              page URLs, titles, snapshots or screenshots. Page context is attached only when you
              explicitly opt in. Problem reports are stored on Cloudflare Workers and are readable
              only by loopin administrators to diagnose and fix issues.
            </li>
          </ul>
        </section>

        <section>
          <h2>How Data Is Used and Stored</h2>
          <ul>
            <li>
              The hosted MCP service keeps results for up to the most recent 100 commands
              in your isolated session on Cloudflare Workers. It excludes browser inventory
              responses. End-to-end encrypted CLI commands and results never enter this history.
              Turning on <strong>Encrypted CLI only</strong> does not retroactively encrypt
              results previously processed by hosted MCP.
            </li>
            <li>
              We do <strong>not</strong> sell user data or use it for advertising or tracking.
              We use it only to provide the features you request.
            </li>
          </ul>
        </section>

        <section>
          <h2>Your Controls</h2>
          <ul>
            <li>
              <strong>Pause on navigation.</strong> When a Chrome tab navigates to another origin, temporary
              access ends. You can revoke saved site access in Chrome’s extension settings.
            </li>
            <li>
              <strong>Revoke access.</strong> Use the Chrome popup to turn off access to one tab,
              stop all Chrome tabs, or sign out to end sharing. Signing out preserves your
              connection preference and device keys.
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
    description: "How loopin handles your data: shared tabs, optional site grants, end-to-end encryption by default and optional hosted access.",
    styles: STYLES,
    body,
  });
}
