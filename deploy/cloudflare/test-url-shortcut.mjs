import assert from "node:assert/strict";
import test from "node:test";

import { normalizeShortcutUrl, parseShortcutTargetUrl } from "@browsish/control-plane/url_shortcut";

test("normalizeShortcutUrl handles full http/https URLs", () => {
  assert.equal(
    normalizeShortcutUrl("https://news.ycombinator.com/item?id=123&p=2"),
    "https://news.ycombinator.com/item?id=123&p=2",
  );
  assert.equal(
    normalizeShortcutUrl("http://100.73.156.10:8080/status"),
    "http://100.73.156.10:8080/status",
  );
});

test("normalizeShortcutUrl repairs collapsed https:/ and http:/ prefixes", () => {
  assert.equal(
    normalizeShortcutUrl("https:/news.ycombinator.com/newest"),
    "https://news.ycombinator.com/newest",
  );
  assert.equal(
    normalizeShortcutUrl("http:/example.org/a/b"),
    "http://example.org/a/b",
  );
});

test("normalizeShortcutUrl adds https:// to bare domains and host:port", () => {
  assert.equal(
    normalizeShortcutUrl("news.ycombinator.com"),
    "https://news.ycombinator.com/",
  );
  assert.equal(
    normalizeShortcutUrl("example.com/path?x=1"),
    "https://example.com/path?x=1",
  );
  assert.equal(
    normalizeShortcutUrl("100.73.156.10:8080/api"),
    "https://100.73.156.10:8080/api",
  );
  assert.equal(
    normalizeShortcutUrl("localhost:3000/test"),
    "https://localhost:3000/test",
  );
});

test("normalizeShortcutUrl decodes percent-encoded full URLs", () => {
  assert.equal(
    normalizeShortcutUrl(encodeURIComponent("https://news.ycombinator.com/item?id=42&a=b")),
    "https://news.ycombinator.com/item?id=42&a=b",
  );
});

test("normalizeShortcutUrl rejects unsafe schemes and empty/malformed inputs", () => {
  assert.equal(normalizeShortcutUrl(""), null);
  assert.equal(normalizeShortcutUrl("   "), null);
  assert.equal(normalizeShortcutUrl("javascript:alert(1)"), null);
  assert.equal(normalizeShortcutUrl("data:text/html,<h1>hi</h1>"), null);
  assert.equal(normalizeShortcutUrl("file:///etc/passwd"), null);
  assert.equal(normalizeShortcutUrl("about:blank"), null);
  assert.equal(normalizeShortcutUrl("/relative/path"), null);
  assert.equal(normalizeShortcutUrl("//evil.example/foo"), null);
  assert.equal(normalizeShortcutUrl("https:example.com"), null);
});

test("parseShortcutTargetUrl extracts target URL including query params across all prefixes", () => {
  assert.equal(
    parseShortcutTargetUrl(
      new URL("https://browsish.semistrict.com/u/https://news.ycombinator.com/item?id=50860580"),
      "/u/",
    ),
    "https://news.ycombinator.com/item?id=50860580",
  );
  assert.equal(
    parseShortcutTargetUrl(
      new URL("https://browsish.semistrict.com/do/u/https:/news.ycombinator.com/newest?next=99"),
      "/do/u/",
    ),
    "https://news.ycombinator.com/newest?next=99",
  );
  assert.equal(
    parseShortcutTargetUrl(
      new URL("https://browsish.semistrict.com/do/work/u/example.com/docs?v=2"),
      "/do/work/u/",
    ),
    "https://example.com/docs?v=2",
  );
  assert.equal(
    parseShortcutTargetUrl(
      new URL("https://browsish.semistrict.com/b/u/https://news.ycombinator.com/item?id=50860580"),
      "/b/u/",
    ),
    "https://news.ycombinator.com/item?id=50860580",
  );
  assert.equal(
    parseShortcutTargetUrl(
      new URL("https://browsish.semistrict.com/i/abc123/u/https%3A%2F%2Fexample.org%2Ffoo%3Fa%3D1"),
      "/i/abc123/u/",
    ),
    "https://example.org/foo?a=1",
  );
  assert.equal(
    parseShortcutTargetUrl(new URL("https://browsish.semistrict.com/u/"), "/u/"),
    null,
  );
  assert.equal(
    parseShortcutTargetUrl(new URL("https://browsish.semistrict.com/u/javascript:alert(1)"), "/u/"),
    null,
  );
});
