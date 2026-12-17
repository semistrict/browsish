import { resolve } from "node:path";
import { pageRuntimeViteConfig } from "@loopin/browser-agent/vite";
import { defineConfig } from "vite";

export default defineConfig(pageRuntimeViteConfig({ outDir: resolve(import.meta.dirname, "dist"), tabSharing: "chosen" }));
