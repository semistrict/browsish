import { resolve } from "node:path";
import { defineConfig } from "vite";

// The Browsish build has no pages: the Browsish client draws its panel (scripts/build-browsish.mjs).
const embeddedBrowsish = process.env.VITE_LOOPIN_EMBEDDED_BROWSISH === "1";
const outDir = process.env.LOOPIN_EXT_OUT_DIR || "dist";

export default defineConfig({
  base: "./",
  publicDir: "public",
  build: {
    outDir,
    emptyOutDir: true,
    target: "chrome120",
    sourcemap: true,
    rollupOptions: {
      input: {
        offscreen: resolve(import.meta.dirname, "offscreen.html"),
        sandbox: resolve(import.meta.dirname, "sandbox.html"),
        ...(embeddedBrowsish
          ? {}
          : {
              popup: resolve(import.meta.dirname, "popup.html"),
              handoff: resolve(import.meta.dirname, "handoff.html"),
            }),
        background: resolve(import.meta.dirname, "src/background.ts"),
      },
      output: {
        entryFileNames: (chunkInfo) => {
          if (chunkInfo.name === "background") {
            return "background.js";
          }
          return "assets/[name]-[hash].js";
        },
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
});
