import assert from "node:assert/strict";
import test from "node:test";
import { siblingStreamUrl, viewerSocketUrl } from "../src/transport/media_url.ts";

test("siblingStreamUrl maps page /ws URLs to the streams next to them and skips surfaces", () => {
  assert.equal(
    siblingStreamUrl("wss://browsish.example.com/i/tok123/ws", "media-stream"),
    "https://browsish.example.com/i/tok123/media-stream",
  );
  assert.equal(
    siblingStreamUrl("ws://127.0.0.1:4747/ws?tab=3", "media-stream"),
    "http://127.0.0.1:4747/media-stream?tab=3",
  );
  assert.equal(
    siblingStreamUrl("wss://browsish.example.com/i/tok123/ws?viewer_id=dev-12345678&session=ask", "media-stream"),
    "https://browsish.example.com/i/tok123/media-stream",
  );
  assert.equal(siblingStreamUrl("wss://browsish.example.com/i/tok123/ws/surface?tab=4", "media-stream"), null);
  assert.equal(siblingStreamUrl("wss://browsish.example.com/ws?media_split=0", "media-stream"), null);
  assert.equal(
    siblingStreamUrl("wss://browsish.example.com/i/tok123/ws?tab=2", "image-stream", { key: "k1" }),
    "https://browsish.example.com/i/tok123/image-stream?tab=2&key=k1",
  );
});

test("viewerSocketUrl says what the client takes and preserves existing query parameters", () => {
  assert.equal(
    viewerSocketUrl("wss://browsish.example.com/i/tok/ws?tab=2", { mediaSplit: true, imagesKey: "k1" }),
    "wss://browsish.example.com/i/tok/ws?tab=2&media_split=1&images=k1&patches=1&typing=1",
  );
  assert.equal(
    viewerSocketUrl("ws://127.0.0.1:4747/ws/surface?tab=3", { mediaSplit: false, imagesKey: null }),
    "ws://127.0.0.1:4747/ws/surface?tab=3&patches=1&typing=1",
  );
});

test("separate audio and video follow the same tab without leaking negotiation to images", () => {
  const ws = "wss://example.com/b/ws?tab=7&audio_split=1&session=share";
  assert.equal(siblingStreamUrl(ws, "media-stream"), "https://example.com/b/media-stream?tab=7&lane=video");
  assert.equal(siblingStreamUrl(ws, "media-stream", { lane: "audio" }), "https://example.com/b/media-stream?tab=7&lane=audio");
  assert.equal(siblingStreamUrl(ws, "image-stream"), "https://example.com/b/image-stream?tab=7");
});
