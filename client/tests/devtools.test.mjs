import assert from "node:assert/strict";
import test from "node:test";
import { buildDevToolsUrl } from "../src/devtools.ts";

test("buildDevToolsUrl builds same-origin wss URL under Cloudflare /i/<token>/ prefix", () => {
  const raw = buildDevToolsUrl({
    pageHref: "https://browsish.example.com/i/abc123def456/",
    tabId: 7,
    rev: "deadbeef1234",
    panel: "console",
  });
  const parsed = new URL(raw);
  assert.equal(parsed.origin, "https://browsish.example.com");
  assert.equal(parsed.pathname, "/i/abc123def456/devtools/devtools_app.html");
  assert.equal(
    parsed.searchParams.get("wss"),
    "browsish.example.com/i/abc123def456/api/tabs/7/devtools",
  );
  assert.equal(parsed.searchParams.get("ws"), null);
  assert.equal(parsed.searchParams.get("browsishTab"), "7");
  assert.equal(parsed.searchParams.get("v"), "deadbeef1234");
  assert.equal(parsed.searchParams.get("panel"), "console");
  assert.equal(parsed.searchParams.get("browsishNative"), null);
});

test("buildDevToolsUrl handles local HTTP self-hosted with token, inspect point, and native desktop", () => {
  const raw = buildDevToolsUrl({
    pageHref: "http://127.0.0.1:4747/?token=s3cr3t",
    tabId: 2,
    inspect: { x: 142.6, y: 88.2 },
    nativeDesktop: true,
  });
  const parsed = new URL(raw);
  assert.equal(parsed.origin, "http://127.0.0.1:4747");
  assert.equal(parsed.pathname, "/devtools/devtools_app.html");
  assert.equal(
    parsed.searchParams.get("ws"),
    "127.0.0.1:4747/api/tabs/2/devtools?token=s3cr3t",
  );
  assert.equal(parsed.searchParams.get("inspectX"), "143");
  assert.equal(parsed.searchParams.get("inspectY"), "88");
  assert.equal(parsed.searchParams.get("browsishNative"), "1");
});

test("buildDevToolsUrl falls back to active-tab /api/devtools when tabId is 0 and omits native flag on popout", () => {
  const raw = buildDevToolsUrl({
    pageHref: "https://browsish.example.com/i/tok123/index.html",
    tabId: 0,
    nativeDesktop: true,
    popout: true,
  });
  const parsed = new URL(raw);
  assert.equal(parsed.pathname, "/i/tok123/devtools/devtools_app.html");
  assert.equal(
    parsed.searchParams.get("wss"),
    "browsish.example.com/i/tok123/api/devtools",
  );
  assert.equal(parsed.searchParams.get("browsishTab"), null);
  assert.equal(parsed.searchParams.get("browsishNative"), null);
});
