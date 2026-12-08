import assert from "node:assert/strict";
import test from "node:test";
import {
  isBrowserNavigation,
  isLinkPreviewBot,
  renderAgentGuide,
  renderExpiredLinkText,
  renderLinkPreview,
} from "./src/agent_guide.ts";

const LINK = {
  origin: "https://browsish.test",
  token: "head.payload.sig",
  instanceId: "u-0123456789-browser",
  mode: "rw",
  tab: null,
  grant: "Gr4nt_value-123",
  opensUntil: 1_800_000_600,
};

test("only a browser's page load counts as a browser", () => {
  assert.equal(isBrowserNavigation(new Headers({ "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" })), true);
  assert.equal(isBrowserNavigation(new Headers({ accept: "*/*", "user-agent": "curl/8.7.1" })), false);
  // Node's and Workers' fetch mark their requests cors, agents' fetch tools send nothing.
  assert.equal(isBrowserNavigation(new Headers({ "sec-fetch-mode": "cors" })), false);
  assert.equal(isBrowserNavigation(new Headers({ accept: "text/html", "user-agent": "Mozilla/5.0 Claude-User" })), false);
});

test("chat apps' link previews are recognised, agents are not", () => {
  for (const ua of [
    "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
    "facebookexternalhit/1.1 Facebot Twitterbot/1.0",
    "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
    "WhatsApp/2.23.20.0",
    "TelegramBot (like TwitterBot)",
  ]) {
    assert.equal(isLinkPreviewBot(ua), true, ua);
  }
  for (const ua of ["curl/8.7.1", "Mozilla/5.0 (compatible; Claude-User/1.0)", "python-requests/2.32", null]) {
    assert.equal(isLinkPreviewBot(ua), false, String(ua));
  }
  assert.doesNotMatch(renderLinkPreview(), /grant/i);
});

test("a read/write link tells an agent what to save and how to drive it over CDP", () => {
  const guide = renderAgentGuide(LINK);
  assert.match(guide, /BROWSISH_LINK=https:\/\/browsish\.test\/i\/head\.payload\.sig\//);
  assert.match(guide, /BROWSISH_GRANT=Gr4nt_value-123/);
  assert.match(guide, new RegExp(`until ${new Date(LINK.opensUntil * 1000).toISOString()}`));
  assert.match(
    guide,
    /agent-browser connect "wss:\/\/browsish\.test\/i\/head\.payload\.sig\/api\/cdp\?device_grant=Gr4nt_value-123"/,
  );
  assert.match(guide, /_browsish\/boot/);
  assert.match(guide, /api\/tabs/);
  assert.match(guide, /https:\/\/browsish\.test\/mcp/);
});

test("read-only and tab links offer no control, but still say how to keep access", () => {
  const readOnly = renderAgentGuide({ ...LINK, mode: "r" });
  assert.doesNotMatch(readOnly, /api\/cdp/);
  assert.match(readOnly, /read-only/);
  assert.match(readOnly, /BROWSISH_GRANT=Gr4nt_value-123/);

  const tab = renderAgentGuide({ ...LINK, tab: "00000189abcdef01.7" });
  assert.doesNotMatch(tab, /api\/cdp|api\/tabs|_browsish\/boot/);
  assert.match(tab, /single tab/);
  assert.match(tab, /BROWSISH_GRANT=Gr4nt_value-123/);
});

test("an expired link tells an agent why, and how to keep the next one", () => {
  const text = renderExpiredLinkText(10);
  assert.match(text, /expired/);
  assert.match(text, /10 minutes/);
  assert.match(text, /browsish_grant/);
});
