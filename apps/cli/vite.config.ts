import { builtinModules } from "node:module";
import { resolve } from "node:path";
import { defineConfig, type UserConfig } from "vite";

const nodeBuiltins = [...builtinModules, ...builtinModules.map((m) => `node:${m}`)];

/**
 * The `loopin` executable (src/bin.ts) as one self-contained ES module with all JS dependencies
 * bundled in (zero runtime dependencies, so the published CLI works without needing the
 * private workspace packages or the `@bouncer` custom registry).
 *
 * - `pnpm build`: `dist/cli.js`, the npm `bin` (`loopin`) with a node shebang.
 * - `pnpm build:sea` (scripts/build-sea.sh): `dist-sea/loopin.mjs`, the source of the standalone
 *   binary Loopin.app ships.
 */
export function cliBuildConfig(target: "npm" | "sea"): UserConfig {
  const sea = target === "sea";
  return {
    build: {
      outDir: sea ? "dist-sea" : "dist",
      emptyOutDir: true,
      target: "node22",
      sourcemap: false,
      lib: {
        entry: resolve(import.meta.dirname, "src/bin.ts"),
        formats: ["es"],
        fileName: () => (sea ? "loopin.mjs" : "cli.js"),
      },
      rollupOptions: {
        external: nodeBuiltins,
        output: sea ? {} : { banner: "#!/usr/bin/env node" },
      },
    },
  };
}

export default defineConfig(cliBuildConfig("npm"));
