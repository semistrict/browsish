import assert from "node:assert/strict";
import test from "node:test";
import { deriveMediaStreamUrl, viewerSocketUrl } from "../src/transport/media_url.ts";

test("deriveMediaStreamUrl maps page /ws URLs to sibling /media-stream and skips surfaces", () => {
  assert.equal(
    deriveMediaStreamUrl("wss://browsish.example.com/i/tok123/ws"),
    "https://browsish.example.com/i/tok123/media-stream",
  );
  assert.equal(
    deriveMediaStreamUrl("ws://127.0.0.1:4747/ws?tab=3"),
    "http://127.0.0.1:4747/media-stream?tab=3",
  );
  assert.equal(
    deriveMediaStreamUrl("wss://browsish.example.com/i/tok123/ws?viewer_id=dev-12345678&session=ask"),
    "https://browsish.example.com/i/tok123/media-stream",
  );
  assert.equal(deriveMediaStreamUrl("wss://browsish.example.com/i/tok123/ws/surface?tab=4"), null);
  assert.equal(deriveMediaStreamUrl("wss://browsish.example.com/ws?media_split=0"), null);
});

test("viewerSocketUrl says what the client takes and preserves existing query parameters", () => {
  assert.equal(
    viewerSocketUrl("wss://browsish.example.com/i/tok/ws?tab=2", { mediaSplit: true }),
    "wss://browsish.example.com/i/tok/ws?tab=2&media_split=1&patches=1",
  );
  assert.equal(
    viewerSocketUrl("ws://127.0.0.1:4747/ws/surface?tab=3", { mediaSplit: false }),
    "ws://127.0.0.1:4747/ws/surface?tab=3&patches=1",
  );
});
