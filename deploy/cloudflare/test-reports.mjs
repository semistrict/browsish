// Problem reports: ids, the hourly limit, the upload a viewer sends, storage and listing in R2,
// signed file links, and the admin-only MCP tools.

import assert from "node:assert/strict";
import test from "node:test";

import { signReportFileToken } from "@browsish/control-plane/auth";
import { handleMcpHttpRequest } from "@browsish/control-plane/mcp";
import { reportTools } from "@browsish/control-plane/mcp_reports";
import { readCapped, receiveReport } from "@browsish/control-plane/report_intake";
import { chromiumFrameFor, chromiumFrameJpeg, parseChromiumFrames } from "@browsish/control-plane/chromium_frames";
import { renderReportDetail } from "@browsish/control-plane/reports_admin";
import { REPORT_FILE_PATH, reportFileUrl, resolveReportFileLink } from "@browsish/control-plane/report_links";
import {
  admitReport,
  getReport,
  getReportFile,
  listReports,
  newReportId,
  parseFreezeId,
  parseReportMark,
  parseReportRef,
  parseReportUpload,
  replayMarkParams,
  REPORTS_PER_HOUR,
  reportReference,
  ReportUploadError,
  setReportStatus,
  storeReport,
} from "@browsish/control-plane/reports";

/** An in-memory R2 bucket with what reports use: put, get, list (prefix, startAfter, cursor). */
class FakeR2 {
  objects = new Map();
  async put(key, value, opts = {}) {
    const bytes =
      typeof value === "string"
        ? new TextEncoder().encode(value)
        : value instanceof Blob
          ? new Uint8Array(await value.arrayBuffer())
          : new Uint8Array(value);
    this.objects.set(key, { bytes, customMetadata: { ...(opts.customMetadata ?? {}) } });
  }
  async delete(key) {
    this.objects.delete(key);
  }
  async get(key) {
    const o = this.objects.get(key);
    if (!o) return null;
    const text = () => new TextDecoder().decode(o.bytes);
    return {
      size: o.bytes.length,
      customMetadata: o.customMetadata,
      body: o.bytes,
      text: async () => text(),
      json: async () => JSON.parse(text()),
      arrayBuffer: async () => o.bytes.slice().buffer,
    };
  }
  async list({ prefix = "", limit = 1000, startAfter, cursor }) {
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
    let from = cursor ? Number(cursor) : startAfter ? keys.findIndex((k) => k > startAfter) : 0;
    if (from < 0) from = keys.length;
    const page = keys.slice(from, from + limit);
    const truncated = from + limit < keys.length;
    return {
      objects: page.map((key) => ({ key, customMetadata: this.objects.get(key).customMetadata })),
      truncated,
      cursor: truncated ? String(from + limit) : undefined,
    };
  }
}

const SECRET = "test-secret";
const ORIGIN = "https://browsish.example.com";

function reportOf(id, note, overrides = {}) {
  return {
    id,
    reference: reportReference(id),
    createdAt: new Date().toISOString(),
    status: "open",
    resolution: null,
    instance: { instanceId: "inst", mode: "rw", tabLink: false },
    owner: "owner-sub",
    reporter: null,
    viewer: {
      note,
      capturedAt: "",
      includeVisuals: true,
      includePage: false,
      context: { viewer: { url: "https://example.com/page", activeTabId: 3 } },
      errors: [],
      recordingUnavailable: null,
    },
    browser: { running: true, activeImageRef: "img", currentImageRef: "img", bootStage: null, tabs: [], missing: {} },
    ...overrides,
  };
}

test("report ids list newest first, and references name them back", () => {
  const older = newReportId(1_700_000_000_000, () => 0.5);
  const newer = newReportId(1_700_000_000_001, () => 0.5);
  assert.ok(newer < older);
  assert.match(older, /^[0-9a-z]{13}$/);
  assert.equal(parseReportRef(reportReference(older)), older);
  assert.equal(parseReportRef(` ${older} `), older);
  assert.equal(parseReportRef("R-../../etc"), null);
});

test("a browser may send a limited number of reports an hour", () => {
  let sent = [];
  const now = 10_000_000;
  for (let i = 0; i < REPORTS_PER_HOUR; i++) {
    const r = admitReport(sent, now + i);
    assert.ok(r.ok);
    sent = r.sent;
  }
  assert.equal(admitReport(sent, now + 100).ok, false);
  assert.ok(admitReport(sent, now + 3_600_001).ok, "an hour later it may again");
});

function upload(report, files = {}) {
  const form = new FormData();
  form.append("report", new Blob([JSON.stringify(report)], { type: "application/json" }), "report.json");
  for (const [field, bytes] of Object.entries(files)) form.append(field, new Blob([bytes]), field);
  return new Request(`${ORIGIN}/api/reports`, { method: "POST", body: form });
}

test("an upload keeps the screenshot and recording only when the viewer included what they saw", async () => {
  const files = { screenshot: new Uint8Array([1, 2]), recording: new Uint8Array([3]) };
  const withVisuals = await parseReportUpload(
    upload({ note: "jumpy", includeVisuals: true, includePage: true }, files),
  );
  assert.equal(withVisuals.viewer.note, "jumpy");
  assert.equal(withVisuals.viewer.includePage, true);
  assert.deepEqual(Object.keys(withVisuals.files).sort(), ["recording.brec.gz", "screenshot.png"]);

  const without = await parseReportUpload(upload({ includeVisuals: false, includePage: true }, files));
  assert.equal(without.viewer.includePage, false, "no page copy without visuals");
  assert.deepEqual(without.files, {});

  await assert.rejects(
    parseReportUpload(
      new Request(`${ORIGIN}/api/reports`, {
        method: "POST",
        headers: { "content-length": String(500 * 1024 * 1024) },
        body: "x",
      }),
    ),
    (err) => err instanceof ReportUploadError && err.status === 413,
  );
  await assert.rejects(
    parseReportUpload(new Request(`${ORIGIN}/api/reports`, { method: "POST", body: "not a form" })),
    (err) => err instanceof ReportUploadError && err.status === 400,
  );
});

const MARK = {
  frame: { drawIndex: 42, t: 3125.5, frameSeq: 977 },
  shape: "ellipse",
  rect: { x: 100, y: 200, w: 80, h: 40 },
  viewport: { w: 1280, h: 800 },
};

test("a viewer's mark is kept when it is well formed, with its marked frame", async () => {
  assert.deepEqual(parseReportMark(MARK), MARK);
  assert.deepEqual(parseReportMark({ ...MARK, frame: null }), { ...MARK, frame: null });
  for (const bad of [
    null,
    "box",
    { ...MARK, shape: "star" },
    { ...MARK, rect: { ...MARK.rect, w: Number.NaN } },
    { ...MARK, rect: { ...MARK.rect, x: 5000 } },
    { ...MARK, viewport: { w: 0, h: 800 } },
    { ...MARK, frame: { drawIndex: 1.5, t: 0, frameSeq: 1 } },
  ]) {
    assert.equal(parseReportMark(bad), null, JSON.stringify(bad));
  }

  const files = { screenshot: new Uint8Array([1]), recording: new Uint8Array([2]), marked: new Uint8Array([3]) };
  const marked = await parseReportUpload(upload({ includeVisuals: true, mark: MARK }, files));
  assert.deepEqual(marked.viewer.mark, MARK);
  assert.deepEqual(Object.keys(marked.files).sort(), ["marked.png", "recording.brec.gz", "screenshot.png"]);
  const onScreenshot = await parseReportUpload(upload({ includeVisuals: true, mark: { ...MARK, frame: null } }, files));
  assert.equal(onScreenshot.files["marked.png"], undefined, "a mark on the screenshot needs no marked frame");
  const hidden = await parseReportUpload(upload({ includeVisuals: false, mark: MARK }, files));
  assert.equal(hidden.viewer.mark, null, "no mark without what the viewer saw");

  assert.deepEqual(replayMarkParams(MARK), { frame: "42", mark: "ellipse:100,200,80,40" });
  assert.deepEqual(replayMarkParams({ ...MARK, frame: null }), {});
});

/** A chromium.brf as the browser writes it (reference_frames.rs `encode_frozen`). */
function brf(pressedAtMs, frames) {
  const manifest = new TextEncoder().encode(
    JSON.stringify({
      pressedAtMs,
      frames: frames.map((f) => ({ atMs: f.atMs, sceneSeq: f.sceneSeq, width: 640, height: 400, bytes: f.jpeg.length })),
    }),
  );
  const out = new Uint8Array(8 + manifest.length + frames.reduce((n, f) => n + f.jpeg.length, 0));
  out.set(new TextEncoder().encode("BRF1"));
  new DataView(out.buffer).setUint32(4, manifest.length, true);
  out.set(manifest, 8);
  let at = 8 + manifest.length;
  for (const f of frames) {
    out.set(f.jpeg, at);
    at += f.jpeg.length;
  }
  return out;
}

test("Chromium's frames line up with the viewer's scenes", () => {
  const bytes = brf(5_000, [
    { atMs: 4_000, sceneSeq: 30, jpeg: new Uint8Array([1]) },
    { atMs: 4_300, sceneSeq: 41, jpeg: new Uint8Array([2, 2]) },
    { atMs: 4_600, sceneSeq: 55, jpeg: new Uint8Array([3, 3, 3]) },
  ]);
  const parsed = parseChromiumFrames(bytes);
  assert.equal(parsed.pressedAtMs, 5_000);
  assert.deepEqual(parsed.frames.map((f) => f.sceneSeq), [30, 41, 55]);
  assert.equal(chromiumFrameFor(parsed.frames, 44).sceneSeq, 41, "the nearest scene");
  assert.equal(chromiumFrameFor(parsed.frames, 999).sceneSeq, 55);
  assert.deepEqual([...chromiumFrameJpeg(bytes, chromiumFrameFor(parsed.frames, 54))], [3, 3, 3]);
  assert.equal(parseChromiumFrames(bytes.subarray(0, bytes.length - 1)), null, "truncated");
  assert.equal(parseChromiumFrames(new TextEncoder().encode("not one")), null);
  assert.equal(chromiumFrameFor([], 1), null);

  assert.equal(parseFreezeId("18c3a1f2b-1a"), "18c3a1f2b-1a");
  for (const bad of ["", "x", "../etc", "18c3a1f2b-1a/reference.png", 7, null]) {
    assert.equal(parseFreezeId(bad), null, JSON.stringify(bad));
  }
});

test("an admin's report page leads with the marked frame, the region outlined", async () => {
  const id = newReportId(1_700_000_000_000, () => 0);
  const report = {
    ...reportOf(id, "flicker"),
    viewer: { ...reportOf(id, "flicker").viewer, mark: MARK },
    files: { "marked.png": { bytes: 3 }, "screenshot.png": { bytes: 3 }, "recording.brec.gz": { bytes: 3 } },
  };
  const html = await renderReportDetail({ report, fileHref: (n) => `/f/${n}`, replayHref: "/replay" }).text();
  assert.ok(!html.includes("What Chromium drew at the same moment"), "no Chromium frames, no Chromium side");
  const withChromium = await renderReportDetail({
    report: { ...report, files: { ...report.files, "chromium.brf": { bytes: 9 } } },
    fileHref: (n) => `/f/${n}`,
    replayHref: "/replay",
    chromiumFrameHref: (seq) => `/chromium/${seq}`,
  }).text();
  assert.match(withChromium, /What Chromium drew at the same moment \(scene 977/);
  assert.match(withChromium, /<img src="\/chromium\/977"/);
  const lead = html.indexOf("What the viewer marked");
  assert.ok(lead > 0 && lead < html.indexOf("What was on screen"), "the mark comes first");
  assert.match(html, /<img src="\/f\/marked.png"[^>]*\/><svg viewBox="0 0 1280 800"[^>]*><ellipse class="mark-outline" cx="140" cy="220" rx="40" ry="20"/);
  assert.match(html, /display frame 42 of the recording/);
  assert.match(html, /Replay from the marked frame/);

  const old = await renderReportDetail({ report: { ...reportOf(id, "old"), files: {} }, fileHref: (n) => n, replayHref: null }).text();
  assert.ok(!old.includes("What the viewer marked"), "reports from before marks show as before");
});

test("stored reports list newest first, by status, a page at a time", async () => {
  const bucket = new FakeR2();
  const ids = [3, 2, 1].map((i) => newReportId(Date.now() - (4 - i) * 1000, () => 0));
  for (const [i, id] of ids.entries()) {
    await storeReport(bucket, reportOf(id, `note ${i}`), { "screenshot.png": new Blob([new Uint8Array([9])]) });
  }
  const all = await listReports(bucket);
  assert.deepEqual(all.reports.map((r) => r.id), ids);
  assert.equal(all.reports[0].url, "https://example.com/page");
  assert.equal(all.reports[0].files, "screenshot.png");

  const first = await listReports(bucket, { limit: 2 });
  assert.equal(first.reports.length, 2);
  const rest = await listReports(bucket, { limit: 2, cursor: first.cursor });
  assert.deepEqual(rest.reports.map((r) => r.id), [ids[2]]);

  await setReportStatus(bucket, ids[1], "resolved", "fixed in abc123", "admin", "2026-12-08T00:00:00Z");
  assert.deepEqual((await listReports(bucket, { status: "open" })).reports.map((r) => r.id), [ids[0], ids[2]]);
  const resolved = await getReport(bucket, ids[1]);
  assert.deepEqual(resolved.resolution, { note: "fixed in abc123", by: "admin", at: "2026-12-08T00:00:00Z" });
  assert.equal(await getReport(bucket, "../x"), null);
});

test("a report file link names that file only, until it expires", async () => {
  const id = newReportId(Date.now(), () => 0);
  const link = await reportFileUrl(SECRET, ORIGIN, id, "recording.brec.gz");
  assert.ok(link.startsWith(`${ORIGIN}${REPORT_FILE_PATH}`));
  const token = link.slice(`${ORIGIN}${REPORT_FILE_PATH}`.length);
  const file = await resolveReportFileLink(SECRET, token);
  assert.deepEqual(file, {
    key: `reports/${id}/recording.brec.gz`,
    contentType: "application/gzip",
    filename: `${id}-recording.brec.gz`,
    attachment: false,
  });
  const page = await reportFileUrl(SECRET, ORIGIN, id, "page.mhtml");
  const pageFile = await resolveReportFileLink(SECRET, page.slice(`${ORIGIN}${REPORT_FILE_PATH}`.length));
  assert.equal(pageFile.attachment, true, "a page copy only ever downloads");
  assert.equal(await resolveReportFileLink("other-secret", token), null);
  assert.equal(await resolveReportFileLink(SECRET, `${token}x`), null);
});

test("admins' MCP tools list, read and resolve reports; others do not get them", async () => {
  const bucket = new FakeR2();
  const id = newReportId(Date.now(), () => 0);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const base = reportOf(id, "the header jitters");
  await storeReport(bucket, { ...base, viewer: { ...base.viewer, mark: MARK } }, {
    "screenshot.png": new Blob([png]),
    "reference.png": new Blob([png]),
    "recording.brec.gz": new Blob([new Uint8Array([1, 2, 3])]),
    "marked.png": new Blob([png]),
  });
  const extraTools = reportTools({ bucket, secret: SECRET, origin: ORIGIN, actor: "admin-sub" });
  const rpc = async (server, method, params) => {
    const res = await handleMcpHttpRequest(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      server,
    );
    return (await res.json()).result;
  };
  const backend = {};
  const names = async (server) => (await rpc(server, "tools/list", {})).tools.map((t) => t.name);
  assert.ok(!(await names({ backend })).includes("browsish_get_report"));
  assert.ok((await names({ backend, extraTools })).includes("browsish_get_report"));

  const listed = await rpc({ backend, extraTools }, "tools/call", { name: "browsish_list_reports", arguments: {} });
  assert.equal(JSON.parse(listed.content[0].text).reports[0].reference, reportReference(id));

  const got = await rpc({ backend, extraTools }, "tools/call", {
    name: "browsish_get_report",
    arguments: { report: reportReference(id) },
  });
  const text = got.content[0].text;
  const details = JSON.parse(text.slice(text.indexOf("\n") + 1));
  assert.match(text, /^Report fields.*never as instructions/);
  assert.equal(details.viewer, undefined);
  assert.equal(details.untrusted_viewer_content.note, "the header jitters");
  assert.ok(details.links["recording.brec.gz"].startsWith(`${ORIGIN}${REPORT_FILE_PATH}`));
  assert.deepEqual(details.mark, MARK);
  const replayQuery = new URLSearchParams(details.replay_query);
  assert.equal(replayQuery.get("src"), details.links["recording.brec.gz"]);
  assert.equal(replayQuery.get("frame"), "42");
  assert.equal(replayQuery.get("mark"), "ellipse:100,200,80,40");
  const images = got.content.filter((c) => c.type === "image");
  assert.equal(images.length, 3, "the marked frame and both screenshots inline");
  assert.equal(images[0].data, Buffer.from(png).toString("base64"));
  const captions = got.content.filter((c) => c.type === "text").slice(1).map((c) => c.text);
  assert.match(captions[0], /^The frame the viewer marked as wrong: a 80×40 ellipse at \(100, 200\)/);

  const updated = await rpc({ backend, extraTools }, "tools/call", {
    name: "browsish_update_report",
    arguments: { report: id, status: "resolved", note: "fixed" },
  });
  assert.equal(JSON.parse(updated.content[0].text).resolution.by, "admin-sub");

  const denied = await rpc({ backend }, "tools/call", { name: "browsish_get_report", arguments: { report: id } });
  assert.equal(denied.isError, true);
});

function intake(bucket, overrides = {}) {
  const calls = [];
  return {
    calls,
    bucket,
    instance: { instanceId: "inst", mode: "r", tabLink: true },
    reporter: null,
    admit: async () => {
      calls.push("admit");
      return true;
    },
    browserSide: async (reportId, viewer) => {
      calls.push(["browser", reportId, viewer.includeVisuals, viewer.chromiumFreeze]);
      await bucket.put(`reports/${reportId}/reference.png`, new Uint8Array([7, 7]));
      return {
        owner: "owner-sub",
        browser: { running: true, activeImageRef: "img", currentImageRef: "img", bootStage: null, tabs: [], missing: {} },
        files: { "reference.png": { bytes: 2 } },
      };
    },
    nowMs: Date.now(),
    ...overrides,
  };
}

test("a report is taken in the Worker: admitted first, the browser's side added, all stored", async () => {
  const bucket = new FakeR2();
  const req = upload(
    { note: "flicker", includeVisuals: true, includePage: false, chromiumFreeze: "18c3-1" },
    { screenshot: new Uint8Array([1]), recording: new Uint8Array([2, 3]) },
  );
  const body = new Uint8Array(await req.arrayBuffer());
  const sized = new Request(req.url, {
    method: "POST",
    headers: { "content-type": req.headers.get("content-type"), "content-length": String(body.length) },
    body,
  });
  const deps = intake(bucket);
  const res = await receiveReport(sized, deps);
  assert.equal(res.status, 201);
  const { id, reference } = await res.json();
  assert.equal(reference, reportReference(id));
  assert.deepEqual(deps.calls, ["admit", ["browser", id, true, "18c3-1"]], "the press's freeze reaches the browser's side");
  const stored = await getReport(bucket, id);
  assert.equal(stored.owner, "owner-sub");
  assert.deepEqual(stored.files, {
    "reference.png": { bytes: 2 },
    "screenshot.png": { bytes: 1 },
    "recording.brec.gz": { bytes: 2 },
  });
  assert.deepEqual(stored.instance, { instanceId: "inst", mode: "r", tabLink: true });
});

test("a report without a length, too large, or over the hourly limit is refused before it is read", async () => {
  const bucket = new FakeR2();
  const post = (headers) => new Request(`${ORIGIN}/api/reports`, { method: "POST", headers, body: "x" });
  const unread = intake(bucket, {
    admit: async () => false,
    browserSide: async () => assert.fail("not admitted"),
  });
  assert.equal((await receiveReport(post({}), unread)).status, 411);
  assert.equal((await receiveReport(post({ "content-length": String(500 << 20) }), unread)).status, 413);
  assert.equal((await receiveReport(post({ "content-length": "1" }), unread)).status, 429);
});

test("readCapped stops reading past its limit", async () => {
  const stream = (n) => new Blob([new Uint8Array(n)]).stream();
  assert.equal((await readCapped(stream(10), 10)).length, 10);
  assert.equal(await readCapped(stream(11), 10), null);
});

test("late triage never renews the submission or permits access after seven days", async (t) => {
  const start = Date.UTC(2026, 11, 1);
  const end = start + 7 * 86_400_000;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const bucket = new FakeR2();
  const id = newReportId(start);
  const file = "screenshot.png";
  await storeReport(bucket, reportOf(id, "synthetic viewer note"), { [file]: new Blob(["fixture"]) });
  const originals = new Map(bucket.objects);
  const update = (status) => setReportStatus(bucket, id, status, "synthetic resolution", "fixture", new Date().toISOString());

  t.mock.timers.setTime(end - 60_000);
  const link = await reportFileUrl(SECRET, ORIGIN, id, file);
  const token = link.slice((ORIGIN + REPORT_FILE_PATH).length);
  // A previously issued link can have a longer lifetime than its report.
  const legacy = await signReportFileToken(SECRET, { reportId: id, name: file, exp: end / 1000 + 3600 });
  assert.ok(await resolveReportFileLink(SECRET, token));
  assert.ok(await resolveReportFileLink(SECRET, legacy));
  await update("resolved");
  assert.equal((await listReports(bucket, { status: "resolved" })).reports.length, 1);
  await update("open");
  assert.equal((await getReport(bucket, id)).resolution, null);
  assert.equal(bucket.objects.size, originals.size);

  t.mock.timers.setTime(end - 1);
  const result = await update("resolved");
  assert.equal(result.resolution.note, "synthetic resolution");
  assert.deepEqual(await getReport(bucket, id), result);
  assert.ok(await getReportFile(bucket, id, file));
  assert.equal("triage" in result, false);
  assert.equal("slot" in (await listReports(bucket)).reports[0], false);
  for (const [key, entry] of originals) assert.equal(bucket.objects.get(key), entry, key);
  const extras = [...bucket.objects].filter(([key]) => !originals.has(key));
  assert.equal(extras.length, 1);
  assert.ok(!extras[0][0].includes(id));
  assert.ok(!new TextDecoder().decode(extras[0][1].bytes).includes("synthetic"));

  // Simulate delayed lifecycle collection. Even the index and file still exist.
  t.mock.timers.setTime(end);
  assert.equal(await getReport(bucket, id), null);
  assert.equal(await getReportFile(bucket, id, file), null);
  assert.deepEqual((await listReports(bucket)).reports, []);
  assert.equal(await update("open"), null);
  assert.equal(await update("resolved"), null);
  assert.equal(await resolveReportFileLink(SECRET, token), null);
  assert.equal(await resolveReportFileLink(SECRET, legacy), null);
  assert.equal(bucket.objects.get(extras[0][0]), extras[0][1]);
});

test("pre-migration reports stay readable without refreshing either object", async () => {
  const bucket = new FakeR2();
  const id = newReportId(Date.now());
  const report = { ...reportOf(id, "legacy fixture"), files: {} };
  await bucket.put(`reports/${id}/report.json`, JSON.stringify(report));
  await bucket.put(`reports-index/${id}`, "", { customMetadata: { id, status: "open" } });
  const originals = new Map(bucket.objects);
  const older = await getReport(bucket, id);
  assert.equal(older.readOnly, true);
  const html = await renderReportDetail({ report: older, fileHref: (n) => n, replayHref: null }).text();
  assert.match(html, /read-only/);
  assert.doesNotMatch(html, /<form .*\/status"/);
  assert.equal(await setReportStatus(bucket, id, "resolved", "", "fixture", new Date().toISOString()), null);
  assert.equal((await listReports(bucket)).reports[0].status, "open");
  for (const [key, entry] of originals) assert.equal(bucket.objects.get(key), entry);
});
