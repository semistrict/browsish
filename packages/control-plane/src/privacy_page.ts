// The privacy policy, at /privacy. It describes what the code does: change it with the code.
// Who runs the deployment and how to reach them come from the deployment's settings
// (`PRIVACY_OPERATOR`, `PRIVACY_EMAIL`), so this file is the same for every deployment.

import { escapeHtml, renderCardPage } from "./ui.ts";

export const PRIVACY_PATH = "/privacy";

/** When the policy last changed. */
const UPDATED = "31 December 2026";

export interface PrivacyPolicyEnv {
  /** Who runs this deployment, as the policy names them. */
  PRIVACY_OPERATOR?: string;
  /** Where privacy questions and requests go (privacy_mail.ts receives it). */
  PRIVACY_EMAIL?: string;
}

export function renderPrivacyPage(env: PrivacyPolicyEnv, signInHost: string): Response {
  const operator = env.PRIVACY_OPERATOR?.trim();
  const email = env.PRIVACY_EMAIL?.trim();
  const who = operator ? escapeHtml(operator) : "its operator";
  const mail = email ? `<a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a>` : "its operator";
  const signIn = escapeHtml(signInHost);

  const response = renderCardPage({
    title: "privacy",
    maxWidth: 720,
    styles: `
    h1 { margin: 0 0 4px; font-size: 22px; letter-spacing: -0.02em; }
    h2 { margin: 26px 0 8px; font-size: 15px; }
    p, li { font-size: 14px; line-height: 1.6; }
    ul { padding-left: 20px; margin: 6px 0; }
    li { margin: 4px 0; }
    .updated { color: var(--muted); font-size: 13px; margin: 0 0 18px; }
    .table-wrap { overflow-x: auto; }
    table { border-collapse: collapse; width: 100%; font-size: 13px; margin: 8px 0; }
    th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
    code { font-size: 12.5px; overflow-wrap: anywhere; }`,
    body: `
    <h1>Privacy</h1>
    <p class="updated">Last updated ${UPDATED}</p>

    <p>Browsish gives you a cloud browser: a Chromium that runs on a server and streams to your
    screen. Browsish is run by ${who}. This page says what it keeps about you, why, for how long,
    and who else sees it. Questions and requests: ${mail}.</p>

    <h2>Signing in</h2>
    <p>You sign in through ${signIn}, which keeps your email address to send you sign-in links.
    Browsish itself never receives your email address. It receives your name, an ID made for
    Browsish alone (it means nothing anywhere else), and a generated avatar.</p>

    <h2>Your cloud browser</h2>
    <ul>
      <li><strong>Its profile</strong>, everything a browser keeps (cookies, history, saved
      logins, extensions, site data), is stored with Cloudflare so the browser is as you left it
      each time you open it. It is stored encrypted, and the key is never stored with it.</li>
      <li><strong>Sites you visit</strong> see the cloud browser, not your device. Searches
      from the address bar go to Google, and extensions install from the Chrome Web Store.</li>
      <li><strong>Reset data dir</strong>, in the browser's menu, permanently deletes the
      profile.</li>
      <li><strong>Usage:</strong> Browsish counts the minutes your browser runs, for the free
      allowance.</li>
      <li><strong>Files</strong> you upload or download pass through the browser's server and
      are not kept in your profile.</li>
    </ul>

    <h2>Sharing</h2>
    <ul>
      <li>When you share your browser or a tab, the people you share with see your name, your
      avatar and your cursor, and what you mark up, comment and write in tab chat. Markup,
      comments and chat live only in the running browser's memory and are gone when it
      stops.</li>
      <li>A share link lets its holder use the sites you are signed in to in that browser, so
      share links only with people you trust. A tab link can be locked to one site.</li>
      <li>Browsish keeps a record of the links you make and of the devices that opened them, so
      it can check them. A device that does not use a link for 30 days loses it.</li>
    </ul>

    <h2>Things you turn on</h2>
    <ul>
      <li><strong>AI agents</strong> you connect see the pages they work with, screenshots
      included, and act with your access.</li>
      <li><strong>Notifications</strong>, if you allow them, go through your browser maker's push
      service (such as Apple's, Google's or Mozilla's).</li>
      <li><strong>Tailscale:</strong> if you connect your tailnet, Browsish keeps the key you give
      it, and your browsing can go through your own network. Removing Tailscale deletes the
      key.</li>
      <li><strong>Video recordings</strong> you make of your browser are kept until you delete
      them.</li>
    </ul>

    <h2>Problem reports</h2>
    <p>"Report a problem" sends ${who} what you write, details of your device and connection,
    recent errors, the page's address and your open tabs. With "Include what I saw" on (it is
    by default), it also sends a screenshot and a recording of the last few seconds on screen,
    leaving out text you typed. A copy of the page is sent only if you tick it. Only ${who} can
    read reports, and they are deleted after 7 days.</p>

    <h2>Logs</h2>
    <p>Browsish's servers log what they do, including the addresses of pages your browser opens,
    to keep the service working and to fix it. Cloudflare keeps these logs for at most 7
    days.</p>

    <h2>What Browsish does not do</h2>
    <p>No advertising, no analytics or tracking scripts, and your data is not sold, or shared
    beyond the services named on this page.</p>

    <h2>Who else handles your data</h2>
    <ul>
      <li><strong>Cloudflare</strong> handles requests and stores profiles. Your browser runs in
      an isolated virtual machine on Cloudflare or on a server managed by ${who}. That server
      processes the contents of your profile and browsing session while the browser runs.</li>
      <li><strong>${signIn}</strong> signs you in.</li>
      <li><strong>Google</strong>, when you search from the address bar or install an extension;
      <strong>push services</strong> and <strong>Tailscale</strong>, if you turn them on; and the
      websites you visit, as with any browser.</li>
    </ul>

    <h2>Cookies and storage on your device</h2>
    <div class="table-wrap"><table>
      <tr><th>Cookie</th><th>What for</th><th>Kept</th></tr>
      <tr><td><code>__Host-bouncer_session</code></td><td>Keeps you signed in</td><td>30 days</td></tr>
      <tr><td><code>__Host-bouncer_state_…</code></td><td>A sign-in in progress</td><td>10 minutes</td></tr>
      <tr><td><code>browsish_access</code></td><td>Lets this device use a share link</td><td>1 hour</td></tr>
      <tr><td><code>browsish_grant</code></td><td>Renews that access</td><td>Until unused for 30 days</td></tr>
    </table></div>
    <p>Browsish also remembers a few settings in your browser's local storage, such as whether
    the tab sidebar is open and the name you use in shared tabs.</p>

    <h2>Your choices</h2>
    <p>You can reset your browser at any time. To get a copy of what Browsish keeps about you, or
    to have all of it deleted, your account included, email ${mail}. Requests are answered within
    30 days.</p>

    <h2>Changes</h2>
    <p>When this policy changes, this page changes, and the date at the top says when.</p>`,
  });
  response.headers.set("Cache-Control", "public, max-age=300");
  return response;
}
