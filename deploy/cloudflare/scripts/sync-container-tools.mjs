#!/usr/bin/env node
// Generates deploy/cloudflare/src/container_tools.ts from the tools the container's MCP
// bridge serves — the real @playwright/mcp browser tools plus the Browsish extension
// tools (container/mcp/extension_tools.mjs) — so the Worker can serve accurate schemas
// without cold-starting a browser container on `tools/list`.

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cloudflareDir = path.resolve(__dirname, "..");
const mcpPkgDir =
  process.env.PLAYWRIGHT_MCP_DIR ||
  path.join(cloudflareDir, "container", "mcp");
const requireFromMcp = createRequire(path.join(mcpPkgDir, "package.json"));
const { createConnection } = requireFromMcp("@playwright/mcp");
const { EXTENSION_TOOLS } = await import(path.join(mcpPkgDir, "extension_tools.mjs"));
const pkgJson = requireFromMcp("@playwright/mcp/package.json");

const server = await createConnection({
  browser: { cdpEndpoint: "http://127.0.0.1:9222" },
  capabilities: ["core", "vision"],
  imageResponses: "allow",
});

const listHandler = server._requestHandlers.get("tools/list");
const { tools } = await listHandler({ method: "tools/list", params: {} }, {});

const normalized = [...tools, ...EXTENSION_TOOLS].map((tool) => {
  const schema = structuredClone(tool.inputSchema || { type: "object", properties: {} });
  if (!schema.properties || typeof schema.properties !== "object") {
    schema.properties = {};
  }
  // Allow targeting a specific Browsish instance on any container tool call.
  // The Worker strips `instance` before forwarding arguments to the container bridge.
  schema.properties.instance = {
    type: "string",
    description:
      "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance.",
  };
  // If a required property has a schema default (e.g. browser_take_screenshot.scale),
  // keep it optional for LLM callers and apply the default in the container bridge.
  if (Array.isArray(schema.required)) {
    schema.required = schema.required.filter((key) => {
      const prop = schema.properties[key];
      return !(prop && Object.prototype.hasOwnProperty.call(prop, "default"));
    });
    if (schema.required.length === 0) {
      delete schema.required;
    }
  }

  return {
    name: tool.name,
    description: tool.description,
    inputSchema: schema,
    ...(tool.annotations ? { annotations: tool.annotations } : {}),
  };
});

const outPath = path.join(cloudflareDir, "src", "container_tools.ts");
const content = `// Auto-generated from @playwright/mcp@${pkgJson.version} (capabilities: core, vision)
// and container/mcp/extension_tools.mjs.
// Run \`node scripts/sync-container-tools.mjs\` to regenerate after changing either.

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export const PLAYWRIGHT_MCP_VERSION = ${JSON.stringify(pkgJson.version)};

/** Tools the container MCP bridge runs: @playwright/mcp browser tools + Browsish extension tools. */
export const CONTAINER_MCP_TOOLS: readonly McpToolDefinition[] = ${JSON.stringify(normalized, null, 2)};

export const CONTAINER_TOOL_NAMES = new Set<string>(
  CONTAINER_MCP_TOOLS.map((t) => t.name),
);
`;

fs.writeFileSync(outPath, content, "utf8");
console.log(`Wrote ${normalized.length} container MCP tools (@playwright/mcp@${pkgJson.version} + ${EXTENSION_TOOLS.length} extension tools) to ${outPath}`);
process.exit(0);
