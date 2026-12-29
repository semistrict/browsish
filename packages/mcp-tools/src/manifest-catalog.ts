import {
  ACCESS_WAIT_MAX_SEC,
  COMMAND_MANIFEST_VERSION,
  DONE_MESSAGE_MAX_LENGTH,
  MAX_REPORT_DETAILS_CHARS,
  MAX_REPORT_ERROR_MESSAGE_CHARS,
  MAX_REPORT_SUMMARY_CHARS,
  PAGE_TEXT_WAIT_MAX_SEC,
  SCRIPT_DESCRIPTION_HELP,
  SCRIPT_DESCRIPTION_MAX_LENGTH,
  type CommandManifest,
  type CommandManifestEntry,
  type CommandParamSpec,
} from "@loopin/protocol";
import { EVALUATION_API_URI } from "./evaluation";

const elementParam = (
  name: string,
  what = "element",
  flag = "element",
  refVar = "ref",
  required = true,
): CommandParamSpec => ({
  name,
  type: "string",
  description: `Human-readable ${what} description, shown to the user next to the cursor (e.g. "Generate token")`,
  required,
  minLength: 1,
  cli: {
    flag,
    placeholder: "<desc>",
    ...(required ? { defaultTemplate: `element \${${refVar}}` } : {}),
  },
});

const refParam = (
  name: string,
  what = "target",
  positional?: number,
  required = true,
): CommandParamSpec => ({
  name,
  type: "string",
  description: `Exact ${what} element reference from the page snapshot`,
  required,
  minLength: 1,
  cli: {
    flag: name === "ref" ? "ref" : undefined,
    positional,
    placeholder: `<${name}>`,
  },
});

/** What a command that may lead to another page can wait for before it answers. */
const pageTextParams: CommandParamSpec[] = [
  {
    name: "text",
    type: "string",
    description: "Answer as soon as the resulting page shows this text",
    minLength: 1,
    cli: { flag: "text", placeholder: "<str>" },
  },
  {
    name: "textGone",
    type: "string",
    description: "Answer once this text is gone from the resulting page",
    minLength: 1,
    cli: { flag: "text-gone", placeholder: "<str>" },
  },
  {
    name: "time",
    type: "number",
    description: "How long to wait for text/textGone, in seconds (default 8). Only together with one of them.",
    min: 1,
    max: PAGE_TEXT_WAIT_MAX_SEC,
    cli: { flag: "time", placeholder: "<sec>" },
  },
];

export const BROWSER_MANIFEST_ENTRIES: readonly CommandManifestEntry[] = [
  {
    id: "browser_inventory",
    cli: "inventory",
    category: "browser",
    title: "Inspect browser access and open tabs",
    description:
      "List connected browsers, saved site grants, live domains, open tabs and recently closed shared tabs. Unshared tabs show position only. Does not change tab selection.",
    readOnly: true,
    destructive: false,
    params: [
      {
        name: "browser",
        type: "string",
        description: "ID from browser_list. Omit for all connected browsers.",
        format: "browser_prefix",
        cli: { flag: "browser", placeholder: "<id>" },
      },
    ],
    execution: { kind: "browser_rpc", commandType: "browser_inventory", acceptsBrowserArg: true },
  },
  {
    id: "browser_open_tab",
    cli: "open",
    category: "browser",
    title: "Open a new tab",
    description:
      "Open a new HTTP(S) tab in a connected browser and make it your current tab. It opens in the background, so the user keeps their place. No shared tab is needed. If Chrome pauses the tab for site approval, wait with browser_wait_for (access=true) / `loopin wait --access`, which returns a snapshot as soon as the user approves.",
    readOnly: false,
    destructive: false,
    params: [
      {
        name: "url",
        type: "string",
        description: "The http(s) URL to navigate to",
        required: true,
        format: "http_url",
        cli: { positional: 0, placeholder: "<url>" },
      },
      {
        name: "browser",
        type: "string",
        description: "ID from browser_list. Required when multiple browsers are connected.",
        format: "browser_prefix",
        cli: { flag: "browser", placeholder: "<id>" },
      },
      {
        name: "foreground",
        type: "boolean",
        description:
          "Switch the user to the new tab. Only when they asked to see it: it interrupts whatever they are doing (default: false)",
        cli: { flag: "foreground" },
      },
    ],
    execution: { kind: "browser_rpc", commandType: "browser_open_tab", acceptsBrowserArg: true },
  },
  {
    id: "browser_close_tab",
    cli: "close",
    category: "browser",
    title: "Close a tab you opened",
    description:
      "Close a tab you opened with browser_open_tab once it is no longer needed (defaults to the current shared tab). Tabs the user or another agent opened cannot be closed.",
    readOnly: false,
    destructive: true,
    params: [],
    execution: { kind: "tab_rpc", commandType: "browser_close_tab", mcpTargetsTab: true },
    cliExtras: { tabPositionalFallback: 0 },
  },
  {
    id: "browser_stop_tab",
    cli: "stop",
    category: "browser",
    title: "Stop interacting with a tab",
    description:
      "Finish interacting with a tab so the on-page loopin pill and toolbar badge disappear right away (defaults to the current shared tab). Leaves the tab open and keeps any saved site access. In Chrome this also stops sharing the tab.",
    readOnly: false,
    destructive: false,
    params: [],
    execution: { kind: "tab_rpc", commandType: "browser_stop_tab", mcpTargetsTab: true },
    cliExtras: { tabPositionalFallback: 0 },
  },
  {
    id: "browser_stop_site",
    cli: "stop-site",
    category: "browser",
    title: "Stop interacting with a site",
    description:
      "Finish interacting with every shared tab on a website so their on-page loopin pills and toolbar badges disappear right away. Leaves the tabs open and keeps any saved site access (unlike browser_revoke_site, which deletes saved permissions).",
    readOnly: false,
    destructive: false,
    params: [
      {
        name: "site",
        type: "string",
        description: "The site's host or URL, e.g. github.com",
        required: true,
        minLength: 1,
        cli: { positional: 0, placeholder: "<site>" },
      },
      {
        name: "browser",
        type: "string",
        description: "ID from browser_list. Required when multiple browsers are connected.",
        format: "browser_prefix",
        cli: { flag: "browser", placeholder: "<id>" },
      },
    ],
    execution: { kind: "browser_rpc", commandType: "browser_stop_site", acceptsBrowserArg: true },
  },
  {
    id: "browser_unshare_tab",
    cli: "unshare",
    category: "browser",
    title: "Stop sharing a tab",
    description:
      "Stop sharing a tab with every agent, only when the user asks you to give up access to it (defaults to the current shared tab). The tab stays open. Only the user can share it again. A saved grant of its site stays: remove that with browser_revoke_site.",
    readOnly: false,
    destructive: true,
    params: [],
    execution: { kind: "tab_rpc", commandType: "browser_unshare_tab", mcpTargetsTab: true },
    cliExtras: { tabPositionalFallback: 0 },
  },
  {
    id: "browser_revoke_site",
    cli: "revoke",
    category: "browser",
    title: "Remove access to a site",
    description:
      "Remove the user's saved grant for a site and stop sharing every tab on it, for every agent. Use it only when the user asks you to give up access. Only the user can grant it again. Fails if the browser still holds the grant.",
    readOnly: false,
    destructive: true,
    params: [
      {
        name: "site",
        type: "string",
        description: "The site's host or URL, e.g. app.example.com",
        required: true,
        minLength: 1,
        cli: { positional: 0, placeholder: "<site>" },
      },
      {
        name: "browser",
        type: "string",
        description: "ID from browser_list. Required when multiple browsers are connected.",
        format: "browser_prefix",
        cli: { flag: "browser", placeholder: "<id>" },
      },
    ],
    execution: { kind: "browser_rpc", commandType: "browser_revoke_site", acceptsBrowserArg: true },
  },
  {
    id: "browser_snapshot",
    cli: "snapshot",
    category: "browser",
    title: "Page snapshot",
    description:
      "Capture accessibility snapshot of a shared tab (defaults to the current shared tab), this is better than screenshot",
    readOnly: true,
    destructive: false,
    params: [
      {
        name: "onlyInteractive",
        type: "boolean",
        description: "Only include interactive elements like buttons, links, inputs (default: false)",
        cli: { flag: "interactive", short: "i" },
      },
      {
        name: "compact",
        type: "boolean",
        description: "Remove empty structural wrapper nodes (generic, group, rowgroup) to reduce tokens",
        cli: { flag: "compact", short: "c" },
      },
      {
        name: "selector",
        type: "string",
        description: "Scope snapshot to elements matching this CSS selector (covers all matches)",
        minLength: 1,
        cli: { flag: "selector", short: "s", placeholder: "<css>" },
      },
      {
        name: "depth",
        type: "number",
        description: "Limit accessibility tree depth",
        min: 0,
        max: 50,
        cli: { flag: "depth", short: "d", placeholder: "<n>" },
      },
      {
        name: "delta",
        type: "boolean",
        description: "Return only changes since the tab's last snapshot",
        cli: { flag: "delta" },
      },
      {
        name: "full",
        type: "boolean",
        description: "Include the full page even when a modal dialog (aria-modal=true) is open",
        cli: { flag: "full" },
      },
      {
        name: "includePatterns",
        type: "string[]",
        description: 'Only include lines matching these patterns (e.g., ["button", "link", "textbox"])',
        cli: { flag: "include", placeholder: "<pat>" },
      },
    ],
    execution: { kind: "tab_rpc", commandType: "browser_snapshot", mcpTargetsTab: true },
    cliExtras: { tabPositionalFallback: 0 },
  },
  {
    id: "browser_click",
    cli: "click",
    category: "browser",
    title: "Click",
    description:
      "Perform click on a web page using a snapshot ref (preferred) or a CSS selector fallback when an element is not exposed in the ARIA snapshot",
    readOnly: false,
    destructive: true,
    params: [
      elementParam("element"),
      refParam("ref", "target", 0, false),
      {
        name: "selector",
        type: "string",
        description:
          "Optional CSS selector fallback when an element has no ARIA snapshot ref (e.g. icon-only buttons). Pass ref when available.",
        minLength: 1,
        cli: { flag: "selector", placeholder: "<css>" },
      },
      {
        name: "doubleClick",
        type: "boolean",
        description: "Whether to perform a double click instead of a single click",
        cli: { flag: "double" },
      },
      ...pageTextParams,
    ],
    rules: [
      {
        kind: "require_any",
        fields: ["ref", "selector"],
        message: "Either ref or selector must be provided",
      },
    ],
    execution: { kind: "tab_rpc", commandType: "browser_click" },
  },
  {
    id: "browser_hover",
    cli: "hover",
    category: "browser",
    title: "Hover mouse",
    description: "Hover over element on page",
    readOnly: true,
    destructive: false,
    params: [elementParam("element"), refParam("ref", "target", 0)],
    execution: { kind: "tab_rpc", commandType: "browser_hover" },
  },
  {
    id: "browser_drag",
    cli: "drag",
    category: "browser",
    title: "Drag mouse",
    description: "Perform drag and drop between two elements",
    readOnly: false,
    destructive: true,
    params: [
      elementParam("startElement", "source element", "start-element", "startRef"),
      refParam("startRef", "source", 0),
      elementParam("endElement", "target element", "end-element", "endRef"),
      refParam("endRef", "target", 1),
    ],
    execution: { kind: "tab_rpc", commandType: "browser_drag" },
  },
  {
    id: "browser_select_option",
    cli: "select-option",
    category: "browser",
    title: "Select option",
    description: "Select an option in a dropdown",
    readOnly: false,
    destructive: true,
    params: [
      elementParam("element"),
      refParam("ref", "target", 0),
      {
        name: "values",
        type: "string[]",
        description: "Array of values to select in the dropdown. This can be a single value or multiple values.",
        required: true,
        cli: { positional: 1, variadic: "array", placeholder: "<val...>" },
      },
    ],
    execution: { kind: "tab_rpc", commandType: "browser_select_option" },
  },
  {
    id: "browser_type",
    cli: "type",
    category: "browser",
    title: "Type text",
    description:
      "Replace text in an editable element (automatically focuses and clears existing text; pass slowly=true to append character by character)",
    readOnly: false,
    destructive: true,
    params: [
      elementParam("element"),
      refParam("ref", "target", 0),
      {
        name: "text",
        type: "string",
        description:
          "Text to set in the element (replaces existing value unless slowly=true)",
        required: true,
        cli: { positional: 1, variadic: "join", placeholder: "<text>" },
      },
      {
        name: "submit",
        type: "boolean",
        description: "Whether to submit entered text (press Enter after)",
        cli: { flag: "submit" },
      },
      {
        name: "slowly",
        type: "boolean",
        description: "Whether to type one character at a time (appends to existing text). Useful for triggering key handlers in the page.",
        cli: { flag: "slowly" },
      },
    ],
    execution: { kind: "tab_rpc", commandType: "browser_type" },
  },
  {
    id: "browser_fill_form",
    cli: "fill-form",
    category: "browser",
    title: "Fill multiple form fields",
    description:
      "Fill multiple form fields (textboxes, checkboxes, radios, comboboxes, sliders) in one round-trip and return a single post-action snapshot diff. Much faster than calling click/type/select one by one.",
    readOnly: false,
    destructive: true,
    params: [
      {
        name: "fields",
        type: "form_fields",
        description:
          'Array of form fields to fill: [{ ref, type: "textbox"|"checkbox"|"radio"|"combobox"|"slider", value, name? }]',
        required: true,
        cli: { positional: 0, variadic: "join", placeholder: "<json-fields>", allowStdin: true },
      },
    ],
    execution: { kind: "tab_rpc", commandType: "browser_fill_form" },
  },
  {
    id: "browser_batch",
    cli: "batch",
    category: "browser",
    title: "Run multiple actions in one round-trip",
    description:
      'Execute an ordered list of actions (click, type, select, fill_form, press, hover, wait, navigate) in one browser round-trip and return a single post-action snapshot diff. Accepts JSON objects (`[{"action":"type","ref":"e3","text":"hi"},{"action":"click","ref":"e5"}]`) or shorthand arrays (`[["type","e3","hi"],["click","e5"]]`), or `-` to read JSON from stdin.',
    readOnly: false,
    destructive: true,
    params: [
      {
        name: "steps",
        type: "batch_steps",
        description: "Ordered array of action steps to execute sequentially in one round-trip",
        required: true,
        cli: { positional: 0, variadic: "join", placeholder: "<json-steps>", allowStdin: true },
      },
      {
        name: "bail",
        type: "boolean",
        description: "Stop on the first failing step (default: true)",
        cli: { flag: "bail" },
      },
    ],
    execution: { kind: "tab_rpc", commandType: "browser_batch" },
  },
  {
    id: "browser_press_key",
    cli: "press",
    category: "browser",
    title: "Press a key",
    description: "Press a key on the keyboard",
    readOnly: false,
    destructive: true,
    params: [
      {
        name: "key",
        type: "string",
        description: "Name of the key to press or a character to generate, such as `ArrowLeft` or `a`",
        required: true,
        minLength: 1,
        cli: { positional: 0, placeholder: "<key>" },
      },
    ],
    execution: { kind: "tab_rpc", commandType: "browser_press_key" },
  },
  {
    id: "browser_navigate",
    cli: "navigate",
    category: "browser",
    title: "Navigate to a URL",
    description:
      "Navigate the shared tab to an http(s) URL (same-origin navigations keep activeTab access and return a fresh snapshot once the page stops changing, or after a few seconds; cross-origin navigations pause access unless the destination has a site grant)",
    readOnly: false,
    destructive: true,
    params: [
      {
        name: "url",
        type: "string",
        description: "The http(s) URL to navigate to",
        required: true,
        format: "http_url",
        cli: { positional: 0, placeholder: "<url>" },
      },
      ...pageTextParams,
    ],
    execution: { kind: "tab_rpc", commandType: "browser_navigate" },
  },
  {
    id: "browser_navigate_back",
    cli: "back",
    category: "browser",
    title: "Go back",
    description: "Go back to the previous page",
    readOnly: true,
    destructive: false,
    params: pageTextParams,
    execution: { kind: "tab_rpc", commandType: "browser_navigate_back" },
  },
  {
    id: "browser_navigate_forward",
    cli: "forward",
    category: "browser",
    title: "Go forward",
    description: "Go forward to the next page",
    readOnly: true,
    destructive: false,
    params: pageTextParams,
    execution: { kind: "tab_rpc", commandType: "browser_navigate_forward" },
  },
  {
    id: "browser_take_screenshot",
    cli: "screenshot",
    category: "browser",
    title: "Take a screenshot",
    description:
      "Take a screenshot of the current shared tab viewport, or of one element when given its ref. You can't perform actions based on the screenshot, use browser_snapshot for actions.",
    readOnly: true,
    destructive: false,
    params: [
      {
        name: "raw",
        type: "boolean",
        description: "Whether to return without compression (PNG format). Default is false (JPEG).",
        cli: { flag: "raw" },
      },
      elementParam("element", "element", "element", "ref", false),
      {
        name: "ref",
        type: "string",
        description:
          "Exact element reference from the page snapshot. If provided, the screenshot shows only that element (scrolled into view); otherwise the whole viewport.",
        minLength: 1,
        cli: { flag: "ref", placeholder: "<ref>" },
      },
      {
        name: "foreground",
        type: "boolean",
        description:
          "Allow briefly switching the user to this tab and back. Chrome can only capture the visible tab, so a background tab needs this. It interrupts the user: prefer browser_snapshot (default: false)",
        cli: { flag: "foreground" },
      },
    ],
    rules: [
      {
        kind: "requires",
        field: "element",
        requires: "ref",
        message: "element requires ref: pass the ref of the element to capture",
      },
    ],
    execution: { kind: "tab_rpc", commandType: "browser_take_screenshot" },
    cliExtras: { outFileFlag: "out" },
  },
  {
    id: "browser_wait_for",
    cli: "wait",
    category: "browser",
    title: "Wait for",
    description:
      "Wait for the user to grant access to a paused Chrome tab (access=true), for text to appear or disappear, or for a specified time to pass",
    readOnly: true,
    destructive: false,
    params: [
      {
        name: "access",
        type: "boolean",
        description:
          "Wait until the user grants temporary or saved access to a paused tab in Chrome, then return its snapshot and access scope",
        cli: { flag: "access" },
      },
      {
        name: "time",
        type: "number",
        description:
          "Time to wait in seconds when used alone (max 30), timeout for text/textGone (default 8, max 30), or timeout for access (default 120, max 600)",
        min: 0,
        max: ACCESS_WAIT_MAX_SEC,
        cli: { flag: "time", aliases: ["timeout"], placeholder: "<sec>" },
      },
      {
        name: "text",
        type: "string",
        description: "The text to wait for",
        minLength: 1,
        cli: { flag: "text", placeholder: "<str>" },
      },
      {
        name: "textGone",
        type: "string",
        description: "The text to wait for to disappear",
        minLength: 1,
        cli: { flag: "text-gone", placeholder: "<str>" },
      },
    ],
    rules: [
      {
        kind: "require_any",
        fields: ["access", "time", "text", "textGone"],
        message: "Either access, time, text, or textGone must be provided",
      },
    ],
    execution: { kind: "tab_rpc", commandType: "browser_wait_for", mcpTargetsTab: true },
  },
  {
    id: "browser_evaluate",
    cli: "eval",
    category: "browser",
    title: "Evaluate JavaScript",
    description:
      `Read ${EVALUATION_API_URI} for the connected browsers’ APIs and examples. Include a short description of what the script does for the user watching the tab. Chrome 0.12+ runs functions in a sandbox. document and optional ref are a snapshot. ` +
      "For live elements use await page.querySelector(css) or await page.querySelectorAll(css), then await " +
      "textContent(), getAttribute(name), value(), fill(text), click(), focus(), scrollIntoView() or highlight(color). " +
      "No direct page JS, network or extension APIs in the sandbox. Native Loopin uses the live page.",
    readOnly: false,
    destructive: true,
    params: [
      {
        name: "function",
        type: "string",
        description: "() => { /* code */ } or (element) => { /* code */ } when ref is provided",
        required: true,
        minLength: 1,
        cli: { positional: 0, variadic: "join", placeholder: "<js-fn>", allowStdin: true },
      },
      {
        name: "description",
        type: "string",
        description: SCRIPT_DESCRIPTION_HELP,
        trim: true,
        minLength: 1,
        maxLength: SCRIPT_DESCRIPTION_MAX_LENGTH,
        cli: { flag: "description", placeholder: "<text>" },
      },
      elementParam("element", "element", "element", "ref", false),
      {
        name: "ref",
        type: "string",
        description: "Exact target element reference from the page snapshot",
        minLength: 1,
        cli: { flag: "ref", placeholder: "<ref>" },
      },
    ],
    execution: { kind: "tab_rpc", commandType: "browser_evaluate" },
    cliExtras: { helpKind: "evaluation_api" },
  },
  {
    id: "browser_done",
    cli: "done",
    category: "browser",
    title: "Done",
    description:
      "Tell the user you have finished in this tab: their page shows a Done message (with your optional summary) and the cursor stops working. Call it once when you have completed what the user asked for here; your next command in the tab clears it.",
    readOnly: true,
    destructive: false,
    params: [
      {
        name: "message",
        type: "string",
        description: 'Optional short summary shown to the user, e.g. "Token created" or "Draft saved"',
        minLength: 1,
        maxLength: DONE_MESSAGE_MAX_LENGTH,
        cli: { positional: 0, variadic: "join", placeholder: "[<summary>]" },
      },
    ],
    execution: { kind: "tab_rpc", commandType: "browser_done" },
  },
];

export const REPORT_PROBLEM_MANIFEST_ENTRY: CommandManifestEntry = {
  id: "report_problem",
  cli: "report",
  category: "reporting",
  title: "Report a loopin problem",
  description:
    "Submit a bug or problem report about loopin itself (unexpected errors, broken commands, hangs, or protocol/extension issues) to the loopin server. " +
    "By default this sends only your summary/details and safe diagnostics (versions, OS, error code, connected browser names) without page URLs, titles, snapshots, or screenshots. " +
    "Only set includeTabUrl, includeSnapshot, or includeScreenshot when the user wants page context attached.",
  readOnly: false,
  destructive: false,
  params: [
    {
      name: "summary",
      type: "string",
      description: "Short one-line summary of the loopin problem.",
      required: true,
      trim: true,
      minLength: 1,
      maxLength: MAX_REPORT_SUMMARY_CHARS,
      cli: { positional: 0, variadic: "join", placeholder: "<summary>" },
    },
    {
      name: "details",
      type: "string",
      description: "What you tried, what happened, and what you expected.",
      trim: true,
      maxLength: MAX_REPORT_DETAILS_CHARS,
      cli: { flag: "details", short: "m", aliases: ["message"], placeholder: "<details>", allowStdin: true },
    },
    {
      name: "command",
      type: "string",
      description: "Tool or CLI command that failed (e.g. browser_type, browser_evaluate).",
      trim: true,
      maxLength: 64,
      cli: { flag: "command", placeholder: "<name>" },
    },
    {
      name: "errorCode",
      type: "string",
      description: "Error code returned by loopin, if any.",
      trim: true,
      maxLength: 64,
      cli: { flag: "error-code", placeholder: "<code>" },
    },
    {
      name: "errorMessage",
      type: "string",
      description: "Exact error message returned by loopin, if any.",
      trim: true,
      maxLength: MAX_REPORT_ERROR_MESSAGE_CHARS,
      cli: { flag: "error-message", placeholder: "<msg>" },
    },
    {
      name: "includeTabUrl",
      type: "boolean",
      description: "Opt-in: attach the selected tab's URL and title to the report.",
      default: false,
      cli: { flag: "include-url" },
    },
    {
      name: "includeSnapshot",
      type: "boolean",
      description: "Opt-in: capture and attach the selected tab's accessibility snapshot (also includes URL and title).",
      default: false,
      cli: { flag: "include-snapshot" },
    },
    {
      name: "includeScreenshot",
      type: "boolean",
      description: "Opt-in: capture and attach a screenshot of the selected tab (also includes URL and title). In Chrome this briefly switches the user to the tab if it is in the background.",
      default: false,
      cli: { flag: "include-screenshot" },
    },
  ],
  execution: {
    kind: "http",
    method: "POST",
    path: "/reports",
    auth: "bearer",
    bodyMode: "problem_report",
  },
};

/** Built-in declarative manifest of the CLI. */
export const BUILTIN_MANIFEST: CommandManifest = {
  version: COMMAND_MANIFEST_VERSION,
  commands: [...BROWSER_MANIFEST_ENTRIES, REPORT_PROBLEM_MANIFEST_ENTRY],
};

/** Commands that answer with a result type which CLIs released before them cannot read. */
const NEEDS_BUILTIN_SUPPORT: ReadonlySet<string> = new Set([
  "browser_batch",
  "browser_close_tab",
  "browser_revoke_site",
  "browser_stop_site",
  "browser_stop_tab",
  "browser_unshare_tab",
]);

/**
 * The manifest served at `/cli/manifest.json`, from which older CLIs learn newer commands. It leaves
 * out those that such a CLI would run in the browser and then report as failed.
 */
export const PUBLISHED_MANIFEST: CommandManifest = {
  ...BUILTIN_MANIFEST,
  commands: BUILTIN_MANIFEST.commands.filter((entry) => !NEEDS_BUILTIN_SUPPORT.has(entry.id)),
};

export function findManifestEntryByCli(
  manifest: CommandManifest,
  cliName: string,
): CommandManifestEntry | undefined {
  return manifest.commands.find((entry) => entry.cli === cliName);
}

export function findManifestEntryById(
  manifest: CommandManifest,
  id: string,
): CommandManifestEntry | undefined {
  return manifest.commands.find((entry) => entry.id === id);
}

/**
 * Merges a downloaded server manifest onto the built-in manifest.
 * Built-in entries and reserved local CLI command names can never be shadowed by remote entries.
 */
export function mergeManifests(
  builtin: CommandManifest,
  remote: CommandManifest | null | undefined,
  reservedCliNames: ReadonlySet<string> = new Set(),
): CommandManifest {
  if (!remote) return builtin;
  const knownIds = new Set(builtin.commands.map((c) => c.id));
  const knownCli = new Set([...builtin.commands.map((c) => c.cli), ...reservedCliNames]);
  const extras: CommandManifestEntry[] = [];
  for (const entry of remote.commands) {
    if (knownIds.has(entry.id) || knownCli.has(entry.cli)) continue;
    knownIds.add(entry.id);
    knownCli.add(entry.cli);
    extras.push(entry);
  }
  return {
    version: builtin.version,
    commands: [...builtin.commands, ...extras],
  };
}
