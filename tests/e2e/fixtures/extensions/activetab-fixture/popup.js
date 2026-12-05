const out = document.getElementById("result");
document.getElementById("version").textContent = `Fixture v${chrome.runtime.getManifest().version}`;
console.log("fixture popup opened");

chrome.storage.local.get("note").then(({ note }) => {
  document.getElementById("note").value = note ?? "";
});

async function send(type) {
  const reply = await chrome.runtime.sendMessage({ type });
  out.textContent = reply.ok ? `${type}: ok${reply.title ? ` (${reply.title})` : ""}` : `${type}: ${reply.error}`;
  return reply;
}

document.getElementById("inject").addEventListener("click", () => send("inject"));
document.getElementById("notify").addEventListener("click", () => send("notify"));
document.getElementById("offscreen").addEventListener("click", () => send("offscreen"));
document.getElementById("save").addEventListener("click", async () => {
  await chrome.storage.local.set({ note: document.getElementById("note").value });
  out.textContent = "saved";
});
document.getElementById("request-history").addEventListener("click", async () => {
  const granted = await chrome.permissions.request({ permissions: ["history"] });
  out.textContent = `history permission: ${granted ? "granted" : "denied"}`;
});
document.getElementById("close").addEventListener("click", () => window.close());
