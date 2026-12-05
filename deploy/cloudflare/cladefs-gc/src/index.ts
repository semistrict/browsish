// browsish's cladefs collector: deletes what no cell of the profile volumes' cladefs bucket still
// needs (superseded segments and checkpoints, deleted cells), as cladefs's own cladefs-gc Worker
// does. The collector is vendored from the cladefs release whose cladefsd the container runs
// (vendor/RELEASE, scripts/update-cladefs.sh), so it reads the bucket layout that cladefsd writes.
//
// A cron trigger enqueues one message per cell; the queue collects each cell in an invocation of
// its own. The HTTP API (cladefs's workers/cladefs-gc README) is behind a bearer token.

import {
  collectBatch,
  handle,
  jsonResponse,
  sweep,
  type CellMessage,
  type CollectorEnv,
} from "../vendor/collector.ts";
import { prefixedBucket } from "./prefixed_bucket.ts";

interface Env {
  /** The whole R2 bucket; the collector sees only its `CLADEFS_PREFIX`. */
  BUCKET: R2Bucket;
  /** The cladefs bucket's prefix in `BUCKET`, ending in "/" (browsish's CLADEFS_BUCKET_URL path). */
  CLADEFS_PREFIX: string;
  GC_QUEUE: Queue<CellMessage>;
  LEASE_MS?: string;
  GC_TOKEN?: string;
}

// One view per binding, so the collector's per-bucket state (its R2 clock) lasts the isolate.
const views = new WeakMap<R2Bucket, R2Bucket>();

function collectorEnv(env: Env): CollectorEnv {
  let view = views.get(env.BUCKET);
  if (!view) {
    view = prefixedBucket(env.BUCKET, env.CLADEFS_PREFIX);
    views.set(env.BUCKET, view);
  }
  return { BUCKET: view, GC_QUEUE: env.GC_QUEUE, LEASE_MS: env.LEASE_MS };
}

function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

function authorized(request: Request, env: Env): boolean {
  const header = request.headers.get("authorization");
  return Boolean(
    env.GC_TOKEN &&
      header?.startsWith("Bearer ") &&
      constantTimeEqual(header.slice("Bearer ".length), env.GC_TOKEN),
  );
}

export default {
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await sweep(collectorEnv(env));
  },

  async queue(batch: MessageBatch<CellMessage>, env: Env): Promise<void> {
    await collectBatch(batch, collectorEnv(env));
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "GET" && new URL(request.url).pathname === "/healthz") {
      return jsonResponse({ ok: true, worker: "browsish-cladefs-gc" });
    }
    if (!authorized(request, env)) {
      return jsonResponse({ error: "unauthorized" }, 401);
    }
    return handle(request, collectorEnv(env));
  },
} satisfies ExportedHandler<Env, CellMessage>;
