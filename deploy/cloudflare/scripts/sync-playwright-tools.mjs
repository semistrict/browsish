#!/usr/bin/env node
// Generates deploy/cloudflare/src/playwright_tools.ts directly from the real
// @playwright/mcp package so the Worker can serve accurate MCP tool schemas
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
const pkgJson = requireFromMcp("@playwright/mcp/package.json");

const server = await createConnection({
  browser: { cdpEndpoint: "http://127.0.0.1:9222" },
  capabilities: ["core", "vision"],
  imageResponses: "allow",
});

const listHandler = server._requestHandlers.get("tools/list");
const { tools } = await listHandler({ method: "tools/list", params: {} }, {});

const normalized = tools.map((tool) => {
  const schema = structuredClone(tool.inputSchema || { type: "object", properties: {} });
  if (!schema.properties || typeof schema.properties !== "object") {
    schema.properties = {};
  }
  // Allow targeting a specific Browsish instance on any Playwright tool call.
  // The Worker strips `instance` before forwarding arguments to @playwright/mcp.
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

const outPath = path.join(cloudflareDir, "src", "playwright_tools.ts");
const content = `// Auto-generated from @playwright/mcp@${pkgJson.version} (capabilities: core, vision).
// Run \`node scripts/sync-playwright-tools.mjs\` to regenerate after upgrading @playwright/mcp.

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export const PLAYWRIGHT_MCP_VERSION = ${JSON.stringify(pkgJson.version)};

export const PLAYWRIGHT_MCP_TOOLS: readonly McpToolDefinition[] = ${JSON.stringify(normalized, null, 2)};

export const PLAYWRIGHT_TOOL_NAMES = new Set<string>(
  PLAYWRIGHT_MCP_TOOLS.map((t) => t.name),
);
`;

fs.writeFileSync(outPath, content, "utf8");
console.log(`Wrote ${normalized.length} Playwright MCP tools (@playwright/mcp@${pkgJson.version}) to ${outPath}`);
process.exit(0);
