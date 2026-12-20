import { resolve } from "node:path";
import { pageRuntimeViteConfig } from "@loopin/browser-agent/vite";
import { defineConfig } from "vite";

/**
 * `page-runtime.js` next to chrome.html and popup.html, injected into browsing tabs by Node.
 * Every tab in the Loopin browser is shared, so the overlay has no Stop button.
 */
export default defineConfig(
  pageRuntimeViteConfig({
    outDir: resolve(import.meta.dirname, "dist"),
    tabSharing: "everyTab",
    nativeEvaluation: true,
  }),
);
