chrome.storage.local.get("note").then(({ note }) => {
  document.getElementById("note").textContent = `note: ${note ?? ""}`;
});
