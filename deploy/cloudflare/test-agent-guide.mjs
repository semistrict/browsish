import assert from "node:assert/strict";
import test from "node:test";
import {
  isBrowserNavigation,
  isLinkPreviewBot,
  renderAgentGuide,
  renderExpiredLinkText,
  renderLinkPreview,
} from "@browsish/control-plane/agent_guide";

const LINK = {
  origin: "https://browsish.test",
  token: "head.payload.sig",
  instanceId: "u-0123456789-browser",
  mode: "rw",
  tab: null,
  site: null,
  opensUntil: 1_800_000_600,
  tokens: {
    access: "a1.Acc3ss",
    accessExpiresAt: 1_800_003_600,
    grant: "g1.Gr4nt",
    grantExpiresAt: 1_802_592_000,
  },
  isDevice: true,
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
  assert.match(guide, /BROWSISH_GRANT=g1\.Gr4nt/);
  assert.match(guide, /BROWSISH_ACCESS=a1\.Acc3ss/);
  assert.match(guide, new RegExp(`until ${new Date(LINK.opensUntil * 1000).toISOString()}`));
  assert.match(guide, /agent-browser connect "wss:\/\/browsish\.test\/i\/head\.payload\.sig\/api\/cdp\?access_token=\$BROWSISH_ACCESS"/);
  assert.match(guide, /wss:\/\/browsish\.test\/i\/head\.payload\.sig\/api\/cdp\?access_token=a1\.Acc3ss/);
  assert.match(guide, /-b "browsish_access=\$BROWSISH_ACCESS"/);
  assert.match(guide, /_browsish\/boot/);
  assert.match(guide, /api\/tabs/);
  assert.match(guide, /https:\/\/browsish\.test\/mcp/);
});

test("the guide explains the device grant as a refresh token", () => {
  const guide = renderAgentGuide(LINK);
  assert.match(guide, /refresh token/);
  assert.match(guide, /curl -fsS -X POST --data-urlencode "refresh_token=\$BROWSISH_GRANT" "\$\{BROWSISH_LINK\}token"/);
  assert.match(guide, /Each grant works once/);
  assert.match(guide, /revokes this device/);
  assert.match(guide, /unused for 30 days expires/);
  assert.match(guide, /lasts 60 minutes/);
  // A client that came with live credentials gets the guide without new values to save.
  const again = renderAgentGuide({ ...LINK, tokens: null });
  assert.doesNotMatch(again, /a1\.Acc3ss|g1\.Gr4nt/);
  assert.match(again, /a device of the link already/);
  assert.match(again, /access_token=\$BROWSISH_ACCESS/);
  // A client that should have become a device but did not (storage trouble) is told so.
  const failed = renderAgentGuide({ ...LINK, tokens: null, isDevice: false });
  assert.match(failed, /got no credentials: fetch the link again/);
  assert.doesNotMatch(failed, /a device of the link already/);
});

test("read-only and tab links offer no control, but still say how to keep access", () => {
  const readOnly = renderAgentGuide({ ...LINK, mode: "r" });
  assert.doesNotMatch(readOnly, /api\/cdp/);
  assert.match(readOnly, /read-only/);
  assert.match(readOnly, /BROWSISH_GRANT=g1\.Gr4nt/);

  const tab = renderAgentGuide({ ...LINK, tab: "00000189abcdef01.7" });
  assert.doesNotMatch(tab, /api\/cdp|api\/tabs|_browsish\/boot/);
  assert.match(tab, /single tab/);
  assert.match(tab, /BROWSISH_GRANT=g1\.Gr4nt/);
  assert.doesNotMatch(tab, /locked to/);

  const locked = renderAgentGuide({ ...LINK, tab: "00000189abcdef01.7", site: "github.com" });
  assert.match(locked, /locked to github\.com: the tab shows only while it is on a page of github\.com, and can be used/);
  assert.doesNotMatch(renderAgentGuide({ ...LINK, mode: "r", tab: "00000189abcdef01.7", site: "github.com" }), /can be used/);
});

test("a link that does not open tells an agent why, and how to refresh a saved grant", () => {
  const text = renderExpiredLinkText({ origin: LINK.origin, token: LINK.token, ttlMinutes: 10 });
  assert.match(text, /does not open/);
  assert.match(text, /10 minutes/);
  assert.match(text, /"https:\/\/browsish\.test\/i\/head\.payload\.sig\/token"/);
  assert.match(text, /refresh token/);
});
