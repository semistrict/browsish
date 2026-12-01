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

const worker = defineWorker({
  name: "browsish",
  entrypoint,
  compatibilityDate: "2026-12-01",
  domains: ["browsish.semistrict.com"],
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
  accountId: "dd9cf48ce5d9bc2fcb6b14c4c4db16c7",
  worker,
  containers: [browsishContainer],
});
