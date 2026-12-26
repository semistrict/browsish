import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");

test("index.html uses a single unified #browsish-chrome-menu for desktop and mobile", () => {
  const html = readFileSync(path.join(root, "client/index.html"), "utf8");

  assert.match(html, /id="browsish-chrome-menu-backdrop"/);
  assert.match(html, /id="browsish-chrome-menu"[^>]*data-unified-menu="1"/);
  assert.match(html, /id="m-btn-menu"[^>]*aria-haspopup="menu"/);

  // Every desktop menu item plus mobile parity items live inside the unified menu.
  for (const id of [
    "status-pill",
    "browsish-chrome-menu-cloud",
    "btn-menu-reload",
    "btn-find-in-page",
    "btn-menu-people",
    "btn-menu-markup",
    "btn-menu-chat",
    "btn-extensions",
    "btn-vault",
    "btn-inbox",
    "btn-fit-device",
    "btn-chrome-settings",
    "btn-devtools",
    "btn-hud",
    "net-select",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `expected #${id} in index.html`);
  }

  // Read-only viewers must still be able to open the browser menu (status, Share read, HUD, Sign out).
  assert.doesNotMatch(html, /body\.browsish-readonly\s+#btn-menu(?![-\w])/);

  // Mobile media query styles #browsish-chrome-menu as a bottom sheet above #mobile-bar.
  assert.match(html, /#browsish-chrome-menu-backdrop\.open\s*\{/);
  assert.match(html, /bottom:\s*calc\(var\(--mobile-bar-height\)\s*\+\s*8px\)/);
});

test("chrome_ui.ts wires #m-btn-menu to the unified menu and syncs update-available dots", () => {
  const src = readFileSync(path.join(root, "client/src/chrome_ui.ts"), "utf8");

  assert.match(src, /this\.mobileMenuBtn\?\.addEventListener\("click",\s*\(e\)\s*=>\s*\{\s*e\.stopPropagation\(\);\s*toggleChromeMenu\("mobile"\);/s);
  assert.match(src, /new CustomEvent\("browsish:chrome-menu-opened"/);
  assert.match(src, /window\.addEventListener\("browsish:update-available"/);
  assert.match(src, /const showDot = this\.unreadCount > 0 \|\| this\.updateAvailable;/);
});

test("Control plane injects valid JS for unified menu with PWA update/sleep/sign-in parity", () => {
  const workerSrc = readFileSync(path.join(root, "packages/control-plane/src/client_snippet.ts"), "utf8");

  // Duplicated mobile drawer cloud card hack is gone.
  assert.doesNotMatch(workerSrc, /mountMobileDrawerCloudCard/);
  assert.doesNotMatch(workerSrc, /browsish-mobile-cloud-card/);

  // Worker checks for updates on unified menu open and both desktop/mobile triggers.
  assert.match(workerSrc, /window\.addEventListener\("browsish:chrome-menu-opened"/);
  assert.match(workerSrc, /for \(const triggerId of \["btn-menu", "m-btn-menu"\]\)/);

  // Device-grant / iOS PWA whole-browser viewers get Update, Sleep, and Sign in.
  assert.match(workerSrc, /CFG\.basePath \+ "_browsish\/update"/);
  assert.match(workerSrc, /CFG\.basePath \+ "_browsish\/sleep"/);
  assert.match(workerSrc, /btnSignIn\.textContent = menuCloudSlot \? "Sign in" : "sign in"/);

  // Extract the injected script template body and verify it compiles as valid JS.
  const startMarker = "return `<script>\n(() => {";
  const endMarker = "})();\n</script>`;";
  const startIdx = workerSrc.indexOf(startMarker);
  assert.ok(startIdx !== -1, "could not find buildInjectedClientSnippet start");
  const endIdx = workerSrc.indexOf(endMarker, startIdx);
  assert.ok(endIdx !== -1, "could not find buildInjectedClientSnippet end");

  let scriptBody = workerSrc
    .slice(startIdx + "return `<script>\n".length, endIdx + "})();".length)
    .replace(/\$\{cfgJson\}/g, "{}")
    .replace(/\$\{JSON\.stringify\(MACOS_DOWNLOAD_URL\)\}/g, '"https://example.com/app.dmg"')
    .replace(/\\`/g, "`")
    .replace(/\\\$/g, "$");

  // Compiling with new Function validates JS syntax completely.
  assert.doesNotThrow(() => new Function(scriptBody), "injected client script must be valid JS");
});
