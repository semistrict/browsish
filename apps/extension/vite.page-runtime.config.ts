import { resolve } from "node:path";
import { pageRuntimeViteConfig } from "@loopin/browser-agent/vite";
import { defineConfig } from "vite";

const outDir = resolve(import.meta.dirname, process.env.LOOPIN_EXT_OUT_DIR || "dist");
const tabSharing = process.env.LOOPIN_EXT_TAB_SHARING === "everyTab" ? "everyTab" : "chosen";

export default defineConfig(pageRuntimeViteConfig({ outDir, tabSharing }));
