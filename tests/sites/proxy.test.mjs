// Unit tests for the hermetic site record-and-replay proxy.
// Run offline: node --test tests/sites/proxy.test.mjs
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import {
  isBeaconRequest,
  normalizeUrl,
  parseMediaRange,
  ReplayMatcher,
  resolveCaptureDir,
  semanticPostKey,
  startSiteProxy,
} from "./proxy.mjs";

test("normalizeUrl strips volatile YouTube and tracking params while preserving identity", () => {
  const a = "https://rr3---sn-abc.googlevideo.com/videoplayback?id=vid1&itag=244&range=0-65535&rn=1&rbuf=0&cpn=AAA&expire=111";
  const b = "https://rr3---sn-abc.googlevideo.com/videoplayback?itag=244&id=vid1&range=0-65535&rn=9&rbuf=4200&cpn=BBB&expire=999";
  assert.equal(normalizeUrl(a), normalizeUrl(b));
  assert.notEqual(
    normalizeUrl("https://www.youtube.com/watch?v=abc&pp=123"),
    normalizeUrl("https://www.youtube.com/watch?v=xyz&pp=123"),
  );
});

test("semanticPostKey matches Innertube/GraphQL JSON requests regardless of client nonces", () => {
  const bodyA = Buffer.from(JSON.stringify({ context: { client: { utcOffsetMinutes: -300 }, request: { nonce: "a" } }, videoId: "dQw4w9WgXcQ" }));
  const bodyB = Buffer.from(JSON.stringify({ context: { client: { utcOffsetMinutes: 0 }, request: { nonce: "b" } }, videoId: "dQw4w9WgXcQ" }));
  assert.equal(semanticPostKey("/youtubei/v1/player", bodyA), semanticPostKey("/youtubei/v1/player", bodyB));
  assert.notEqual(
    semanticPostKey("/youtubei/v1/player", bodyA),
    semanticPostKey("/youtubei/v1/player", Buffer.from(JSON.stringify({ videoId: "other" }))),
  );
});

test("ReplayMatcher reconstructs sub-ranges from recorded media segments across CDN edge hosts", () => {
  const payload = Buffer.alloc(1000, 0);
  for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
  const entries = [
    {
      method: "GET",
      url: "https://rr1---sn-foo.googlevideo.com/videoplayback?id=vid1&itag=244&range=0-999&rn=1",
      normalizedUrl: normalizeUrl("https://rr1---sn-foo.googlevideo.com/videoplayback?id=vid1&itag=244&range=0-999&rn=1"),
      range: "",
      postKey: "",
      status: 200,
      headers: { "content-type": "video/webm" },
      bodySha256: "seg0",
      bodyBytes: payload.length,
    },
  ];
  const matcher = new ReplayMatcher(entries, (sha) => (sha === "seg0" ? payload : Buffer.alloc(0)));
  // Different edge host AND sub-range query
  const hit = matcher.match(
    "GET",
    "https://rr5---sn-bar.googlevideo.com/videoplayback?id=vid1&itag=244&range=100-199&rn=7&rbuf=500",
    {},
    Buffer.alloc(0),
  );
  assert.ok(hit);
  assert.equal(hit.tier, "range-slice");
  assert.equal(hit.body.length, 100);
  assert.deepEqual(hit.body, payload.subarray(100, 200));
  assert.ok(isBeaconRequest("https://www.youtube.com/api/stats/qoe?cpn=123"));
  assert.ok(parseMediaRange("https://cdn.example/video.mp4", "bytes=0-1023"));
});

test("startSiteProxy records HTTP exchanges and replays them offline after origin stops", async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "browsish-site-proxy-"));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const origin = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/api/item") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true, id: u.searchParams.get("id") }));
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<h1>captured</h1>");
  });
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  const originPort = origin.address().port;

  const archiveDir = path.join(tmpDir, "demo");
  const recorder = await startSiteProxy({ mode: "record", dir: archiveDir, startUrl: `http://127.0.0.1:${originPort}/` });
  const getViaProxy = (proxyPort, targetUrl) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: proxyPort, path: targetUrl, method: "GET" }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.end();
    });

  const r1 = await getViaProxy(recorder.port, `http://127.0.0.1:${originPort}/`);
  const r2 = await getViaProxy(recorder.port, `http://127.0.0.1:${originPort}/api/item?id=42&cb=111`);
  assert.equal(r1.body, "<h1>captured</h1>");
  assert.equal(JSON.parse(r2.body).id, "42");
  await recorder.stop();

  // Shut down the origin completely, then replay offline with a different cachebuster param.
  origin.close();
  origin.closeAllConnections();

  const replayer = await startSiteProxy({ mode: "replay", dir: archiveDir });
  t.after(() => replayer.stop());
  const rep1 = await getViaProxy(replayer.port, `http://127.0.0.1:${originPort}/`);
  const rep2 = await getViaProxy(replayer.port, `http://127.0.0.1:${originPort}/api/item?id=42&cb=999999`);
  const rep3 = await getViaProxy(replayer.port, "http://www.youtube.com/api/stats/playback?cpn=abc");
  assert.equal(rep1.status, 200);
  assert.equal(rep1.body, "<h1>captured</h1>");
  assert.equal(rep2.status, 200);
  assert.equal(JSON.parse(rep2.body).id, "42");
  assert.equal(rep3.status, 204);
  assert.equal(replayer.stats.misses.length, 0);
});

test("resolveCaptureDir rejects path traversal, dots, slashes, and reserved _ca", () => {
  const root = path.resolve("/tmp/fake-captures");
  for (const bad of ["..", ".", "../repo", "a/b", "a\\b", "_ca", ".hidden", "", "foo/.."]) {
    assert.throws(() => resolveCaptureDir(bad, root), `expected "${bad}" to be rejected`);
  }
  assert.equal(resolveCaptureDir("youtube", root), path.join(root, "youtube"));
  assert.equal(resolveCaptureDir("cnn-2026.v1_a", root), path.join(root, "cnn-2026.v1_a"));
});

test("site-capture CLI rejects '..' without deleting the working directory", async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "browsish-site-cap-guard-"));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const sentinel = path.join(tmpDir, "keep-me.txt");
  await fsp.writeFile(sentinel, "intact");

  let failed = false;
  try {
    execFileSync(
      process.execPath,
      [path.resolve("scripts/site-capture.mjs"), "record", "..", "https://example.com/"],
      { cwd: tmpDir, stdio: "pipe" },
    );
  } catch (err) {
    failed = err.status !== 0;
  }
  assert.ok(failed, "CLI must reject '..' capture name");
  assert.equal(await fsp.readFile(sentinel, "utf8"), "intact");
});

test("ReplayMatcher handles open-ended ranges, contiguous stitching, and missing prefixes without corruption", () => {
  const seg0 = Buffer.alloc(1000);
  const seg1 = Buffer.alloc(1000);
  for (let i = 0; i < 1000; i++) {
    seg0[i] = i & 0xff;
    seg1[i] = (i + 1000) & 0xff;
  }
  const makeEntry = (start, end, sha, total) => ({
    method: "GET",
    url: "https://cdn.example/video.mp4",
    normalizedUrl: normalizeUrl("https://cdn.example/video.mp4"),
    range: `bytes=${start}-${end}`,
    postKey: "",
    status: 206,
    headers: {
      "content-type": "video/mp4",
      "content-range": `bytes ${start}-${end}/${total}`,
    },
    bodySha256: sha,
    bodyBytes: end - start + 1,
  });
  const bodies = new Map([["s0", seg0], ["s1", seg1]]);
  const matcher = new ReplayMatcher(
    [makeEntry(0, 999, "s0", 2000), makeEntry(1000, 1999, "s1", 2000)],
    (sha) => bodies.get(sha),
  );

  // Open-ended range starting inside the second segment must NOT pick seg0 (0-999)
  const open = matcher.match("GET", "https://cdn.example/video.mp4", { range: "bytes=1500-" }, Buffer.alloc(0));
  assert.ok(open);
  assert.equal(open.status, 206);
  assert.equal(open.body.length, 500);
  assert.equal(open.headers["content-range"], "bytes 1500-1999/2000");
  assert.deepEqual(open.body, seg1.subarray(500, 1000));

  // Cross-segment range stitches contiguous bytes cleanly
  const stitched = matcher.match("GET", "https://cdn.example/video.mp4", { range: "bytes=500-1499" }, Buffer.alloc(0));
  assert.ok(stitched);
  assert.equal(stitched.body.length, 1000);
  assert.equal(stitched.headers["content-range"], "bytes 500-1499/2000");
  assert.deepEqual(stitched.body, Buffer.concat([seg0.subarray(500, 1000), seg1.subarray(0, 500)]));

  // Missing prefix (only 1000-1999 recorded, request 900-1099) must miss, never mislabel bytes 1000-1099 as 900-999
  const onlySecond = new ReplayMatcher([makeEntry(1000, 1999, "s1", 2000)], (sha) => bodies.get(sha));
  const missingPrefix = onlySecond.match("GET", "https://cdn.example/video.mp4", { range: "bytes=900-1099" }, Buffer.alloc(0));
  assert.equal(missingPrefix, null);

  // Gap between recorded segments (0-999 and 1500-1999): Range header stops at gap (honest 500-999), never bridges
  const gapped = new ReplayMatcher(
    [makeEntry(0, 999, "s0", 2000), makeEntry(1500, 1999, "s1", 2000)],
    (sha) => (sha === "s0" ? seg0 : seg1.subarray(500, 1000)),
  );
  const partialAtGap = gapped.match("GET", "https://cdn.example/video.mp4", { range: "bytes=500-1799" }, Buffer.alloc(0));
  assert.ok(partialAtGap);
  assert.equal(partialAtGap.headers["content-range"], "bytes 500-999/2000");
  assert.equal(partialAtGap.body.length, 500);
});
