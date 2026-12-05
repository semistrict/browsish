import {
  bindings,
  defineConfig,
  defineContainer,
  defineWorker,
  exports,
} from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// A Worker + container that checks a hosted Cloudflare container for browsish's profile volume
// (src/index.ts: GET / for the environment, GET /roundtrip for a volume across two containers).
// Not part of browsish's runtime.
const probeContainer = defineContainer({
  name: "browsish-cladefs-probe",
  schedulingPolicy: "durable-object",
  images: {
    // The build context is deploy/cloudflare, for container/browsish-volume.
    probe: { dockerfile: "./Dockerfile", buildContext: ".." },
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
