import { resolve } from "node:path";
import { defineConfig } from "vite";

const web = resolve(import.meta.dirname, "web");

/**
 * The internal pages the app serves from `loopin://app/` (Contents/Resources/web): the hidden
 * agent page and the popover page, built into `web/dist` for scripts/bundle.sh to copy.
 */
export default defineConfig({
  root: web,
  base: "./",
  publicDir: false,
  build: {
    outDir: resolve(web, "dist"),
    emptyOutDir: true,
    // WKWebView on macOS 15+.
    target: "safari18",
    sourcemap: true,
    // Keep assets (the brand icon) as files rather than data URLs.
    assetsInlineLimit: 0,
    rollupOptions: {
      input: {
        agent: resolve(web, "agent.html"),
        popup: resolve(web, "popup.html"),
      },
    },
  },
});
