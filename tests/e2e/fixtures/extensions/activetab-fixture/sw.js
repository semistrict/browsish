// Service worker of the Browsish activeTab fixture extension.

const VERSION = chrome.runtime.getManifest().version;
console.log(`fixture service worker started v${VERSION}`);

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({ id: "fixture-page", title: "Fixture: mark page", contexts: ["page", "link"] });
  chrome.contextMenus.create({ id: "fixture-action", title: "Fixture: action item", contexts: ["action"] });
});

// Injects into a tab; only succeeds once the user granted activeTab (action click,
// keyboard shortcut, or context menu item).
async function markTab(tabId, marker) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (m) => {
      document.body.dataset.fixtureMarker = m;
      return document.title;
    },
    args: [marker],
  });
  return result;
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  console.log(`context menu clicked ${info.menuItemId}`);
  await chrome.storage.local.set({ lastMenu: { id: info.menuItemId, pageUrl: info.pageUrl, linkUrl: info.linkUrl ?? null } });
  if (tab?.id !== undefined && info.menuItemId === "fixture-page") {
    await markTab(tab.id, "context-menu");
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  console.log(`command ${command}`);
  await chrome.storage.local.set({ lastCommand: command });
});

chrome.notifications.onClicked.addListener(async (id) => {
  console.log(`notification clicked ${id}`);
  await chrome.storage.local.set({ notificationClicked: id });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    switch (msg.type) {
      case "inject": {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        const title = await markTab(tab.id, "popup");
        await chrome.action.setBadgeText({ text: "OK", tabId: tab.id });
        await chrome.action.setBadgeBackgroundColor({ color: "#00aa00", tabId: tab.id });
        return { ok: true, title };
      }
      case "notify":
        await chrome.notifications.create("fixture-note", {
          type: "basic",
          iconUrl: "icon.png",
          title: "Fixture notification",
          message: "Hello from the fixture",
        });
        return { ok: true };
      case "offscreen":
        await chrome.offscreen.createDocument({
          url: "offscreen.html",
          reasons: ["DOM_PARSER"],
          justification: "Browsish offscreen surface test",
        });
        return { ok: true };
      case "throw":
        setTimeout(() => {
          throw new Error("fixture boom");
        }, 0);
        return { ok: true };
      default:
        return { ok: false, error: `unknown message ${msg.type}` };
    }
  })().then(sendResponse, (err) => sendResponse({ ok: false, error: String(err?.message ?? err) }));
  return true;
});
