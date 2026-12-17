import { generateOriginKeyPair } from "@bouncer/client";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: {
        configPath: "./wrangler.jsonc",
      },
      miniflare: {
        // Throwaway per-run origin key; production reads the BOUNCER_ORIGIN_SEED Worker secret.
        bindings: { BOUNCER_ORIGIN_SEED: (await generateOriginKeyPair()).seed },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
  },
});
