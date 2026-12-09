import {
  bindings,
  defineConfig,
  defineContainer,
  defineWorker,
  exports,
} from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// A Worker + container that checks a hosted Cloudflare container for browsish's profile volume
// (src/index.ts: GET / for the environment, GET /roundtrip for a volume across two containers),
// times booting browsish's runtime from a cladefs version (GET /runtime/import, /runtime/boot)
// and times container starts against image size (GET /start). Not part of browsish's runtime.
const browsishImageRef = process.env.PROBE_BROWSISH_IMAGE_REF?.trim();

const probeContainer = defineContainer({
  name: "browsish-cladefs-probe",
  schedulingPolicy: "durable-object",
  images: {
    // The build context is deploy/cloudflare, for container/browsish-volume.
    probe: { dockerfile: "./Dockerfile", buildContext: ".." },
    // For timing container starts against image size (GET /start): a minimal image, and
    // browsish's own when PROBE_BROWSISH_IMAGE_REF names it.
    tiny: { dockerfile: "./Dockerfile.tiny", buildContext: "." },
    ...(browsishImageRef ? { browsish: { reference: browsishImageRef } } : {}),
  },
});

const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
if (!accountId) throw new Error("CLOUDFLARE_ACCOUNT_ID is required (R2's S3 endpoint)");

export default defineConfig({
  accountId,
  worker: defineWorker({
    name: "browsish-cladefs-probe",
    entrypoint,
    compatibilityDate: "2026-12-01",
    exports: {
      CladefsProbe: exports.durableObject({
        storage: "sqlite",
        container: probeContainer,
      }),
    },
    env: {
      PROBE: bindings.durableObject({
        worker: "browsish-cladefs-probe",
        exportName: "CladefsProbe",
      }),
      PROBE_TOKEN: bindings.secret(),
      // browsish's cladefs bucket, under a tenant of the probe's own (src/index.ts), so that
      // browsish's collector (cladefs-gc) collects what the probe leaves too.
      CLADEFS_BUCKET_URL: bindings.text("s3://browsish-profile-migrations/cladefs"),
      CLADEFS_S3_ENDPOINT: bindings.text(`https://${accountId}.r2.cloudflarestorage.com`),
      CLADEFS_AWS_ACCESS_KEY_ID: bindings.secret(),
      CLADEFS_AWS_SECRET_ACCESS_KEY: bindings.secret(),
      CLADEFS_MASTER_KEY: bindings.secret(),
    },
  }),
  containers: [probeContainer],
});
