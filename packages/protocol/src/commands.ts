import { z } from "zod";
import { TabGrantSchema } from "./grants";
import { BrowserInventoryResultSchema } from "./inventory";

// Field descriptions double as the MCP tool input docs (see @loopin/mcp-tools), so every
// transport documents a command the same way.
const elementField = (what = "element") =>
  z
    .string()
    .min(1)
    .describe(
      `Human-readable ${what} description, shown to the user next to the cursor (e.g. "Generate token")`,
    );
const refField = (what = "target") =>
  z.string().min(1).describe(`Exact ${what} element reference from the page snapshot`);

/** The longest wait that leaves a command time to act, load the page and answer within the relays' 20 s. */
export const PAGE_TEXT_WAIT_MAX_SEC = 15;
/** How long to wait for a text when the command does not say. */
export const TEXT_WAIT_DEFAULT_SEC = 8;
/** Default timeout when waiting for the user to grant access to a paused Chrome tab. */
export const ACCESS_WAIT_DEFAULT_SEC = 120;
/** Maximum timeout when waiting for the user to grant access to a paused Chrome tab. */
export const ACCESS_WAIT_MAX_SEC = 600;
/** Length of one browser-side long-poll slice while waiting for tab access. */
export const ACCESS_WAIT_SLICE_MS = 15_000;
/** Upper bound accepted by `tab:wait_access` for a single long-poll slice. */
export const ACCESS_WAIT_SLICE_MAX_MS = 30_000;

/** What a command that may lead to another page can wait for before it answers. */
const pageTextFields = {
  text: z.string().min(1).optional().describe("Answer as soon as the resulting page shows this text"),
  textGone: z.string().min(1).optional().describe("Answer once this text is gone from the resulting page"),
  time: z
    .number()
    .min(1)
    .max(PAGE_TEXT_WAIT_MAX_SEC)
    .optional()
    .describe("How long to wait for text/textGone, in seconds (default 8). Only together with one of them."),
};
const timeNeedsText = [
  (value: { text?: string; textGone?: string; time?: number }) =>
    value.time === undefined || Boolean(value.text || value.textGone),
  { message: "time requires text or textGone: it is how long to wait for them" },
] as const;

export const BrowserSnapshotCommandSchema = z.object({
  type: z.literal("browser_snapshot"),
  onlyInteractive: z
    .boolean()
    .optional()
    .describe("Only include interactive elements like buttons, links, inputs (default: false)"),
  includePatterns: z
    .array(z.string())
    .optional()
    .describe('Only include lines matching these patterns (e.g., ["button", "link", "textbox"])'),
  compact: z
    .boolean()
    .optional()
    .describe("Remove empty structural wrapper nodes (generic, group, rowgroup) to reduce tokens"),
  selector: z
    .string()
    .min(1)
    .optional()
    .describe("Scope snapshot to elements matching this CSS selector (covers all matches)"),
  depth: z
    .number()
    .int()
    .min(0)
    .max(50)
    .optional()
    .describe("Maximum accessibility tree depth to include"),
  delta: z
    .boolean()
    .optional()
    .describe("Return only a compact diff against the tab's previous snapshot"),
  full: z
    .boolean()
    .optional()
    .describe("Include the full page even when a modal dialog (aria-modal=true) is open"),
});

export const BrowserClickCommandSchema = z
  .object({
    type: z.literal("browser_click"),
    element: elementField(),
    ref: refField().optional(),
    selector: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Optional CSS selector fallback when an element is not exposed in the ARIA snapshot (e.g. icon-only buttons). Pass ref when available.",
      ),
    doubleClick: z
      .boolean()
      .optional()
      .describe("Whether to perform a double click instead of a single click"),
    ...pageTextFields,
  })
  .refine((val) => Boolean(val.ref || val.selector), {
    message: "Either ref or selector must be provided",
  })
  .refine(...timeNeedsText);

export const BrowserHoverCommandSchema = z.object({
  type: z.literal("browser_hover"),
  element: elementField(),
  ref: refField(),
});

export const BrowserDragCommandSchema = z.object({
  type: z.literal("browser_drag"),
  startElement: elementField("source element"),
  startRef: refField("source"),
  endElement: elementField("target element"),
  endRef: refField("target"),
});

export const BrowserSelectOptionCommandSchema = z.object({
  type: z.literal("browser_select_option"),
  element: elementField(),
  ref: refField(),
  values: z
    .array(z.string())
    .describe("Array of values to select in the dropdown. This can be a single value or multiple values."),
});

export const BrowserTypeCommandSchema = z.object({
  type: z.literal("browser_type"),
  element: elementField(),
  ref: refField(),
  text: z
    .string()
    .describe(
      "Text to set in the element (automatically focuses and replaces existing text; pass slowly=true to append character by character)",
    ),
  submit: z.boolean().optional().describe("Whether to submit entered text (press Enter after)"),
  slowly: z
    .boolean()
    .optional()
    .describe("Whether to type one character at a time (appends to existing text). Useful for triggering key handlers in the page."),
});

export const FormFieldSchema = z.object({
  name: z.string().min(1).optional().describe("Human-readable field name shown to the user"),
  ref: refField("field"),
  type: z
    .enum(["textbox", "checkbox", "radio", "combobox", "slider"])
    .describe("Field type: textbox, checkbox, radio, combobox, or slider"),
  value: z
    .union([z.string(), z.boolean(), z.number()])
    .describe("Value to set: string for textbox/combobox, boolean (or 'true'/'false') for checkbox/radio, number/string for slider"),
});
export type FormField = z.infer<typeof FormFieldSchema>;

export const BrowserFillFormCommandSchema = z.object({
  type: z.literal("browser_fill_form"),
  fields: z
    .array(FormFieldSchema)
    .min(1)
    .max(50)
    .describe("List of form fields (textboxes, checkboxes, radios, comboboxes, sliders) to fill in a single round-trip"),
});

export const BrowserPressKeyCommandSchema = z.object({
  type: z.literal("browser_press_key"),
  key: z
    .string()
    .min(1)
    .describe("Name of the key to press or a character to generate, such as `ArrowLeft` or `a`"),
});

const destinationField = z
  .string()
  .url()
  .refine((value) => {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  }, "Only http: and https: URLs are allowed")
  .describe("The http(s) URL to navigate to");

export const BrowserNavigateCommandSchema = z
  .object({ type: z.literal("browser_navigate"), url: destinationField, ...pageTextFields })
  .refine(...timeNeedsText);

export const BrowserOpenTabCommandSchema = z.object({
  type: z.literal("browser_open_tab"),
  url: destinationField,
  foreground: z
    .boolean()
    .optional()
    .describe(
      "Switch the user to the new tab. By default it opens in the background and the user keeps their place.",
    ),
});

export const BrowserNavigateBackCommandSchema = z
  .object({ type: z.literal("browser_navigate_back"), ...pageTextFields })
  .refine(...timeNeedsText);

export const BrowserNavigateForwardCommandSchema = z
  .object({ type: z.literal("browser_navigate_forward"), ...pageTextFields })
  .refine(...timeNeedsText);

export const BrowserTakeScreenshotCommandSchema = z
  .object({
    type: z.literal("browser_take_screenshot"),
    raw: z
      .boolean()
      .optional()
      .describe("Whether to return without compression (PNG format). Default is false (JPEG)."),
    element: elementField().optional(),
    ref: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Exact element reference from the page snapshot. If provided, the screenshot shows only that element (scrolled into view); otherwise the whole viewport.",
      ),
    foreground: z
      .boolean()
      .optional()
      .describe(
        "Allow briefly switching the user to this tab when the browser can only capture the visible tab (Chrome), then switching back. Without it, capturing a background tab in Chrome fails.",
      ),
  })
  .refine((val) => val.element === undefined || val.ref !== undefined, {
    message: "element requires ref: pass the ref of the element to capture",
  });

export const BrowserWaitForCommandSchema = z
  .object({
    type: z.literal("browser_wait_for"),
    access: z
      .boolean()
      .optional()
      .describe(
        "Wait until the user grants access to a paused tab in Chrome, then return its page snapshot and access scope",
      ),
    time: z
      .number()
      .min(0)
      .max(ACCESS_WAIT_MAX_SEC)
      .optional()
      .describe(
        "Time to wait in seconds when used alone (max 30), timeout for text/textGone (default 8, max 30), or timeout for access (default 120, max 600)",
      ),
    text: z.string().min(1).optional().describe("The text to wait for"),
    textGone: z.string().min(1).optional().describe("The text to wait for to disappear"),
  })
  .refine(
    (val) => val.access === true || val.time !== undefined || Boolean(val.text) || Boolean(val.textGone),
    {
      message: "Either access, time, text, or textGone must be provided",
    },
  )
  .refine((val) => val.access !== true || (!val.text && !val.textGone), {
    message: "access cannot be combined with text or textGone",
  })
  .refine((val) => val.access === true || val.time === undefined || val.time <= 30, {
    message: "time must be at most 30 seconds unless waiting for access",
  });

/** The page overlay, popup and toolbar tooltip show it whole, so it has to stay short. */
export const SCRIPT_DESCRIPTION_MAX_LENGTH = 80;

export const SCRIPT_DESCRIPTION_HELP =
  "Briefly tell the user what this script does, e.g. 'Highlighting section headings'. Visible in the browser. Omit sensitive data.";

/** What an agent's script does, in words for the user watching the tab: always one line of plain text. */
export const ScriptDescriptionSchema = z
  .string()
  .overwrite((value) => value.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim())
  .min(1)
  .max(SCRIPT_DESCRIPTION_MAX_LENGTH)
  .describe(SCRIPT_DESCRIPTION_HELP);

export const BrowserEvaluateCommandSchema = z.object({
  type: z.literal("browser_evaluate"),
  description: ScriptDescriptionSchema.optional(),
  function: z
    .string()
    .min(1)
    .describe("() => { /* code */ } or (element) => { /* code */ } when ref is provided"),
  element: elementField().optional(),
  ref: refField().optional(),
});

/** Max length of the summary shown to the user when the agent marks its work done. */
export const DONE_MESSAGE_MAX_LENGTH = 80;

export const BrowserDoneCommandSchema = z.object({
  type: z.literal("browser_done"),
  message: z
    .string()
    .min(1)
    .max(DONE_MESSAGE_MAX_LENGTH)
    .optional()
    .describe('Optional short summary shown to the user, e.g. "Token created" or "Draft saved"'),
});

/** Closes the tab it targets, which must be one the calling agent opened. */
export const BrowserCloseTabCommandSchema = z.object({
  type: z.literal("browser_close_tab"),
});

/** Stops sharing the tab it targets, whoever shared it. Only the user can share it again. */
export const BrowserUnshareTabCommandSchema = z.object({
  type: z.literal("browser_unshare_tab"),
});

/**
 * Finishes interacting with the tab it targets: removes the on-page pill and toolbar badge
 * immediately, and stops sharing the tab in Chrome while keeping any saved site grant.
 */
export const BrowserStopTabCommandSchema = z.object({
  type: z.literal("browser_stop_tab"),
});

export const BatchStepSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("click"),
      ref: z.string().min(1).optional(),
      selector: z.string().min(1).optional(),
      element: z.string().min(1).optional(),
      doubleClick: z.boolean().optional(),
    })
    .refine((v) => Boolean(v.ref || v.selector), { message: "click step requires ref or selector" }),
  z.object({
    action: z.literal("hover"),
    ref: z.string().min(1),
    element: z.string().min(1).optional(),
  }),
  z.object({
    action: z.literal("type"),
    ref: z.string().min(1),
    text: z.string(),
    element: z.string().min(1).optional(),
    submit: z.boolean().optional(),
    slowly: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("select"),
    ref: z.string().min(1),
    values: z.array(z.string()).min(1),
    element: z.string().min(1).optional(),
  }),
  z.object({
    action: z.literal("fill_form"),
    fields: z.array(FormFieldSchema).min(1).max(50),
  }),
  z.object({
    action: z.literal("press"),
    key: z.string().min(1),
  }),
  z
    .object({
      action: z.literal("wait"),
      time: z.number().min(0).max(15).optional(),
      text: z.string().min(1).optional(),
      textGone: z.string().min(1).optional(),
    })
    .refine((v) => v.time !== undefined || Boolean(v.text) || Boolean(v.textGone), {
      message: "wait step requires time, text, or textGone",
    }),
  z.object({
    action: z.literal("navigate"),
    url: destinationField,
  }),
]);
export type BatchStep = z.infer<typeof BatchStepSchema>;

export const BrowserBatchCommandSchema = z.object({
  type: z.literal("browser_batch"),
  steps: z
    .array(BatchStepSchema)
    .min(1)
    .max(30)
    .describe("Ordered list of actions to run in one round-trip, returning a single post-action snapshot/diff"),
  bail: z
    .boolean()
    .optional()
    .describe("Stop on the first failing step (default: true)"),
});

export const TabCommandSchema = z.discriminatedUnion("type", [
  BrowserSnapshotCommandSchema,
  BrowserClickCommandSchema,
  BrowserHoverCommandSchema,
  BrowserDragCommandSchema,
  BrowserSelectOptionCommandSchema,
  BrowserTypeCommandSchema,
  BrowserFillFormCommandSchema,
  BrowserPressKeyCommandSchema,
  BrowserBatchCommandSchema,
  BrowserNavigateCommandSchema,
  BrowserNavigateBackCommandSchema,
  BrowserNavigateForwardCommandSchema,
  BrowserTakeScreenshotCommandSchema,
  BrowserWaitForCommandSchema,
  BrowserEvaluateCommandSchema,
  BrowserDoneCommandSchema,
  BrowserCloseTabCommandSchema,
  BrowserUnshareTabCommandSchema,
  BrowserStopTabCommandSchema,
]);

export type TabCommand = z.infer<typeof TabCommandSchema>;

/** A command after which the agent no longer interacts with the tab it targets. */
type EndingCommand = Extract<
  TabCommand,
  { type: "browser_close_tab" | "browser_unshare_tab" | "browser_stop_tab" }
>;
/** A command that runs in the tab's page, rather than on the tab itself. */
export type PageCommand = Exclude<TabCommand, EndingCommand>;

export function isPageCommand(command: TabCommand): command is PageCommand {
  return (
    command.type !== "browser_close_tab" &&
    command.type !== "browser_unshare_tab" &&
    command.type !== "browser_stop_tab"
  );
}

/** A text that a page should show, or no longer show, before a command answers. */
export interface TextWait {
  text?: string;
  textGone?: string;
  /** How long to wait for it, in seconds. */
  time?: number;
}

/** What `command` waits for on the page that its own action leads to, if anything. */
export function pageTextWait(command: AgentCommand): TextWait | null {
  switch (command.type) {
    case "browser_click":
    case "browser_navigate":
    case "browser_navigate_back":
    case "browser_navigate_forward": {
      const { text, textGone, time } = command;
      return text || textGone ? { text, textGone, time } : null;
    }
    default:
      return null;
  }
}

/** Why `command` cannot be sent as it is, or null. A command this release does not know passes. */
export function invalidTabCommand(command: { type: string }): CommandError | null {
  if (!TabCommandSchema.options.some((schema) => schema.shape.type.value === command.type)) return null;
  const { error } = TabCommandSchema.safeParse(command);
  return error ? { code: "INVALID_COMMAND", message: error.issues.map((issue) => issue.message).join("; ") } : null;
}

/** Whether `command` needs access to the tab's current page, and so fails while access is paused. */
export function needsPageAccess(command: TabCommand): boolean {
  if (command.type === "browser_wait_for" && command.access === true) return false;
  return command.type !== "browser_navigate" && isPageCommand(command);
}

export type BrowserOpenTabCommand = z.infer<typeof BrowserOpenTabCommandSchema>;

/**
 * Removes the saved grant of one site and stops sharing every tab on it. There is no command that
 * grants, restores or widens access: only the user does that, in the browser.
 */
export const BrowserRevokeSiteCommandSchema = z.object({
  type: z.literal("browser_revoke_site"),
  site: z.string().min(1).max(2_048),
});
export type BrowserRevokeSiteCommand = z.infer<typeof BrowserRevokeSiteCommandSchema>;

/**
 * Finishes interacting with every shared tab on one website: removes their on-page pills and
 * toolbar badges immediately, and stops sharing them in Chrome while keeping saved site grants.
 */
export const BrowserStopSiteCommandSchema = z.object({
  type: z.literal("browser_stop_site"),
  site: z.string().min(1).max(2_048),
});
export type BrowserStopSiteCommand = z.infer<typeof BrowserStopSiteCommandSchema>;

export const BrowserCommandSchema = z.discriminatedUnion("type", [
  BrowserOpenTabCommandSchema,
  BrowserRevokeSiteCommandSchema,
  BrowserStopSiteCommandSchema,
  z.object({ type: z.literal("browser_inventory") }),
]);
export type BrowserCommand = z.infer<typeof BrowserCommandSchema>;
/** A browser command that changes something, and so runs in one chosen browser. */
export type BrowserActionCommand = Exclude<BrowserCommand, { type: "browser_inventory" }>;
export const BrowserCommandRequestSchema = z.object({
  type: z.literal("browser:command"),
  command: BrowserCommandSchema,
});

export const AgentCommandSchema = z.discriminatedUnion("type", [
  ...TabCommandSchema.options,
  ...BrowserCommandSchema.options,
]);
export type AgentCommand = z.infer<typeof AgentCommandSchema>;

export const SnapshotResultSchema = z.object({
  type: z.literal("snapshot"),
  url: z.string(),
  title: z.string(),
  yaml: z.string(),
  grant: TabGrantSchema.optional(),
  /**
   * Whether the page came to match the `text`/`textGone` of a command that acts on it. Agents
   * before 0.16.0 drop those options, and so never set this.
   */
  textMatched: z.boolean().optional(),
  note: z.string().optional(),
});

export const ScreenshotResultSchema = z.object({
  type: z.literal("screenshot"),
  mimeType: z.enum(["image/png", "image/jpeg"]),
  base64: z.string(),
  /** The element shown, when the command named one; agents before 0.8.0 never set it. */
  ref: z.string().optional(),
  note: z.string().optional(),
});

export const EvaluateResultSchema = z.object({
  type: z.literal("evaluate"),
  valueJson: z.string(),
});

export const NavigatedResultSchema = z.object({
  type: z.literal("navigated"),
  url: z.string().optional(),
  activeTabGrantRevoked: z.literal(true),
  note: z.string(),
});

export const TabOpenedResultSchema = z.object({
  type: z.literal("tab_opened"),
  tabId: z.number().int().positive(),
  shareId: z.string().min(2),
  activeTabGranted: z.boolean(),
  note: z.string(),
});

export const DoneResultSchema = z.object({
  type: z.literal("done"),
});

export const TabClosedResultSchema = z.object({
  type: z.literal("tab_closed"),
  shareId: z.string().min(2),
});

/** What an agent gave up, and what it can still reach, as the browser reports it afterwards. */
export const AccessRevokedResultSchema = z.object({
  type: z.literal("access_revoked"),
  /** The site's host, when access was removed for a site rather than for one tab. */
  site: z.string().optional(),
  /** Saved grants removed, as host patterns. */
  removedGrants: z.array(z.string()),
  /** Share IDs of the tabs no longer shared. */
  unsharedTabs: z.array(z.string()),
  remaining: z.object({
    savedGrants: z.array(z.string()),
    sharedTabs: z.array(z.string()),
  }),
});
export type AccessRevokedResult = z.infer<typeof AccessRevokedResultSchema>;

/** What an agent stopped interacting with: overlay pills and toolbar badges cleared immediately. */
export const StoppedResultSchema = z.object({
  type: z.literal("stopped"),
  /** The site's host, when stopping interaction with a site rather than one tab. */
  site: z.string().optional(),
  /** Share IDs of the tabs whose overlay and activity badge were cleared. */
  stoppedTabs: z.array(z.string()),
  /** Share IDs of the tabs that were also unshared (Chrome / chosen-tab browsers). */
  unsharedTabs: z.array(z.string()),
});
export type StoppedResult = z.infer<typeof StoppedResultSchema>;

/** Returned when access to a paused tab is granted and no snapshot was attached. */
export const AccessGrantedResultSchema = z.object({
  type: z.literal("access_granted"),
  shareId: z.string().min(2),
  url: z.string().optional(),
  title: z.string().optional(),
  grant: TabGrantSchema.optional(),
  note: z.string().optional(),
});
export type AccessGrantedResult = z.infer<typeof AccessGrantedResultSchema>;

export const TabCommandResultSchema = z.discriminatedUnion("type", [
  SnapshotResultSchema,
  ScreenshotResultSchema,
  EvaluateResultSchema,
  NavigatedResultSchema,
  DoneResultSchema,
  TabClosedResultSchema,
  AccessRevokedResultSchema,
  StoppedResultSchema,
  AccessGrantedResultSchema,
]);

export type TabCommandResult = z.infer<typeof TabCommandResultSchema>;

export type TabOpenedResult = z.infer<typeof TabOpenedResultSchema>;
export const AgentCommandResultSchema = z.discriminatedUnion("type", [
  ...TabCommandResultSchema.options,
  TabOpenedResultSchema,
  BrowserInventoryResultSchema,
]);
export type AgentCommandResult = z.infer<typeof AgentCommandResultSchema>;

export const CommandErrorCodeSchema = z.enum([
  "ACTIVE_TAB_REQUIRED",
  "E2EE_REQUIRED",
  "UPGRADE_REQUIRED",
  "RESTRICTED_URL",
  "TAB_NOT_FOUND",
  "TAB_NOT_OWNED",
  "ELEMENT_NOT_FOUND",
  "EXTENSION_OFFLINE",
  "EXTENSION_DISCONNECTED",
  "COMMAND_TIMEOUT",
  "INVALID_COMMAND",
  "EVAL_ERROR",
  "EXECUTION_FAILED",
]);

export type CommandErrorCode = z.infer<typeof CommandErrorCodeSchema>;

export const CommandErrorSchema = z.object({
  code: CommandErrorCodeSchema,
  message: z.string(),
});

export type CommandError = z.infer<typeof CommandErrorSchema>;

export const ExecuteCommandRequestSchema = z.object({
  tabKey: z.string().min(1).optional(),
  timeoutMs: z.number().int().min(1_000).max(60_000).optional(),
  command: TabCommandSchema,
});

export type ExecuteCommandRequest = z.infer<typeof ExecuteCommandRequestSchema>;
