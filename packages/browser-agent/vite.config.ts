import { resolve } from "node:path";
import { defineConfig } from "vite";
import { pageRuntimeViteConfig } from "./build/page-runtime-vite.ts";

/** `pnpm build`: the prebuilt `dist/page-runtime.js` exported as `@loopin/browser-agent/page-runtime.js`. */
export default defineConfig(
  pageRuntimeViteConfig({ outDir: resolve(import.meta.dirname, "dist"), emptyOutDir: true, tabSharing: "chosen" }),
);
