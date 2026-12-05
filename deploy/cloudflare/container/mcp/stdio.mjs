#!/usr/bin/env node
// Local MCP server (stdio) exposing the same tools as the deployed Browsish /mcp endpoint:
// the @playwright/mcp browser tools plus the Browsish extension tools, against a Browsish
// browser running on this machine.
//
//   browsish --listen 127.0.0.1:4747 --remote-debugging-port=9222 --user-data-dir ~/.browsish
//   node deploy/cloudflare/container/mcp/stdio.mjs
//
// Environment: BROWSISH_HTTP_ENDPOINT (default http://127.0.0.1:4747),
// BROWSISH_CDP_ENDPOINT (default http://127.0.0.1:9222), BROWSISH_AUTH_TOKEN,
// BROWSISH_MCP_OUTPUT_DIR (screenshots/snapshots; default a temp dir).

import os from "node:os";
import path from "node:path";

process.env.BROWSISH_MCP_OUTPUT_DIR ||= path.join(os.tmpdir(), "browsish-mcp");

const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
const { CallToolRequestSchema, ListToolsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
const { callTool, listTools, resetConnection } = await import("./bridge.mjs");

const server = new Server(
  { name: "browsish", version: "1.0.0" },
  { capabilities: { tools: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, async () => listTools());
server.setRequestHandler(CallToolRequestSchema, async (request) =>
  callTool(request.params.name, request.params.arguments ?? {}),
);

await server.connect(new StdioServerTransport());

async function shutdown() {
  await resetConnection();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
