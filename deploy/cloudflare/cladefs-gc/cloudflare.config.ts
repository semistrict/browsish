import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();

// browsish's cladefs collector (src/index.ts): every 6 hours, each cell of the profile volumes'
// cladefs bucket (`cladefs/` of browsish's R2 bucket) is collected through the queue.
export default defineConfig({
  ...(accountId ? { accountId } : {}),
  worker: {
    name: "browsish-cladefs-gc",
    entrypoint,
    compatibilityDate: "2026-12-01",
    compatibilityFlags: ["nodejs_compat"],
    limits: { cpuMs: 300_000 },
    triggers: [
      triggers.scheduled({ schedule: "0 */6 * * *" }),
      triggers.queue({
        name: "browsish-cladefs-gc-cells",
        maxBatchSize: 1,
        maxConcurrency: 16,
        maxRetries: 3,
      }),
    ],
    env: {
      BUCKET: bindings.r2({ name: "browsish-profile-migrations" }),
      CLADEFS_PREFIX: bindings.text("cladefs/"),
      GC_QUEUE: bindings.queue({ name: "browsish-cladefs-gc-cells" }),
      GC_TOKEN: bindings.secret(),
      LEASE_MS: bindings.text("600000"),
    },
    observability: { enabled: true, logs: { enabled: true } },
  },
});
