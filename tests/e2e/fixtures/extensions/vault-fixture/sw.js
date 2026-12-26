chrome.storage.local.set({ secret: "vault-fixture-secret" });
chrome.commands.onCommand.addListener((command) => chrome.storage.local.set({ command }));
