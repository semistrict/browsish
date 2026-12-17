// HTTP bridge inside the Browsish container. The Cloudflare Worker's /mcp endpoint
// forwards tools/list and tools/call here; tools run against this container's Chrome.

import http from "node:http";
import fs from "node:fs/promises";
import { createReadStream } from "node:fs";

import { callTool, config, listTools, resetConnection } from "./bridge.mjs";
import { createLoopinAuthStore, handleLoopinAuthRequest } from "./loopin-auth.mjs";
import {
  abortVideoRecording,
  completedRecordings,
  getVideoRecordingStatus,
  startVideoRecording,
  stopVideoRecording,
} from "./recorder.mjs";

const PORT = Number(process.env.BROWSISH_MCP_PORT || 4748);
const HOST = process.env.BROWSISH_MCP_HOST || "0.0.0.0";
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const loopinAuthStore = createLoopinAuthStore(process.env.BROWSISH_LOOPIN_AUTH_JSON);

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

const httpServer = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/healthz") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (url.pathname === "/loopin-auth") {
      const result = await handleLoopinAuthRequest({
        method: req.method || "GET",
        headers: req.headers,
        readBody: () => readJsonBody(req),
        store: loopinAuthStore,
      });
      if (result.status === 204 || result.body === null) {
        res.writeHead(result.status, { "Cache-Control": "no-store" });
        res.end();
        return;
      }
      sendJson(res, result.status, result.body);
      return;
    }

    if (req.method === "GET" && url.pathname === "/tools") {
      const result = await listTools();
      sendJson(res, 200, result);
      return;
    }

    if (req.method === "POST" && url.pathname === "/call") {
      const body = await readJsonBody(req);
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      if (!name) {
        sendJson(res, 400, {
          isError: true,
          content: [{ type: "text", text: "Missing tool name" }],
        });
        return;
      }
      const result = await callTool(name, body.arguments ?? {});
      sendJson(res, 200, result);
      return;
    }

    if (req.method === "POST" && url.pathname === "/recording/start") {
      const body = await readJsonBody(req);
      const result = await startVideoRecording(body);
      sendJson(res, 200, result);
      return;
    }

    if (req.method === "GET" && url.pathname === "/recording/status") {
      sendJson(res, 200, getVideoRecordingStatus());
      return;
    }

    if (req.method === "POST" && url.pathname === "/recording/stop") {
      const body = await readJsonBody(req);
      const expectedId =
        typeof body?.recordingId === "string" && body.recordingId.trim()
          ? body.recordingId.trim()
          : undefined;
      const result = await stopVideoRecording(expectedId);
      sendJson(res, 200, result);
      return;
    }

    const fileMatch = /^\/recording\/file\/([a-zA-Z0-9._-]+)$/.exec(url.pathname);
    if (fileMatch) {
      const recId = fileMatch[1];
      const entry = completedRecordings.get(recId);
      if (req.method === "GET") {
        if (!entry) {
          sendJson(res, 404, { error: "Recording file not found" });
          return;
        }
        const stat = await fs.stat(entry.filePath);
        res.writeHead(200, {
          "Content-Type": entry.contentType,
          "Content-Length": stat.size,
          "Cache-Control": "no-store",
        });
        const stream = createReadStream(entry.filePath);
        stream.on("error", () => {
          if (!res.headersSent) {
            sendJson(res, 500, { error: "Failed to read recording file" });
          } else {
            res.destroy();
          }
        });
        stream.pipe(res);
        return;
      }
      if (req.method === "DELETE") {
        if (entry) {
          completedRecordings.delete(recId);
          await fs.unlink(entry.filePath).catch(() => {});
        }
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    const status =
      typeof err?.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 600
        ? err.statusCode
        : 500;
    const message = err instanceof Error ? err.message : String(err);
    sendJson(res, status, {
      error: message,
      isError: true,
      content: [{ type: "text", text: `Playwright MCP bridge error: ${message}` }],
    });
  }
});

httpServer.listen(PORT, HOST, () => {
  console.error(`browsish-mcp-bridge listening on http://${HOST}:${PORT} -> ${config.cdpEndpoint}`);
});

async function shutdown() {
  abortVideoRecording();
  httpServer.close();
  await resetConnection();
  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
