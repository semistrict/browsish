import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  root: resolve(import.meta.dirname, "web"),
  base: "./",
  build: {
    outDir: resolve(import.meta.dirname, "dist"),
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    rollupOptions: {
      input: {
        chrome: resolve(import.meta.dirname, "web/chrome.html"),
        popup: resolve(import.meta.dirname, "web/popup.html"),
      },
    },
  },
});
