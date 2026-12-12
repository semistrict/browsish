import { DEFAULT_BOUNCER_ISSUER } from "@bouncer/client";
import {
  bindings,
  defineConfig,
  defineContainer,
  defineWorker,
  exports,
} from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const skipContainers = process.env.BROWSISH_SKIP_CONTAINERS === "1";
const allowPrivateNetwork = process.env.KITESURF_ALLOW_PRIVATE_NETWORK === "1";
const imageRef = process.env.BROWSISH_IMAGE_REF?.trim();

const browsishContainer = defineContainer({
  name: "browsish-container",
  schedulingPolicy: "durable-object",
  observability: {
    enabled: true,
    logs: { enabled: true },
  },
  images: {
    browsish: imageRef
      ? { reference: imageRef }
      : {
          dockerfile: "./Dockerfile",
          buildContext: ".",
        },
    // Boots browsish's full image ("browsish") as a cladefs version instead of pulling it, once
    // the runtime importer has imported it (src/runtime.ts).
    boot: {
      dockerfile: "./Dockerfile.boot",
      buildContext: ".",
    },
  },
});

const customDomain = process.env.BROWSISH_DOMAIN?.trim();
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
const bouncerIssuer = process.env.BOUNCER_ISSUER?.trim() || DEFAULT_BOUNCER_ISSUER;
const bouncerWaitlist = process.env.BOUNCER_WAITLIST?.trim() || "false";
const bouncerWaitlistMode =
  process.env.BOUNCER_WAITLIST_MODE?.trim() || "bouncer";
const bouncerAdmins = process.env.BOUNCER_ADMINS?.trim() || "";
const newUserLimitMinutes = process.env.BROWSISH_NEW_USER_LIMIT_MINUTES?.trim() || "10";
const handoffCorsOrigins = process.env.HANDOFF_CORS_ORIGINS?.trim() || "";
const privacyOperator = process.env.PRIVACY_OPERATOR?.trim() || "";
const privacyEmail = process.env.PRIVACY_EMAIL?.trim() || "";
const privacyForwardTo = process.env.PRIVACY_FORWARD_TO?.trim() || "";

// One R2 bucket holds both recordings and the cladefs bucket of profile volumes (`cladefs/`),
// which the container reaches over R2's S3 API.
const profileBucket = "browsish-profile-migrations";
const cladefsS3Endpoint = accountId ? `https://${accountId}.r2.cloudflarestorage.com` : "";

const worker = defineWorker({
  name: "browsish",
  entrypoint,
  compatibilityDate: "2026-12-01",
  ...(allowPrivateNetwork ? {} : { compatibilityFlags: ["global_fetch_strictly_public"] }),
  ...(customDomain ? { domains: [customDomain] } : {}),
  assets: {
    runWorkerFirst: true,
  },
  limits: {
    cpuMs: 300000,
  },
  observability: {
    enabled: true,
    logs: { enabled: true },
  },
  exports: {
    BrowsishContainer: exports.durableObject({
      storage: "sqlite",
      ...(skipContainers ? {} : { container: browsishContainer }),
    }),
    BrowsishKitesurf: exports.durableObject({
      storage: "sqlite",
    }),
    BrowsishUser: exports.durableObject({
      storage: "sqlite",
    }),
    BrowsishLinks: exports.durableObject({
      storage: "sqlite",
    }),
  },
  env: {
    BROWSISH: bindings.durableObject({
      worker: "browsish",
      exportName: "BrowsishContainer",
    }),
    BROWSISH_DO: bindings.durableObject({
      worker: "browsish",
      exportName: "BrowsishKitesurf",
    }),
    LOADER: bindings.workerLoader(),
    FONT_ASSETS: bindings.assets(),
    ...(allowPrivateNetwork ? { KITESURF_ALLOW_PRIVATE_NETWORK: bindings.text("1") } : {}),
    BROWSISH_USERS: bindings.durableObject({
      worker: "browsish",
      exportName: "BrowsishUser",
    }),
    LINKS: bindings.durableObject({
      worker: "browsish",
      exportName: "BrowsishLinks",
    }),
    // Lookups of unknown short links and tokens per client address (src/lookup_guard.ts).
    LOOKUP_LIMITER: bindings.rateLimit({
      namespace: "7301",
      simple: { limit: 100, period: 60 },
    }),
    PROFILE_MIGRATIONS: bindings.r2({
      name: profileBucket,
    }),
    CLADEFS_BUCKET_URL: bindings.text(`s3://${profileBucket}/cladefs`),
    CLADEFS_S3_ENDPOINT: bindings.text(cladefsS3Endpoint),
    CLADEFS_AWS_ACCESS_KEY_ID: bindings.secret(),
    CLADEFS_AWS_SECRET_ACCESS_KEY: bindings.secret(),
    CLADEFS_MASTER_KEY: bindings.secret(),
    SHARED_SECRET: bindings.secret(),
    BOUNCER_ORIGIN_SEED: bindings.secret(),
    BOUNCER_ISSUER: bindings.text(bouncerIssuer),
    BOUNCER_WAITLIST: bindings.text(bouncerWaitlist),
    BOUNCER_WAITLIST_MODE: bindings.text(bouncerWaitlistMode),
    BOUNCER_ADMINS: bindings.text(bouncerAdmins),
    BROWSISH_NEW_USER_LIMIT_MINUTES: bindings.text(newUserLimitMinutes),
    ...(customDomain
      ? { BROWSISH_PUBLIC_ORIGIN: bindings.text(`https://${customDomain}`) }
      : {}),
    ...(handoffCorsOrigins
      ? { HANDOFF_CORS_ORIGINS: bindings.text(handoffCorsOrigins) }
      : {}),
    ...(privacyOperator ? { PRIVACY_OPERATOR: bindings.text(privacyOperator) } : {}),
    ...(privacyEmail ? { PRIVACY_EMAIL: bindings.text(privacyEmail) } : {}),
    ...(privacyForwardTo ? { PRIVACY_FORWARD_TO: bindings.text(privacyForwardTo) } : {}),
  },
});

export default defineConfig({
  ...(accountId ? { accountId } : {}),
  worker,
  containers: skipContainers ? [] : [browsishContainer],
});
