import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, type Plugin } from "vite-plus";

const ksRoot = resolve(import.meta.dirname, "../../kitesurf");
const ksPkg = (...parts: string[]) => resolve(ksRoot, "packages", ...parts);

// Load Kitesurf's raw text assets (*.glue.js, *.dat) as default-exported strings,
// matching Wrangler's `type: "Text"` module rule without requiring Wrangler.
function kitesurfTextModules(): Plugin {
  const isTextAsset = (id: string) =>
    id.endsWith(".glue.js") || id.endsWith(".dat");
  return {
    name: "kitesurf-text-modules",
    enforce: "pre",
    load(id) {
      const clean = id.split("?", 1)[0];
      if (!isTextAsset(clean)) return null;
      const text = readFileSync(clean, "utf8");
      return `export default ${JSON.stringify(text)};`;
    },
  };
}

// Resolve third-party npm packages imported by ../../kitesurf/packages/* from
// deploy/cloudflare/node_modules so shipping works with a single `npm ci`.
function resolveKitesurfDeps(): Plugin {
  const localImporter = resolve(import.meta.dirname, "src/index.ts");
  return {
    name: "resolve-kitesurf-deps",
    async resolveId(source, importer) {
      if (
        !importer ||
        !importer.startsWith(ksRoot) ||
        source.startsWith(".") ||
        source.startsWith("/") ||
        source.startsWith("\0") ||
        source.startsWith("cloudflare:") ||
        source.startsWith("node:") ||
        source.startsWith("@kitesurf/") ||
        source === "kitesurf-core"
      ) {
        return null;
      }
      return this.resolve(source, localImporter, { skipSelf: true });
    },
  };
}

export default defineConfig({
  publicDir: "public",
  server: {
    // Kitesurf fetches bundled fonts from env.FONT_ASSETS using https://kitesurf.invalid/fonts/...
    allowedHosts: ["kitesurf.invalid"],
  },
  plugins: [kitesurfTextModules(), resolveKitesurfDeps(), cloudflare()],
  resolve: {
    alias: [
      { find: "@kitesurf/engine/embed", replacement: ksPkg("engine/src/embed.ts") },
      { find: "@kitesurf/engine", replacement: ksPkg("engine/src/index.ts") },
      { find: /^@kitesurf\/jsrpc-types\/(.+)$/, replacement: ksPkg("jsrpc-types/src/$1.ts") },
      { find: /^@kitesurf\/page-script\/(.+)$/, replacement: ksPkg("page-script/src/$1.ts") },
      { find: "@kitesurf/page-script", replacement: ksPkg("page-script/dist/index.js") },
      { find: /^@kitesurf\/dom-shim\/(.+)$/, replacement: ksPkg("dom-shim/src/$1.ts") },
      { find: "@kitesurf/dom-shim", replacement: ksPkg("dom-shim/dist/index.js") },
      { find: "@kitesurf/worker-script", replacement: ksPkg("worker-script/dist/index.js") },
      { find: /^@kitesurf\/script-gate\/(.+)$/, replacement: ksPkg("script-gate/src/$1.ts") },
      { find: "@kitesurf/script-gate", replacement: ksPkg("script-gate/src/index.ts") },
      { find: "kitesurf-core", replacement: ksPkg("core/pkg/kitesurf_core.js") },
    ],
  },
});
