// What a capability link answers a client that is not a web browser (curl, a script, an agent's
// fetch tool) loading its page: instead of the web app, a plain-text guide to using the browser
// from code, and to what it must save to keep access once the link's opening window has passed.

import type { AccessMode } from "./capability_link.ts";
import { DEVICE_GRANT_PARAM } from "./capability_link.ts";

/**
 * Whether a request is a web browser loading the page. Every current browser marks a page load
 * `Sec-Fetch-Mode: navigate`; curl, scripts and agents' fetch tools send no such header.
 */
export function isBrowserNavigation(headers: Headers): boolean {
  return headers.get("sec-fetch-mode") === "navigate";
}

/**
 * Whether a request is a chat app's or search engine's link-preview fetcher. Links get pasted into
 * chats within their opening window, so these must never be handed the device grant (they show,
 * cache and index what they fetch); they get renderLinkPreview instead.
 */
export function isLinkPreviewBot(userAgent: string | null): boolean {
  return /slackbot|slack-imgproxy|twitterbot|facebookexternalhit|facebot|discordbot|whatsapp|telegrambot|linkedinbot|skypeuripreview|microsoftpreview|teamsbot|embedly|iframely|redditbot|mastodon|bluesky|pinterest|googlebot|bingbot|applebot|duckduckbot|yandex/i.test(
    userAgent ?? "",
  );
}

/** A preview card for link-preview fetchers: no grant, no browser. */
export function renderLinkPreview(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex, nofollow">
<meta property="og:title" content="browsish browser link">
<meta property="og:description" content="A shared remote browser. Open the link to view it.">
<title>browsish browser link</title>
</head>
<body>A shared remote browser. Open the link to view it.</body>
</html>
`;
}

export interface AgentGuide {
  origin: string;
  token: string;
  instanceId: string;
  mode: AccessMode;
  /** The one tab a tab link shows; null for the whole browser. */
  tab: string | null;
  /** The link's device grant (capability_link.ts deviceGrant). */
  grant: string;
  /** When the link stops opening without its grant (Unix seconds). */
  opensUntil: number;
}

/** The guide for a client that opened `link` in time (or holds its grant), as Markdown. */
export function renderAgentGuide(link: AgentGuide): string {
  const base = `${link.origin}/i/${link.token}/`;
  const wsBase = base.replace(/^http/, "ws");
  const grantQuery = `${DEVICE_GRANT_PARAM}=${encodeURIComponent(link.grant)}`;
  const what = link.tab
    ? `one tab of a remote Chromium browser (${link.mode === "rw" ? "view and use" : "view only"})`
    : `the remote Chromium browser "${link.instanceId}" (${link.mode === "rw" ? "read/write" : "read-only"})`;

  const keepAccess = `## Keep access: save these two values now

This link opens on a new device only until ${new Date(link.opensUntil * 1000).toISOString()}. Fetching it
just gave you a device grant that never expires. Store both values somewhere private and lasting
(an environment variable, a secrets file); together they are full access, so never share them:

    BROWSISH_LINK=${base}
    BROWSISH_GRANT=${link.grant}

Send the grant with every request under the link, either as a cookie:

    curl -b "browsish_grant=$BROWSISH_GRANT" "\${BROWSISH_LINK}..."

or, from clients that cannot set cookies (CDP and other WebSocket clients), as a query parameter:

    "\${BROWSISH_LINK}...?${DEVICE_GRANT_PARAM}=$BROWSISH_GRANT"

(\`curl -c jar -b jar\` keeps it on its own: this response also set it as the \`browsish_grant\` cookie.)
`;

  const header = `# browsish: ${what}

You loaded a browsish link without a web browser, so here is how to use it from code. To see it,
open the link in a web browser.
`;

  if (link.tab) {
    return `${header}
This link shares a single tab, to watch${link.mode === "rw" ? " and use" : ""} in a web browser. It offers no API and no
DevTools (CDP) access, and it stops working when the tab closes.

${keepAccess}`;
  }

  if (link.mode === "r") {
    return `${header}
This link is read-only: it shows the browser but does not control it. Controlling it (CDP,
opening tabs) needs a read/write link. You can list its open tabs:

    curl -b "browsish_grant=$BROWSISH_GRANT" "\${BROWSISH_LINK}api/tabs"

${keepAccess}`;
  }

  return `${header}
${keepAccess}
## Wake the browser

It goes to sleep after 30 minutes without use (10 with nobody connected), and its connections
then close with code 4011. Waking it returns once it is ready:

    curl -X POST -b "browsish_grant=$BROWSISH_GRANT" "\${BROWSISH_LINK}_browsish/boot"

## Drive it over CDP (Chrome DevTools Protocol)

The active tab's CDP endpoint (a WebSocket):

    ${wsBase}api/cdp?${grantQuery}

With [agent-browser](https://github.com/vercel-labs/agent-browser):

    agent-browser connect "${wsBase}api/cdp?${grantQuery}"
    agent-browser open https://example.com
    agent-browser snapshot

Each tab also has its own endpoint, \`api/tabs/<tab_id>/cdp\`; add \`?${DEVICE_GRANT_PARAM}=\` to it the same way.
CDP needs an open tab: open one first if \`api/tabs\` lists none.

## HTTP API

    curl -b "browsish_grant=$BROWSISH_GRANT" "\${BROWSISH_LINK}api/tabs"                      # list tabs
    curl -b "browsish_grant=$BROWSISH_GRANT" -H 'Content-Type: application/json' \\
         -d '{"url":"https://example.com"}' "\${BROWSISH_LINK}api/tabs"                      # open a tab
    curl -b "browsish_grant=$BROWSISH_GRANT" -X DELETE "\${BROWSISH_LINK}api/tabs/<tab_id>"   # close a tab

The rest of the API (extensions, prompts, downloads, screenshots) is described at
https://github.com/semistrict/browsish/blob/main/docs/EXTENSIONS.md#http-api

If you act for this browser's owner, the MCP server at ${link.origin}/mcp offers the same browser
with Playwright tools after an OAuth sign-in.
`;
}

/** What an expired link answers a client that is not a web browser. */
export function renderExpiredLinkText(ttlMinutes: number): string {
  return `# browsish: this link has expired

A browsish link opens on a new device only within ${ttlMinutes} minutes of being made, and keeps working
on the devices that opened it in time: they send its device grant (the \`browsish_grant\` cookie, or
\`?${DEVICE_GRANT_PARAM}=\`). This request carried none. Ask whoever shared the link for a new one, and
save the grant the first fetch of it returns.
`;
}
