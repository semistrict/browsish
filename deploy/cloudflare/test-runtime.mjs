import assert from "node:assert/strict";
import test from "node:test";
import {
  checkRuntimeClient,
  importAction,
  parseImportOutput,
  parseStoredJob,
  parseStoredRecord,
  RUNTIME_IMPORT_ATTEMPTS,
  RUNTIME_IMPORT_STALE_MS,
  RUNTIME_RETRY_AFTER_MS,
  runtimeBootEnv,
  runtimeRecordKey,
  runtimeStatusOf,
} from "./src/runtime.ts";

test("warm-up requires the browser page and its actual viewer script", async () => {
  const html = '<script type="module" src="./assets/main-abc.js"></script><canvas></canvas>';
  const js = (body) => new Response(body, { headers: { "content-type": "text/javascript" } });
  const probe = (asset) => checkRuntimeClient(async (path) => {
    if (path === "/") return new Response(html);
    assert.equal(path, "/assets/main-abc.js");
    return asset;
  });
  await assert.rejects(checkRuntimeClient(async () => new Response(null, { status: 404 })), /page.*404/);
  await assert.rejects(probe(new Response(null, { status: 404 })), /script.*404/);
  await assert.rejects(probe(new Response(html)), /script.*unavailable/);
  await assert.rejects(probe(js("")), /empty/);
  await probe(js("startViewer()"));
});

const IMAGE = "registry.cloudflare.com/acct/browsish-container-browsish:abc";
const record = {
  imageRef: IMAGE,
  cell: "3/dgqx4g0000",
  version: "2f006cdbe8c6bcdc",
  importedAt: 1000,
  importMs: 90_000,
  warmups: [
    { healthzMs: 9000, timing: "daemon=300ms fork=900ms mount=300ms" },
    { healthzMs: 5000, timing: null },
  ],
};

test("parseImportOutput reads the version browsish-runtime import made", () => {
  assert.deepEqual(parseImportOutput("noise\nmade 3/dgqx4g0000 2f006cdbe8c6bcdc\n"), {
    cell: "3/dgqx4g0000",
    version: "2f006cdbe8c6bcdc",
  });
  assert.throws(() => parseImportOutput("made 3/dgqx4g0000\n"), /printed no version/);
  assert.throws(() => parseImportOutput("made ../x 2f00\n"), /printed no version/);
});

test("runtimeBootEnv names the version for the boot image", () => {
  assert.deepEqual(runtimeBootEnv(record), {
    BROWSISH_RUNTIME_CELL: "3/dgqx4g0000",
    BROWSISH_RUNTIME_VERSION: "2f006cdbe8c6bcdc",
  });
});

test("runtimeRecordKey is per image, outside cladefs's prefix", async () => {
  const key = await runtimeRecordKey(IMAGE);
  assert.match(key, /^runtimes\/[0-9a-f]{64}\.json$/);
  assert.equal(key, await runtimeRecordKey(IMAGE));
  assert.notEqual(key, await runtimeRecordKey(`${IMAGE}2`));
});

test("a stored record counts for its own image only", () => {
  assert.deepEqual(parseStoredRecord(JSON.stringify(record), IMAGE), record);
  assert.equal(parseStoredRecord(JSON.stringify(record), `${IMAGE}2`), null);
  assert.equal(parseStoredRecord(JSON.stringify({ ...record, cell: "x" }), IMAGE), null);
  assert.equal(parseStoredRecord("not json", IMAGE), null);
  assert.equal(parseStoredRecord(null, IMAGE), null);
});

test("importAction starts an import only when none is under way or worth waiting for", () => {
  const now = 10 * RUNTIME_RETRY_AFTER_MS;
  const job = (over) => ({ imageRef: IMAGE, state: "importing", startedAt: now, attempts: 0, ...over });
  assert.equal(importAction(null, IMAGE, now), "start");
  assert.equal(importAction(job({ imageRef: "older" }), IMAGE, now), "start");
  assert.equal(importAction(job({}), IMAGE, now + 1000), "wait");
  assert.equal(importAction(job({}), IMAGE, now + RUNTIME_IMPORT_STALE_MS), "start");
  assert.equal(importAction(job({ state: "failed", attempts: 1, finishedAt: now }), IMAGE, now), "wait");
  const gaveUp = job({ state: "failed", attempts: RUNTIME_IMPORT_ATTEMPTS, finishedAt: now });
  assert.equal(importAction(gaveUp, IMAGE, now + 1000), "wait");
  assert.equal(importAction(gaveUp, IMAGE, now + RUNTIME_RETRY_AFTER_MS), "start");
});

test("runtimeStatusOf answers without cells or errors", () => {
  assert.deepEqual(runtimeStatusOf(record, null), {
    state: "ready",
    importedAt: 1000,
    importMs: 90_000,
    warmupsMs: [9000, 5000],
  });
  const failed = { imageRef: IMAGE, state: "failed", startedAt: 1, attempts: RUNTIME_IMPORT_ATTEMPTS, finishedAt: 5, error: "secret detail" };
  assert.deepEqual(runtimeStatusOf(null, failed), { state: "failed", attempts: RUNTIME_IMPORT_ATTEMPTS, finishedAt: 5 });
  assert.deepEqual(runtimeStatusOf(null, { ...failed, attempts: 1 }), { state: "importing", startedAt: 1, attempts: 1 });
});

test("parseStoredJob refuses anything but a job", () => {
  const job = { imageRef: IMAGE, state: "importing", startedAt: 1, attempts: 0 };
  assert.deepEqual(parseStoredJob(JSON.stringify(job)), job);
  assert.equal(parseStoredJob(JSON.stringify({ ...job, state: "done" })), null);
  assert.equal(parseStoredJob("{"), null);
});
