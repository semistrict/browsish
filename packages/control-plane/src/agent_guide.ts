// What a capability link answers a client that is not a web browser (curl, a script, an agent's
// fetch tool) loading its page: instead of the web app, a plain-text guide to using the browser
// from code, and to keeping access once the link's opening window has passed: its device grant is
// a refresh token (see device_grants.ts), which the guide explains.

import type { AccessMode } from "./capability_link.ts";
import {
  ACCESS_COOKIE,
  ACCESS_TOKEN_PARAM,
  ACCESS_TTL_SEC,
  type DeviceTokens,
  GRANT_IDLE_TTL_SEC,
  REFRESH_GRACE_SEC,
  TOKEN_PATH,
} from "./device_grants.ts";

/**
 * Whether a request is a web browser loading the page. Every current browser marks a page load
 * `Sec-Fetch-Mode: navigate`; curl, scripts and agents' fetch tools send no such header.
 */
export function isBrowserNavigation(headers: Headers): boolean {
  return headers.get("sec-fetch-mode") === "navigate";
}

/**
 * Whether a request is a chat app's or search engine's link-preview fetcher. Links get pasted into
 * chats within their opening window, so these must never become devices of the link (they show,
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
  /** The site a tab link is locked to, if it is. */
  site: string | null;
  /** When the link stops opening on new devices (Unix seconds). */
  opensUntil: number;
  /** Credentials this request made for the client. */
  tokens: DeviceTokens | null;
  /** The client is a device of the link (it came with live credentials, or got `tokens`). */
  isDevice: boolean;
}

const iso = (sec: number) => new Date(sec * 1000).toISOString();
const days = (sec: number) => Math.round(sec / 86400);
const linkBase = (origin: string, token: string) => `${origin}/i/${token}/`;
const tokenPath = TOKEN_PATH.slice(1);

/** The command that trades a saved device grant for fresh credentials. */
function refreshCommand(base: string): string {
  return `curl -fsS -X POST --data-urlencode "refresh_token=$BROWSISH_GRANT" "${base}${tokenPath}"`;
}

/** How a client keeps being a device of the link: what to save, and how to refresh. */
function keepAccess(link: AgentGuide): string {
  const base = linkBase(link.origin, link.token);
  const intro = !link.isDevice
    ? `This link opens on a new device only until ${iso(link.opensUntil)}. Making this client a device of
the link failed just now, so it got no credentials: fetch the link again to get them.

    BROWSISH_LINK=${base}`
    : link.tokens
    ? `This link opens on a new device only until ${iso(link.opensUntil)}. Fetching it made this client
a device of the link, with two credentials. Save them now somewhere private and lasting (a
secrets file or the environment, not a transcript), and never share them:

    BROWSISH_LINK=${base}
    BROWSISH_GRANT=${link.tokens.grant}
    BROWSISH_ACCESS=${link.tokens.access}

(This response also set them as the \`${ACCESS_COOKIE}\` and \`browsish_grant\` cookies, for clients with
a cookie jar.)`
    : `This client is a device of the link already: its request carried a live access token. Below,
BROWSISH_LINK is the link, and BROWSISH_GRANT and BROWSISH_ACCESS are the credentials the client
saved when it first fetched the link or last refreshed.`;

  return `## Keep access: a device grant is a refresh token

${intro}

- BROWSISH_ACCESS, the access token, goes with every request under the link: as the
  \`${ACCESS_COOKIE}\` cookie, or as \`?${ACCESS_TOKEN_PARAM}=\` from clients that cannot set cookies (CDP and
  other WebSocket clients). It lasts ${ACCESS_TTL_SEC / 60} minutes; a connection opened with it stays open after that.
- BROWSISH_GRANT, the device grant, is a refresh token: trade it at \`${tokenPath}\` for a new access
  token and a new device grant. Each grant works once, so save the new one in place of the old
  every time. A replaced grant presented again after ${REFRESH_GRACE_SEC} seconds revokes this device for good, so
  never let two processes refresh from one saved grant. A grant unused for ${days(GRANT_IDLE_TTL_SEC)} days expires, and
  the device loses the link: refresh at least that often to keep it.

To refresh, saving the new grant straight away:

    tokens=$(${refreshCommand("${BROWSISH_LINK}")}) &&
    BROWSISH_GRANT=$(jq -r .refresh_token <<<"$tokens") &&   # persist it now: the old grant is spent
    BROWSISH_ACCESS=$(jq -r .access_token <<<"$tokens")

which answers

    {"access_token": "a1...", "expires_in": ${ACCESS_TTL_SEC}, "refresh_token": "g1...", "refresh_token_expires_in": ${GRANT_IDLE_TTL_SEC}}

With a cookie jar, \`curl -b jar -c jar -X POST "\${BROWSISH_LINK}${tokenPath}"\` refreshes the cookies in
the jar instead (and the answer leaves the tokens out). A 401 means this device has lost the link
(its grant expired or was revoked): ask whoever shared it for a new link. A 429 means too many
links or tokens the server does not know came from your address: check what you copied, and wait
a minute.
`;
}

const withAccess = `-b "${ACCESS_COOKIE}=$BROWSISH_ACCESS"`;

/** The guide for a client that opened `link` in time (or is its device already), as Markdown. */
export function renderAgentGuide(link: AgentGuide): string {
  const base = linkBase(link.origin, link.token);
  const wsBase = base.replace(/^http/, "ws");
  const what = link.tab
    ? `one tab of a remote Chromium browser (${link.mode === "rw" ? "view and use" : "view only"})`
    : `the remote Chromium browser "${link.instanceId}" (${link.mode === "rw" ? "read/write" : "read-only"})`;

  const header = `# browsish: ${what}

You loaded a browsish link without a web browser, so here is how to use it from code. To see it,
open the link in a web browser.
`;

  if (link.tab) {
    const use = link.mode === "rw" ? ", and can be used and navigated only there (going back is always allowed)" : "";
    const lock = link.site
      ? `\nIt is locked to ${link.site}: the tab shows only while it is on a page of ${link.site}${use}.\n`
      : "";
    return `${header}
This link shares a single tab, to watch${link.mode === "rw" ? " and use" : ""} in a web browser. It offers no API and no
DevTools (CDP) access, and it stops working when the tab closes.
${lock}
${keepAccess(link)}`;
  }

  if (link.mode === "r") {
    return `${header}
This link is read-only: it shows the browser but does not control it. Controlling it (CDP,
opening tabs) needs a read/write link. You can list its open tabs and read comments/markup:

    curl ${withAccess} "\${BROWSISH_LINK}api/tabs"
    curl ${withAccess} "\${BROWSISH_LINK}api/collab"

${keepAccess(link)}`;
  }

  const cdpUrl = `${wsBase}api/cdp?${ACCESS_TOKEN_PARAM}=`;
  const thisCdpUrl = link.tokens
    ? `
With the access token this response made (until ${iso(link.tokens.accessExpiresAt)}), that is

    ${cdpUrl}${encodeURIComponent(link.tokens.access)}
`
    : "";

  return `${header}
${keepAccess(link)}
## Wake the browser

It goes to sleep after 30 minutes without use (10 with nobody connected), and its connections
then close with code 4011. Waking it returns once it is ready:

    curl -X POST ${withAccess} "\${BROWSISH_LINK}_browsish/boot"

## Drive it over CDP (Chrome DevTools Protocol)

The active tab's CDP endpoint is a WebSocket, which takes the access token in its URL:

    ${cdpUrl}$BROWSISH_ACCESS
${thisCdpUrl}
With [agent-browser](https://github.com/vercel-labs/agent-browser):

    agent-browser connect "${cdpUrl}$BROWSISH_ACCESS"
    agent-browser open https://example.com
    agent-browser snapshot

Refresh first if the access token is near its end: it must be live when the connection opens.
Each tab also has its own endpoint, \`api/tabs/<tab_id>/cdp\`; add \`?${ACCESS_TOKEN_PARAM}=\` to it the same way.
CDP needs an open tab: open one first if \`api/tabs\` lists none.
Password managers (\`"vault": true\` in \`api/tabs\`) are closed to agents: ask the person using the browser to fill in a login.

## HTTP API

    curl ${withAccess} "\${BROWSISH_LINK}api/tabs"                      # list tabs
    curl ${withAccess} -H 'Content-Type: application/json' \\
         -d '{"url":"https://example.com"}' "\${BROWSISH_LINK}api/tabs"                      # open a tab
    curl ${withAccess} -X DELETE "\${BROWSISH_LINK}api/tabs/<tab_id>"   # close a tab
    curl ${withAccess} "\${BROWSISH_LINK}api/collab"                    # comments, markup, dimensions & DOM underneath
    curl ${withAccess} "\${BROWSISH_LINK}api/tabs/<tab_id>/elements?x=420&y=310" # DOM elements at document (x, y)
    curl ${withAccess} -H 'Content-Type: application/json' \\
         -d '{"type":"reply_mark","markId":1,"text":"Fixed!"}' "\${BROWSISH_LINK}api/tabs/<tab_id>/collab/action"

The rest of the API (extensions, prompts, downloads, screenshots) is described at
https://github.com/semistrict/browsish/blob/main/docs/EXTENSIONS.md#http-api

If you act for this browser's owner, the MCP server at ${link.origin}/mcp offers the same browser
with Playwright tools after an OAuth sign-in.
`;
}

/** What a link answers a client that is not a web browser when it does not open for it. */
export function renderExpiredLinkText(params: {
  origin: string;
  token: string;
  ttlMinutes: number;
}): string {
  const base = linkBase(params.origin, params.token);
  return `# browsish: this link does not open here

A browsish link opens on a new device only within ${params.ttlMinutes} minutes of being made. After that it
opens only on its devices: the clients that fetched it in time and kept refreshing the device
grant (a refresh token) they got. This request carried no live access token or device grant for it.

If you saved this link's device grant, trade it for fresh credentials:

    ${refreshCommand(base)}

A 401 from that means the device has lost the link: its grant went unused for ${days(GRANT_IDLE_TTL_SEC)} days, or it
was revoked because a replaced grant was presented again. Ask whoever shared the link for a new
one, fetch it within ${params.ttlMinutes} minutes, and keep refreshing the device grant it gives you.
`;
}
