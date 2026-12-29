import { z } from "zod";

export const COMMAND_MANIFEST_VERSION = 1 as const;

const SAFE_RELATIVE_PATH_PATTERN = /^\/(?!\/)[A-Za-z0-9._~/%-]*$/;

export const CommandParamCliBindingSchema = z.object({
  /** Flag name without leading dashes (e.g. "interactive", "text-gone"). Defaults to kebab-case of param name. */
  flag: z
    .string()
    .regex(/^[a-z][a-z0-9-]*$/)
    .optional(),
  /** Single-character short flag (e.g. "m"). */
  short: z
    .string()
    .regex(/^[a-zA-Z]$/)
    .optional(),
  /** Additional long flag aliases without leading dashes (e.g. ["message"]). */
  aliases: z.array(z.string().regex(/^[a-z][a-z0-9-]*$/)).optional(),
  /** Zero-based positional slot for CLI usage. */
  positional: z.number().int().min(0).optional(),
  /** Consumes remaining positionals: "join" joins with spaces into a string; "array" collects string[]. */
  variadic: z.enum(["join", "array"]).optional(),
  /** Placeholder shown in CLI usage/help (e.g. "<ref>", "<url>"). */
  placeholder: z.string().min(1).max(32).optional(),
  /** Allow "-" to read the string value from stdin on the CLI. */
  allowStdin: z.boolean().optional(),
  /** CLI fallback value template using ${paramName} substitution (e.g. "element ${ref}"). */
  defaultTemplate: z.string().min(1).max(128).optional(),
});
export type CommandParamCliBinding = z.infer<typeof CommandParamCliBindingSchema>;

export const CommandParamSpecSchema = z.object({
  name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*$/),
  type: z.enum(["string", "number", "boolean", "string[]", "form_fields", "batch_steps"]),
  description: z.string().min(1).max(1000),
  required: z.boolean().optional(),
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  enum: z.array(z.string().min(1)).min(1).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  minLength: z.number().int().min(0).optional(),
  maxLength: z.number().int().min(1).optional(),
  trim: z.boolean().optional(),
  /** Extra format validation for string fields. */
  format: z.enum(["http_url", "browser_prefix"]).optional(),
  cli: CommandParamCliBindingSchema.optional(),
});
export type CommandParamSpec = z.infer<typeof CommandParamSpecSchema>;

export const CommandRuleSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("require_any"),
    fields: z.array(z.string().min(1)).min(2),
    message: z.string().min(1),
  }),
  z.object({
    kind: z.literal("requires"),
    field: z.string().min(1),
    requires: z.string().min(1),
    message: z.string().min(1),
  }),
]);
export type CommandRule = z.infer<typeof CommandRuleSchema>;

export const HttpPathSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (p) => SAFE_RELATIVE_PATH_PATTERN.test(p) && !p.includes(".."),
    "Manifest HTTP path must be a safe relative path starting with /",
  );

export const CommandExecutionSpecSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("tab_rpc"),
    /** Protocol command `type` sent to the browser agent (over E2EE or UserDO). */
    commandType: z.string().regex(/^[a-z][a-z0-9_]*$/),
    /** Expose `tab` parameter on MCP (CLI always supports `--tab <id>` for tab_rpc). */
    mcpTargetsTab: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("browser_rpc"),
    commandType: z.string().regex(/^[a-z][a-z0-9_]*$/),
    acceptsBrowserArg: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("http"),
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
    path: HttpPathSchema,
    auth: z.enum(["bearer", "none"]).default("bearer"),
    /**
     * How validated input parameters are mapped to the HTTP request:
     * - "params": JSON body (or query params for GET) containing the validated params directly.
     * - "problem_report": Builds a CreateProblemReportRequest with safe diagnostics and strictly opt-in page attachments.
     */
    bodyMode: z.enum(["params", "problem_report"]).default("params"),
    /**
     * Optional template rendered from top-level response fields using `{{field}}` placeholders.
     * Falls back to `report_created` formatting for problem reports, or pretty JSON.
     */
    responseTemplate: z.string().max(500).optional(),
  }),
]);
export type CommandExecutionSpec = z.infer<typeof CommandExecutionSpecSchema>;

export const CommandCliExtrasSchema = z.object({
  /** Allow a positional fallback for `--tab` at this index (e.g. `loopin snapshot <tab>`). */
  tabPositionalFallback: z.number().int().min(0).optional(),
  /** CLI-only file output flag name (e.g. "out" for screenshot). */
  outFileFlag: z.string().regex(/^[a-z][a-z0-9-]*$/).optional(),
  /** Special help handler (e.g. `eval --help` shows connected browser evaluation APIs). */
  helpKind: z.enum(["evaluation_api"]).optional(),
});
export type CommandCliExtras = z.infer<typeof CommandCliExtrasSchema>;

export const CommandManifestEntrySchema = z.object({
  /** Canonical MCP tool name (e.g. "browser_click", "report_problem"). */
  id: z.string().regex(/^[a-z][a-z0-9_]*$/),
  /** CLI subcommand name (e.g. "click", "report"). */
  cli: z.string().regex(/^[a-z][a-z0-9-]*$/),
  /** Section grouping for CLI help output. */
  category: z.enum(["browser", "reporting", "server"]).default("server"),
  title: z.string().min(1).max(120),
  description: z.string().min(1).max(2000),
  readOnly: z.boolean().default(false),
  destructive: z.boolean().default(false),
  params: z.array(CommandParamSpecSchema).default([]),
  rules: z.array(CommandRuleSchema).optional(),
  execution: CommandExecutionSpecSchema,
  cliExtras: CommandCliExtrasSchema.optional(),
});
export type CommandManifestEntry = z.infer<typeof CommandManifestEntrySchema>;

export const CommandManifestSchema = z.object({
  version: z.literal(COMMAND_MANIFEST_VERSION),
  commands: z.array(CommandManifestEntrySchema).max(200),
});
export type CommandManifest = z.infer<typeof CommandManifestSchema>;
