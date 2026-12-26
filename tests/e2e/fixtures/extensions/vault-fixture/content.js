// The inline menu a password manager shows beside a login field.
if (location.search === "?menu") {
  const frame = document.createElement("iframe");
  frame.src = chrome.runtime.getURL("vault.html");
  document.body.append(frame);
}
// What the extension itself can tell the page, for the test to see the shortcut arrive.
chrome.storage.onChanged.addListener(({ command }) => {
  if (command) document.body.dataset.vaultCommand = command.newValue;
});
