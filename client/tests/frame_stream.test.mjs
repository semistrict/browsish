import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { NoStreamError, readFrameStream } from "../src/transport/frame_stream.ts";

async function served(handler, run) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}/image-stream`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test("frames come out whole however the stream is cut up", async () => {
  const frames = [Buffer.alloc(0), Buffer.from("a"), Buffer.alloc(300, 7), Buffer.alloc(0), Buffer.from("end")];
  const wire = Buffer.concat(
    frames.flatMap((f) => {
      const length = Buffer.alloc(4);
      length.writeUInt32LE(f.length);
      return [length, f];
    }),
  );
  for (const cut of [1, 3, 5, wire.length]) {
    await served(
      async (_req, res) => {
        for (let at = 0; at < wire.length; at += cut) {
          res.write(wire.subarray(at, at + cut));
          await new Promise(setImmediate);
        }
        res.end();
      },
      async (url) => {
        const got = [];
        await readFrameStream(url, new AbortController().signal, (f) => got.push(Buffer.from(f)));
        assert.deepEqual(got, frames, `cut every ${cut} bytes`);
      },
    );
  }
});

test("a server without the stream, and a stream that breaks, are told apart", async () => {
  await served(
    (_req, res) => res.writeHead(404).end(),
    (url) =>
      assert.rejects(
        readFrameStream(url, new AbortController().signal, () => {}),
        (err) => err instanceof NoStreamError && err.status === 404,
      ),
  );
  await served(
    (_req, res) => {
      res.write(Buffer.alloc(4));
      setImmediate(() => res.destroy());
    },
    (url) =>
      assert.rejects(
        readFrameStream(url, new AbortController().signal, () => {}),
        (err) => !(err instanceof NoStreamError),
      ),
  );
});
