import { DEFAULT_BOUNCER_ISSUER } from "@bouncer/client";
import {
  bindings,
  defineConfig,
  defineContainer,
  defineWorker,
  exports,
} from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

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
  },
});

const customDomain = process.env.BROWSISH_DOMAIN?.trim();
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
const bouncerIssuer = process.env.BOUNCER_ISSUER?.trim() || DEFAULT_BOUNCER_ISSUER;
const bouncerWaitlist = process.env.BOUNCER_WAITLIST?.trim() || "true";
const bouncerWaitlistMode =
  process.env.BOUNCER_WAITLIST_MODE?.trim() || "bouncer";
const bouncerAdmins = process.env.BOUNCER_ADMINS?.trim() || "";
const bouncerAllowedDomains = process.env.BOUNCER_ALLOWED_DOMAINS?.trim() || "";
const newUserLimitMinutes = process.env.BROWSISH_NEW_USER_LIMIT_MINUTES?.trim() || "10";
// Instances whose profile moves onto a cladefs volume at their next start: IDs, or "*".
const profileVolumeInstances = process.env.BROWSISH_PROFILE_VOLUME_INSTANCES?.trim() || "";

// One R2 bucket holds both the legacy profile archives (`profiles/`) and the cladefs bucket of
// profile volumes (`cladefs/`), which the container reaches over R2's S3 API.
const profileBucket = "browsish-profile-migrations";
const cladefsS3Endpoint = accountId ? `https://${accountId}.r2.cloudflarestorage.com` : "";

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
    BrowsishUser: exports.durableObject({
      storage: "sqlite",
    }),
  },
  env: {
    BROWSISH: bindings.durableObject({
      worker: "browsish",
      exportName: "BrowsishContainer",
    }),
    BROWSISH_USERS: bindings.durableObject({
      worker: "browsish",
      exportName: "BrowsishUser",
    }),
    PROFILE_MIGRATIONS: bindings.r2({
      name: profileBucket,
    }),
    CLADEFS_BUCKET_URL: bindings.text(`s3://${profileBucket}/cladefs`),
    CLADEFS_S3_ENDPOINT: bindings.text(cladefsS3Endpoint),
    CLADEFS_AWS_ACCESS_KEY_ID: bindings.secret(),
    CLADEFS_AWS_SECRET_ACCESS_KEY: bindings.secret(),
    CLADEFS_MASTER_KEY: bindings.secret(),
    BROWSISH_PROFILE_VOLUME_INSTANCES: bindings.text(profileVolumeInstances),
    SHARED_SECRET: bindings.secret(),
    BOUNCER_ORIGIN_SEED: bindings.secret(),
    BOUNCER_ISSUER: bindings.text(bouncerIssuer),
    BOUNCER_WAITLIST: bindings.text(bouncerWaitlist),
    BOUNCER_WAITLIST_MODE: bindings.text(bouncerWaitlistMode),
    BOUNCER_ADMINS: bindings.text(bouncerAdmins),
    BOUNCER_ALLOWED_DOMAINS: bindings.text(bouncerAllowedDomains),
    BROWSISH_NEW_USER_LIMIT_MINUTES: bindings.text(newUserLimitMinutes),
  },
});

export default defineConfig({
  ...(accountId ? { accountId } : {}),
  worker,
  containers: [browsishContainer],
});
