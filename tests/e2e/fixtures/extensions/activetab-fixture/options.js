const box = document.getElementById("enabled");
chrome.storage.local.get("featureEnabled").then(({ featureEnabled }) => {
  box.checked = Boolean(featureEnabled);
});
box.addEventListener("change", () => chrome.storage.local.set({ featureEnabled: box.checked }));
