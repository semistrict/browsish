import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  BatchStepSchema,
  BrowserInventoryReportSchema,
  BrowserPrefixSchema,
  CreateProblemReportResponseSchema,
  FormFieldSchema,
  type BrowserInventoryReport,
  type BrowserActionCommand,
  type CommandManifestEntry,
  type CommandParamSpec,
  type CreateProblemReportResponse,
} from "@loopin/protocol";
import { z } from "zod";
import {
  errorResult,
  formatBrowserInventory,
  formatCommandOutcome,
  textResult,
  type CommandOutcome,
  type SharedTabsListing,
} from "./format";
import { formatReportCreated, type ReportProblemInput } from "./reports";

function toKebabCase(name: string): string {
  return name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function normalizeBatchStepShorthand(raw: unknown): unknown {
  if (!Array.isArray(raw) || raw.length === 0 || typeof raw[0] !== "string") return raw;
  const [cmd, ...rest] = raw.map((item) => (typeof item === "string" ? item : String(item)));
  switch (cmd) {
    case "click":
      return rest[0]?.startsWith("#") || rest[0]?.startsWith(".") || rest[0]?.includes("[")
        ? { action: "click", selector: rest[0], ...(rest.includes("--double") ? { doubleClick: true } : {}) }
        : { action: "click", ref: rest[0], ...(rest.includes("--double") ? { doubleClick: true } : {}) };
    case "hover":
      return { action: "hover", ref: rest[0] };
    case "type":
    case "fill":
      return {
        action: "type",
        ref: rest[0],
        text: rest[1] ?? "",
        ...(rest.includes("--submit") ? { submit: true } : {}),
        ...(rest.includes("--slowly") ? { slowly: true } : {}),
      };
    case "select":
    case "select-option":
      return { action: "select", ref: rest[0], values: rest.slice(1) };
    case "press":
      return { action: "press", key: rest[0] };
    case "navigate":
    case "open":
      return { action: "navigate", url: rest[0] };
    case "wait": {
      const step: Record<string, unknown> = { action: "wait" };
      for (let i = 0; i < rest.length; i += 1) {
        if (rest[i] === "--text" && rest[i + 1]) step.text = rest[++i];
        else if (rest[i] === "--text-gone" && rest[i + 1]) step.textGone = rest[++i];
        else if (rest[i] === "--time" && rest[i + 1]) step.time = Number(rest[++i]);
        else if (!Number.isNaN(Number(rest[i]))) step.time = Number(rest[i]);
      }
      return step;
    }
    default:
      return raw;
  }
}

export function cliFlagName(param: CommandParamSpec): string {
  return param.cli?.flag ?? toKebabCase(param.name);
}

function zodForParam(param: CommandParamSpec): z.ZodTypeAny {
  let schema: z.ZodTypeAny;

  if (param.type === "string") {
    if (param.enum && param.enum.length > 0) {
      schema = z.enum(param.enum as [string, ...string[]]);
    } else if (param.format === "browser_prefix") {
      schema = BrowserPrefixSchema;
    } else {
      let str = z.string();
      if (param.trim) str = str.trim();
      if (param.minLength !== undefined) str = str.min(param.minLength);
      if (param.maxLength !== undefined) str = str.max(param.maxLength);
      if (param.format === "http_url") {
        schema = str.url().refine((value) => {
          const parsed = new URL(value);
          return parsed.protocol === "https:" || parsed.protocol === "http:";
        }, "Only http: and https: URLs are allowed");
      } else {
        schema = str;
      }
    }
  } else if (param.type === "number") {
    let num = z.number();
    if (param.min !== undefined) num = num.min(param.min);
    if (param.max !== undefined) num = num.max(param.max);
    schema = num;
  } else if (param.type === "boolean") {
    schema = z.boolean();
  } else if (param.type === "form_fields") {
    schema = z.array(FormFieldSchema).min(1).max(50);
  } else if (param.type === "batch_steps") {
    schema = z.array(BatchStepSchema).min(1).max(30);
  } else {
    schema = z.array(z.string());
  }

  if (param.default !== undefined) {
    schema = schema.default(param.default);
  } else if (!param.required) {
    schema = schema.optional();
  }

  return schema.describe(param.description);
}

export function buildMcpInputSchema(
  entry: CommandManifestEntry,
  options: { tabParamDescription?: string } = {},
): z.ZodObject<Record<string, z.ZodTypeAny>> {
  const shape: Record<string, z.ZodTypeAny> = {};

  if (
    (entry.execution.kind === "tab_rpc" && entry.execution.mcpTargetsTab) ||
    (entry.execution.kind === "http" && entry.execution.bodyMode === "problem_report")
  ) {
    shape.tab = z
      .union([z.string(), z.number()])
      .optional()
      .describe(
        options.tabParamDescription ??
          "Optional tab share ID or index to target for this command.",
      );
  }

  for (const param of entry.params) {
    shape[param.name] = zodForParam(param);
  }

  return entry.execution.kind === "tab_rpc" ? z.object(shape) : z.strictObject(shape);
}

export function validateManifestParams(
  entry: CommandManifestEntry,
  raw: Record<string, unknown>,
  options: { allowTab?: boolean; tabParamDescription?: string } = {},
): { ok: true; params: Record<string, unknown>; tab?: string } | { ok: false; message: string } {
  const shape: Record<string, z.ZodTypeAny> = {};
  if (
    options.allowTab ||
    (entry.execution.kind === "tab_rpc" && entry.execution.mcpTargetsTab) ||
    (entry.execution.kind === "http" && entry.execution.bodyMode === "problem_report")
  ) {
    shape.tab = z.union([z.string(), z.number()]).optional();
  }
  for (const param of entry.params) {
    shape[param.name] = zodForParam(param);
  }

  const validator = entry.execution.kind === "tab_rpc" ? z.object(shape) : z.strictObject(shape);
  const parsed = validator.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      message: parsed.error.issues.map((issue) => issue.message).join("; "),
    };
  }

  const data = parsed.data as Record<string, unknown>;
  for (const rule of entry.rules ?? []) {
    if (rule.kind === "require_any") {
      const hasAny = rule.fields.some((f) => {
        const v = data[f];
        return v !== undefined && v !== null && v !== "";
      });
      if (!hasAny) return { ok: false, message: rule.message };
    } else if (rule.kind === "requires") {
      if (data[rule.field] !== undefined && data[rule.requires] === undefined) {
        return { ok: false, message: rule.message };
      }
    }
  }

  const { tab, ...params } = data;
  return {
    ok: true,
    params,
    tab: tab === undefined ? undefined : String(tab),
  };
}

export interface ParsedCliCommand {
  params: Record<string, unknown>;
  tab?: string;
  outFile?: string;
}

/**
 * Parses CLI flags and positionals for a single manifest entry (argv after the subcommand name).
 * Global flags (`--session`, `--origin`, `--issuer`, `--json`) should be stripped before calling.
 */
export function parseCliArgsForEntry(
  entry: CommandManifestEntry,
  argv: readonly string[],
  options: { readStdin?: () => string } = {},
): { ok: true; value: ParsedCliCommand } | { ok: false; message: string } {
  const flagToParam = new Map<string, CommandParamSpec>();
  const shortToParam = new Map<string, CommandParamSpec>();
  for (const param of entry.params) {
    const flag = cliFlagName(param);
    flagToParam.set(flag, param);
    if (param.cli?.short) shortToParam.set(param.cli.short, param);
    for (const alias of param.cli?.aliases ?? []) {
      flagToParam.set(alias, param);
    }
  }

  const allowTabFlag =
    entry.execution.kind === "tab_rpc" ||
    (entry.execution.kind === "http" && entry.execution.bodyMode === "problem_report");
  const outFileFlag = entry.cliExtras?.outFileFlag;

  const rawValues: Record<string, unknown> = {};
  const positionals: string[] = [];
  let tab: string | undefined;
  let outFile: string | undefined;
  let endOfFlags = false;

  const setFlagValue = (param: CommandParamSpec, rawVal: string | boolean): { ok: true } | { ok: false; message: string } => {
    if (param.type === "boolean") {
      rawValues[param.name] = typeof rawVal === "boolean" ? rawVal : rawVal === "true";
      return { ok: true };
    }
    const strVal = String(rawVal);
    const resolved =
      param.cli?.allowStdin && strVal === "-" && options.readStdin
        ? options.readStdin().trim()
        : strVal;
    if (param.type === "number") {
      const n = Number(resolved);
      if (Number.isNaN(n)) {
        return { ok: false, message: `--${cliFlagName(param)} expects a number, got "${resolved}"` };
      }
      rawValues[param.name] = n;
      return { ok: true };
    }
    if (param.type === "string[]") {
      const existing = Array.isArray(rawValues[param.name]) ? (rawValues[param.name] as string[]) : [];
      existing.push(resolved);
      rawValues[param.name] = existing;
      return { ok: true };
    }
    if (param.type === "form_fields") {
      try {
        const parsed = JSON.parse(resolved) as unknown;
        rawValues[param.name] =
          parsed && typeof parsed === "object" && !Array.isArray(parsed) && "fields" in parsed
            ? (parsed as { fields: unknown }).fields
            : parsed;
      } catch (err) {
        return {
          ok: false,
          message: `--${cliFlagName(param)} expects valid JSON array of form fields: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      return { ok: true };
    }
    if (param.type === "batch_steps") {
      try {
        const parsed = JSON.parse(resolved) as unknown;
        const rawList =
          parsed && typeof parsed === "object" && !Array.isArray(parsed) && "steps" in parsed
            ? (parsed as { steps: unknown }).steps
            : parsed;
        if (!Array.isArray(rawList)) {
          return { ok: false, message: "batch expects a JSON array of steps" };
        }
        rawValues[param.name] = rawList.map(normalizeBatchStepShorthand);
      } catch (err) {
        return {
          ok: false,
          message: `--${cliFlagName(param)} expects valid JSON array of batch steps: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      return { ok: true };
    }
    rawValues[param.name] = resolved;
    return { ok: true };
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!endOfFlags && token === "--") {
      endOfFlags = true;
      continue;
    }

    if (!endOfFlags && token.startsWith("--") && token.length > 2) {
      const eq = token.indexOf("=");
      const name = eq >= 0 ? token.slice(2, eq) : token.slice(2);
      const inlineVal = eq >= 0 ? token.slice(eq + 1) : undefined;

      if (name === "tab") {
        if (!allowTabFlag) {
          return { ok: false, message: `Command "${entry.cli}" does not accept --tab.` };
        }
        const val = inlineVal ?? argv[++i];
        if (!val) return { ok: false, message: "Missing value for --tab" };
        tab = val;
        continue;
      }

      if (outFileFlag && name === outFileFlag) {
        const val = inlineVal ?? argv[++i];
        if (!val) return { ok: false, message: `Missing value for --${outFileFlag}` };
        outFile = val;
        continue;
      }

      const param = flagToParam.get(name);
      if (!param) {
        if (name === "browser") {
          return {
            ok: false,
            message:
              "Only open, inventory, stop-site and revoke accept --browser. Use --tab <shareId> to target a shared tab.",
          };
        }
        return { ok: false, message: `Unknown option: --${name}` };
      }

      if (param.type === "boolean") {
        const set = setFlagValue(param, inlineVal !== undefined ? inlineVal : true);
        if (!set.ok) return set;
      } else {
        const val = inlineVal ?? argv[++i];
        if (val === undefined) return { ok: false, message: `Missing value for --${name}` };
        const set = setFlagValue(param, val);
        if (!set.ok) return set;
      }
      continue;
    }

    if (!endOfFlags && token.startsWith("-") && token.length === 2) {
      const short = token.slice(1);
      const param = shortToParam.get(short);
      if (!param) {
        return { ok: false, message: `Unknown option: -${short}` };
      }
      if (param.type === "boolean") {
        const set = setFlagValue(param, true);
        if (!set.ok) return set;
      } else {
        const val = argv[++i];
        if (val === undefined) return { ok: false, message: `Missing value for -${short}` };
        const set = setFlagValue(param, val);
        if (!set.ok) return set;
      }
      continue;
    }

    positionals.push(token);
  }

  // Bind positional parameters in slot order.
  const positionalParams = entry.params
    .filter((p) => p.cli?.positional !== undefined)
    .sort((a, b) => a.cli!.positional! - b.cli!.positional!);

  let consumedPositionals = 0;
  for (const param of positionalParams) {
    const slot = param.cli!.positional!;
    if (rawValues[param.name] !== undefined) continue;
    if (param.cli?.variadic === "array") {
      const rest = positionals.slice(slot);
      if (rest.length > 0) {
        rawValues[param.name] = rest;
        consumedPositionals = positionals.length;
      }
    } else if (param.cli?.variadic === "join") {
      const joined = positionals.slice(slot).join(" ").trim();
      if (joined.length > 0) {
        const set = setFlagValue(param, joined);
        if (!set.ok) return set;
        consumedPositionals = positionals.length;
      }
    } else if (positionals[slot] !== undefined) {
      const set = setFlagValue(param, positionals[slot]!);
      if (!set.ok) return set;
      consumedPositionals = Math.max(consumedPositionals, slot + 1);
    }
  }

  // Optional tab positional fallback (e.g. `loopin snapshot <tabId>`).
  if (
    entry.cliExtras?.tabPositionalFallback !== undefined &&
    tab === undefined &&
    positionals[entry.cliExtras.tabPositionalFallback] !== undefined
  ) {
    tab = positionals[entry.cliExtras.tabPositionalFallback];
    consumedPositionals = Math.max(consumedPositionals, entry.cliExtras.tabPositionalFallback + 1);
  }

  if (positionals.length > consumedPositionals) {
    return {
      ok: false,
      message: `Unexpected argument "${positionals[consumedPositionals]}".`,
    };
  }

  // Apply CLI fallback templates (e.g. element defaults to "element ${ref}").
  for (const param of entry.params) {
    if (rawValues[param.name] === undefined && param.cli?.defaultTemplate) {
      let missingDep = false;
      const expanded = param.cli.defaultTemplate.replace(/\$\{([a-zA-Z0-9_]+)\}/g, (_, key: string) => {
        const dep = rawValues[key];
        if (dep === undefined) {
          missingDep = true;
          return "";
        }
        return String(dep);
      });
      if (!missingDep && expanded) {
        rawValues[param.name] = expanded;
      }
    }
  }

  const validated = validateManifestParams(entry, tab !== undefined ? { ...rawValues, tab } : rawValues, {
    allowTab: allowTabFlag,
  });
  if (!validated.ok) return validated;

  return {
    ok: true,
    value: {
      params: validated.params,
      tab: validated.tab,
      outFile,
    },
  };
}

export function formatCliUsageLine(cmd: string, entry: CommandManifestEntry): string {
  const parts = [`${cmd} ${entry.cli}`];
  const positionals = entry.params
    .filter((p) => p.cli?.positional !== undefined)
    .sort((a, b) => a.cli!.positional! - b.cli!.positional!);
  for (const p of positionals) {
    const label = p.cli?.placeholder ?? `<${p.name}>`;
    parts.push(p.required || label.startsWith("[") ? label : `[${label}]`);
  }
  for (const p of entry.params) {
    if (p.cli?.positional !== undefined) continue;
    const flag = `--${cliFlagName(p)}`;
    const short = p.cli?.short ? `-${p.cli.short}|` : "";
    if (p.type === "boolean") {
      parts.push(`[${short}${flag}]`);
    } else {
      const ph = p.cli?.placeholder ?? `<${p.name}>`;
      const suffix = p.type === "string[]" ? "..." : "";
      parts.push(`[${short}${flag} ${ph}${suffix}]`);
    }
  }
  if (entry.cliExtras?.outFileFlag) {
    parts.push(`[--${entry.cliExtras.outFileFlag} <file>]`);
  }
  if (
    entry.execution.kind === "tab_rpc" ||
    (entry.execution.kind === "http" && entry.execution.bodyMode === "problem_report")
  ) {
    parts.push("[--tab <id>]");
  }
  return parts.join(" ");
}

export function formatCliCommandHelp(cmd: string, entry: CommandManifestEntry): string {
  const lines = [
    `Usage: ${formatCliUsageLine(cmd, entry)}`,
    "",
    entry.description,
  ];
  if (entry.params.length > 0) {
    lines.push("", "Arguments & options:");
    for (const p of entry.params) {
      const label =
        p.cli?.positional !== undefined
          ? p.cli.placeholder ?? `<${p.name}>`
          : `${p.cli?.short ? `-${p.cli.short}, ` : ""}--${cliFlagName(p)}${p.type === "boolean" ? "" : ` ${p.cli?.placeholder ?? `<${p.name}>`}`}`;
      lines.push(`  ${label.padEnd(28)} ${p.description}`);
    }
  }
  return lines.join("\n");
}

function renderTemplate(template: string, data: unknown): string {
  if (!data || typeof data !== "object") return template;
  const record = data as Record<string, unknown>;
  return template.replace(/\{\{([a-zA-Z0-9_.]+)\}\}/g, (_, path: string) => {
    let cur: unknown = record;
    for (const part of path.split(".")) {
      if (cur && typeof cur === "object" && part in cur) {
        cur = (cur as Record<string, unknown>)[part];
      } else {
        return "";
      }
    }
    return cur === null || cur === undefined ? "" : String(cur);
  });
}

export type UnifiedExecutionResult =
  | { kind: "command"; outcome: CommandOutcome; shareId?: string; listing?: SharedTabsListing }
  | { kind: "mcp_result"; result: CallToolResult }
  | { kind: "inventory"; report: BrowserInventoryReport }
  | { kind: "report_created"; report: CreateProblemReportResponse }
  | { kind: "http_json"; data: unknown; text: string };

export interface ManifestExecutionRuntime {
  runTabRpc(
    command: { type: string; [key: string]: unknown },
    tab?: string,
    options?: { signal?: AbortSignal },
  ): Promise<
    | { outcome: CommandOutcome; shareId?: string; listing?: SharedTabsListing }
    | { mcpResult: CallToolResult }
  >;
  runBrowserInventory(browser?: string): Promise<BrowserInventoryReport>;
  runBrowserCommand(command: BrowserActionCommand, browser?: string): Promise<CommandOutcome>;
  submitProblemReport?(input: ReportProblemInput): Promise<CreateProblemReportResponse>;
  runHttpRequest?(options: {
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    path: string;
    auth: "bearer" | "none";
    params: Record<string, unknown>;
  }): Promise<unknown>;
}

export async function executeManifestEntry(
  entry: CommandManifestEntry,
  input: { params: Record<string, unknown>; tab?: string; signal?: AbortSignal },
  runtime: ManifestExecutionRuntime,
): Promise<UnifiedExecutionResult> {
  const { execution } = entry;

  if (execution.kind === "tab_rpc") {
    const command = { type: execution.commandType, ...input.params };
    const res = await runtime.runTabRpc(command, input.tab, input.signal ? { signal: input.signal } : undefined);
    if ("mcpResult" in res) return { kind: "mcp_result", result: res.mcpResult };
    return { kind: "command", outcome: res.outcome, shareId: res.shareId, listing: res.listing };
  }

  if (execution.kind === "browser_rpc") {
    const browser = typeof input.params.browser === "string" ? input.params.browser : undefined;
    if (execution.commandType === "browser_inventory") {
      return { kind: "inventory", report: await runtime.runBrowserInventory(browser) };
    }
    if (execution.commandType === "browser_open_tab") {
      const command: BrowserActionCommand = {
        type: "browser_open_tab",
        url: String(input.params.url ?? ""),
        ...(input.params.foreground === true ? { foreground: true } : {}),
      };
      return { kind: "command", outcome: await runtime.runBrowserCommand(command, browser) };
    }
    if (execution.commandType === "browser_revoke_site") {
      const command: BrowserActionCommand = { type: "browser_revoke_site", site: String(input.params.site ?? "") };
      return { kind: "command", outcome: await runtime.runBrowserCommand(command, browser) };
    }
    if (execution.commandType === "browser_stop_site") {
      const command: BrowserActionCommand = { type: "browser_stop_site", site: String(input.params.site ?? "") };
      return { kind: "command", outcome: await runtime.runBrowserCommand(command, browser) };
    }
    throw new Error(`Unsupported browser RPC command: ${execution.commandType}`);
  }

  if (execution.bodyMode === "problem_report") {
    if (!runtime.submitProblemReport) {
      throw new Error("Problem reporting is not configured on this transport.");
    }
    const created = await runtime.submitProblemReport({
      summary: String(input.params.summary ?? ""),
      details: typeof input.params.details === "string" ? input.params.details : undefined,
      command: typeof input.params.command === "string" ? input.params.command : undefined,
      errorCode: typeof input.params.errorCode === "string" ? input.params.errorCode : undefined,
      errorMessage: typeof input.params.errorMessage === "string" ? input.params.errorMessage : undefined,
      tab: input.tab,
      includeTabUrl: input.params.includeTabUrl === true,
      includeSnapshot: input.params.includeSnapshot === true,
      includeScreenshot: input.params.includeScreenshot === true,
    });
    return { kind: "report_created", report: created };
  }

  if (!runtime.runHttpRequest) {
    throw new Error(`HTTP manifest command "${entry.cli}" is not supported on this transport.`);
  }
  const data = await runtime.runHttpRequest({
    method: execution.method,
    path: execution.path,
    auth: execution.auth,
    params: input.params,
  });
  const text = execution.responseTemplate
    ? renderTemplate(execution.responseTemplate, data)
    : typeof data === "string"
      ? data
      : JSON.stringify(data, null, 2);
  return { kind: "http_json", data, text };
}

export function formatUnifiedMcpResult(result: UnifiedExecutionResult): CallToolResult {
  switch (result.kind) {
    case "command":
      return formatCommandOutcome(result.outcome, result.listing);
    case "mcp_result":
      return result.result;
    case "inventory":
      return { ...textResult(formatBrowserInventory(result.report)), structuredContent: result.report };
    case "report_created":
      return { ...textResult(formatReportCreated(result.report)), structuredContent: result.report };
    case "http_json":
      return result.data && typeof result.data === "object" && !Array.isArray(result.data)
        ? { ...textResult(result.text), structuredContent: result.data as Record<string, unknown> }
        : textResult(result.text);
  }
}

export function registerManifestTools(
  server: McpServer,
  entries: readonly CommandManifestEntry[],
  options: {
    runtime: ManifestExecutionRuntime;
    tabParamDescription?: string;
  },
): void {
  for (const entry of entries) {
    const inputSchema = buildMcpInputSchema(entry, {
      tabParamDescription: options.tabParamDescription,
    });

    const outputSchema =
      entry.execution.kind === "browser_rpc" && entry.execution.commandType === "browser_inventory"
        ? BrowserInventoryReportSchema.shape
        : entry.execution.kind === "http" && entry.execution.bodyMode === "problem_report"
          ? CreateProblemReportResponseSchema.shape
          : undefined;

    server.registerTool(
      entry.id,
      {
        title: entry.title,
        description: entry.description,
        inputSchema,
        ...(outputSchema ? { outputSchema } : {}),
        annotations: {
          readOnlyHint: entry.readOnly,
          destructiveHint: entry.destructive,
        },
      },
      async (rawParams: Record<string, unknown>, extra?: { signal?: AbortSignal }) => {
        const validated = validateManifestParams(entry, rawParams, {
          tabParamDescription: options.tabParamDescription,
        });
        if (!validated.ok) return errorResult(`Error: ${validated.message}`);
        try {
          const result = await executeManifestEntry(
            entry,
            { ...validated, ...(extra?.signal ? { signal: extra.signal } : {}) },
            options.runtime,
          );
          return formatUnifiedMcpResult(result);
        } catch (err) {
          return errorResult(err instanceof Error ? err.message : String(err));
        }
      },
    );
  }
}
