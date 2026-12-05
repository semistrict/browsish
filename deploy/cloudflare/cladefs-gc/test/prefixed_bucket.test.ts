import assert from "node:assert/strict";
import { test } from "node:test";
import { prefixedBucket } from "../src/prefixed_bucket.ts";

type Stored = { key: string; etag: string; size: number; uploaded: Date };

/** The subset of an R2 bucket the view calls, over a Map, recording every key it is asked for. */
function fakeBucket(keys: string[]) {
  const objects = new Map<string, Stored>();
  const asked: string[] = [];
  for (const key of keys) objects.set(key, { key, etag: `e-${key}`, size: 1, uploaded: new Date(0) });
  const bucket = {
    async head(key: string) {
      asked.push(key);
      return objects.get(key) ?? null;
    },
    async get(key: string) {
      asked.push(key);
      const obj = objects.get(key);
      return obj ? { ...obj, text: async () => `body of ${obj.key}` } : null;
    },
    async put(key: string) {
      asked.push(key);
      const obj = { key, etag: `e-${key}`, size: 0, uploaded: new Date(0) };
      objects.set(key, obj);
      return obj;
    },
    async delete(k: string | string[]) {
      for (const key of Array.isArray(k) ? k : [k]) {
        asked.push(key);
        objects.delete(key);
      }
    },
    async list(options: { prefix?: string; delimiter?: string }) {
      const prefix = options.prefix ?? "";
      const matching = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      if (!options.delimiter) {
        return { objects: matching.map((k) => objects.get(k)!), delimitedPrefixes: [], truncated: false };
      }
      const prefixes = new Set<string>();
      const direct: Stored[] = [];
      for (const k of matching) {
        const rest = k.slice(prefix.length);
        const cut = rest.indexOf(options.delimiter);
        if (cut >= 0) prefixes.add(prefix + rest.slice(0, cut + 1));
        else direct.push(objects.get(k)!);
      }
      return { objects: direct, delimitedPrefixes: [...prefixes], truncated: false };
    },
  };
  return { bucket: bucket as unknown as R2Bucket, objects, asked };
}

const KEYS = [
  "cladefs/registry",
  "cladefs/1/7/head",
  "cladefs/1/7/seg-1",
  "cladefs/1/8/head",
  "profiles/demo/1.tar.gz",
  "recordings/x.mp4",
];

test("lists only the prefix, its keys without it", async () => {
  const { bucket } = fakeBucket(KEYS);
  const view = prefixedBucket(bucket, "cladefs/");
  const all = await view.list({});
  assert.deepEqual(all.objects.map((o) => o.key), ["1/7/head", "1/7/seg-1", "1/8/head", "registry"]);
  const cells = await view.list({ prefix: "1/", delimiter: "/" });
  assert.deepEqual(cells.delimitedPrefixes, ["1/7/", "1/8/"]);
  assert.deepEqual(cells.objects.map((o) => o.key), []);
});

test("reads, writes and deletes under the prefix alone", async () => {
  const { bucket, objects, asked } = fakeBucket(KEYS);
  const view = prefixedBucket(bucket, "cladefs/");
  const head = await view.head("1/7/head");
  assert.equal(head?.key, "1/7/head");
  assert.equal(head?.etag, "e-cladefs/1/7/head");
  const got = await view.get("1/7/seg-1");
  assert.equal(got?.key, "1/7/seg-1");
  assert.equal(await (got as unknown as { text(): Promise<string> }).text(), "body of cladefs/1/7/seg-1");
  assert.equal(await view.head("profiles/demo/1.tar.gz"), null);
  const put = await view.put("1/9/head", new Uint8Array(0));
  assert.equal(put?.key, "1/9/head");
  await view.delete(["1/7/seg-1", "1/8/head"]);
  await view.delete("registry");
  assert.ok(asked.every((k) => k.startsWith("cladefs/")), `asked outside the prefix: ${asked}`);
  assert.deepEqual([...objects.keys()].sort(), [
    "cladefs/1/7/head",
    "cladefs/1/9/head",
    "profiles/demo/1.tar.gz",
    "recordings/x.mp4",
  ]);
});

test("refuses a prefix that is not a directory", () => {
  const { bucket } = fakeBucket([]);
  assert.throws(() => prefixedBucket(bucket, "cladefs"), /must end with/);
  assert.throws(() => prefixedBucket(bucket, "/cladefs/"), /must end with/);
});

test("fails loudly on a key R2 returns outside the prefix", async () => {
  const { bucket } = fakeBucket([]);
  const rogue = {
    ...bucket,
    head: async () => ({ key: "profiles/x", etag: "e", size: 1, uploaded: new Date(0) }),
  } as unknown as R2Bucket;
  await assert.rejects(prefixedBucket(rogue, "cladefs/").head("x"), /outside cladefs\//);
});
