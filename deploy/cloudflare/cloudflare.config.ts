import {
  bindings,
  defineConfig,
  defineContainer,
  defineWorker,
  exports,
} from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const browsishContainer = defineContainer({
  name: "browsish-container",
  schedulingPolicy: "durable-object",
  observability: {
    enabled: true,
    logs: { enabled: true },
  },
  images: {
    browsish: {
      dockerfile: "./Dockerfile",
      buildContext: ".",
    },
  },
});

const customDomain = process.env.BROWSISH_DOMAIN?.trim();
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();

const worker = defineWorker({
  name: "browsish",
  entrypoint,
  compatibilityDate: "2026-12-01",
  ...(customDomain ? { domains: [customDomain] } : {}),
  observability: {
    enabled: true,
    logs: { enabled: true },
  },
  exports: {
    BrowsishContainer: exports.durableObject({
      storage: "sqlite",
      container: browsishContainer,
    }),
  },
  env: {
    BROWSISH: bindings.durableObject({
      worker: "browsish",
      exportName: "BrowsishContainer",
    }),
    PROFILE_MIGRATIONS: bindings.r2({
      name: "browsish-profile-migrations",
    }),
    SHARED_SECRET: bindings.secret(),
  },
});

export default defineConfig({
  ...(accountId ? { accountId } : {}),
  worker,
  containers: [browsishContainer],
});
