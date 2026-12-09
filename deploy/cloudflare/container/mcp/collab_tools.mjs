// Browsish MCP tools for reading and responding to multiplayer page markup
// (comment pins, arrows, rectangles, pen/highlighter strokes, text labels),
// tab chat, shape dimensions, and the live DOM elements underneath marks.

function tool(name, title, description, properties, required = [], annotations = {}) {
  return {
    name,
    description,
    inputSchema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties,
      ...(required.length ? { required } : {}),
      additionalProperties: false,
    },
    annotations: {
      title,
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
      ...annotations,
    },
  };
}

const READ_ONLY = { readOnlyHint: true };

export const COLLAB_TOOLS = [
  tool(
    "browsish_get_collab",
    "Get page comments, markup, and tab chat",
    "Read all multiplayer page markup (numbered threaded comment pins, arrows, rectangles, pen/highlighter strokes, text labels) and tab chat across open tabs or for one tab. Every mark includes exact shape geometry/dimensions (bounds, x, y, width, height, area, arrow start/tip/vector/direction, stroke path length) and, by default, the live DOM elements underneath each comment pin, arrow tip (including forward projection when an arrow stops just short of an element), rectangle, or freehand stroke.",
    {
      tab_id: {
        type: "number",
        description: "Optional Browsish tab id. Omit to read comments, markup, and chat across all open tabs.",
      },
      include_elements: {
        type: "boolean",
        description: "Resolve live DOM elements underneath marks on each tab's current page (default: true).",
      },
      include_resolved: {
        type: "boolean",
        description: "Include resolved comment pins (default: true; pass false for open/unresolved comments only).",
      },
      current_page_only: {
        type: "boolean",
        description: "Only include marks matching each tab's currently loaded page URL (default: false).",
      },
      kind: {
        type: "string",
        description: "Optional comma-separated mark kind filter: comment, arrow, rect, pen, highlighter, text.",
      },
    },
    [],
    READ_ONLY,
  ),
  tool(
    "browsish_inspect_elements_at",
    "Inspect DOM elements at document coordinates",
    "Inspect the live DOM elements underneath a document CSS coordinate point (x, y), rectangle (x, y with width/height or x2/y2), or arrow vector (from_x, from_y, to_x, to_y) without scrolling or mutating the page.",
    {
      tab_id: {
        type: "number",
        description: "Browsish tab id to inspect. Defaults to the active browser tab.",
      },
      x: { type: "number", description: "Document CSS X coordinate (for point or rectangle top-left)." },
      y: { type: "number", description: "Document CSS Y coordinate (for point or rectangle top-left)." },
      x2: { type: "number", description: "Optional opposite corner X coordinate for a rectangle query." },
      y2: { type: "number", description: "Optional opposite corner Y coordinate for a rectangle query." },
      width: { type: "number", description: "Optional rectangle width in CSS px from (x, y)." },
      height: { type: "number", description: "Optional rectangle height in CSS px from (x, y)." },
      from_x: { type: "number", description: "Arrow tail document X coordinate (for arrow pointing-at query)." },
      from_y: { type: "number", description: "Arrow tail document Y coordinate (for arrow pointing-at query)." },
      to_x: { type: "number", description: "Arrowhead tip document X coordinate (for arrow pointing-at query)." },
      to_y: { type: "number", description: "Arrowhead tip document Y coordinate (for arrow pointing-at query)." },
    },
    [],
    READ_ONLY,
  ),
  tool(
    "browsish_collab_action",
    "Reply to comments, resolve pins, chat, or add markup",
    "Interact with multiplayer page markup and tab chat in real time: reply to a comment pin (reply_mark), resolve or reopen a pin (resolve_mark), post to tab chat (send_chat), add a comment pin/arrow/rect/pen/highlighter/text mark (add_mark), delete a mark (delete_mark), or clear marks (clear_marks). Broadcasts live to all connected viewers.",
    {
      type: {
        type: "string",
        enum: ["add_mark", "reply_mark", "resolve_mark", "delete_mark", "clear_marks", "send_chat"],
        description: "Collaboration action to perform.",
      },
      tab_id: {
        type: "number",
        description: "Target Browsish tab id. Defaults to the active browser tab.",
      },
      author_name: {
        type: "string",
        description: "Display name shown on the reply, mark, or chat message (default: 'Agent').",
      },
      author_color: {
        type: "string",
        description: "Optional #rrggbb accent color for the agent's avatar/marks.",
      },
      mark_id: {
        type: "number",
        description: "Mark id (required for reply_mark, resolve_mark, delete_mark).",
      },
      text: {
        type: "string",
        description: "Text body (for reply_mark, send_chat, or add_mark with kind='comment'/'text').",
      },
      resolved: {
        type: "boolean",
        description: "Whether the comment pin is resolved (required for resolve_mark).",
      },
      kind: {
        type: "string",
        enum: ["pen", "highlighter", "arrow", "rect", "text", "comment"],
        description: "Markup kind (required for add_mark).",
      },
      points: {
        type: "array",
        items: {
          type: "array",
          items: { type: "number" },
          minItems: 2,
          maxItems: 2,
        },
        description: "Document CSS coordinate pairs [[x, y], ...] (required for add_mark: 1 point for comment/text, 2+ for arrow/rect/pen/highlighter).",
      },
      color: {
        type: "string",
        description: "Optional #rrggbb stroke or pin color (for add_mark).",
      },
      stroke_width: {
        type: "number",
        description: "Optional stroke width in CSS px (for add_mark).",
      },
      page_key: {
        type: "string",
        description: "Optional normalized page URL key (auto-filled from the tab's current URL for add_mark when omitted; optional filter for clear_marks).",
      },
      own_only: {
        type: "boolean",
        description: "For clear_marks: if true, only clear marks created by the agent.",
      },
      pin_mark_id: {
        type: "number",
        description: "Optional comment pin mark id to link a chat message to (for send_chat).",
      },
    },
    ["type"],
  ),
];

function jsonResult(data) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function addQuery(params, key, value) {
  if (value === undefined || value === null || value === "") return;
  params.set(key, String(value));
}

export async function callCollabTool(name, args, deps) {
  const { browsishFetch } = deps;
  switch (name) {
    case "browsish_get_collab": {
      const qs = new URLSearchParams();
      if (typeof args.include_elements === "boolean") {
        addQuery(qs, "include_elements", args.include_elements);
      }
      if (typeof args.include_resolved === "boolean") {
        addQuery(qs, "include_resolved", args.include_resolved);
      }
      if (typeof args.current_page_only === "boolean") {
        addQuery(qs, "current_page_only", args.current_page_only);
      }
      if (typeof args.kind === "string" && args.kind.trim()) {
        addQuery(qs, "kind", args.kind.trim());
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      const path =
        typeof args.tab_id === "number" && Number.isFinite(args.tab_id)
          ? `/api/tabs/${Math.trunc(args.tab_id)}/collab${suffix}`
          : `/api/collab${suffix}`;
      return jsonResult(await browsishFetch(path));
    }

    case "browsish_inspect_elements_at": {
      const qs = new URLSearchParams();
      for (const k of [
        "x",
        "y",
        "x2",
        "y2",
        "width",
        "height",
        "from_x",
        "from_y",
        "to_x",
        "to_y",
      ]) {
        if (typeof args[k] === "number" && Number.isFinite(args[k])) {
          qs.set(k, String(args[k]));
        }
      }
      if (!qs.toString()) {
        throw new Error(
          "specify x & y (point), x & y & width/height or x2/y2 (rect), or from_x/from_y/to_x/to_y (arrow)",
        );
      }
      const path =
        typeof args.tab_id === "number" && Number.isFinite(args.tab_id)
          ? `/api/tabs/${Math.trunc(args.tab_id)}/elements?${qs.toString()}`
          : `/api/elements?${qs.toString()}`;
      return jsonResult(await browsishFetch(path));
    }

    case "browsish_collab_action": {
      if (typeof args.type !== "string" || !args.type.trim()) {
        throw new Error("missing required argument: type");
      }
      const body = { type: args.type.trim() };
      if (typeof args.tab_id === "number" && Number.isFinite(args.tab_id)) {
        body.tabId = Math.trunc(args.tab_id);
      }
      if (typeof args.author_name === "string" && args.author_name.trim()) {
        body.authorName = args.author_name.trim();
      }
      if (typeof args.author_color === "string" && args.author_color.trim()) {
        body.authorColor = args.author_color.trim();
      }
      if (typeof args.mark_id === "number" && Number.isFinite(args.mark_id)) {
        body.markId = Math.trunc(args.mark_id);
      }
      if (typeof args.text === "string") {
        body.text = args.text;
      }
      if (typeof args.resolved === "boolean") {
        body.resolved = args.resolved;
      }
      if (typeof args.kind === "string" && args.kind.trim()) {
        body.kind = args.kind.trim();
      }
      if (Array.isArray(args.points)) {
        body.points = args.points;
      }
      if (typeof args.color === "string" && args.color.trim()) {
        body.color = args.color.trim();
      }
      if (typeof args.stroke_width === "number" && Number.isFinite(args.stroke_width)) {
        body.strokeWidth = args.stroke_width;
      }
      if (typeof args.page_key === "string" && args.page_key.trim()) {
        body.pageKey = args.page_key.trim();
      }
      if (typeof args.own_only === "boolean") {
        body.ownOnly = args.own_only;
      }
      if (typeof args.pin_mark_id === "number" && Number.isFinite(args.pin_mark_id)) {
        body.pinMarkId = Math.trunc(args.pin_mark_id);
      }
      const path =
        typeof body.tabId === "number"
          ? `/api/tabs/${body.tabId}/collab/action`
          : `/api/collab/action`;
      return jsonResult(await browsishFetch(path, { method: "POST", body }));
    }

    default:
      throw new Error(`unknown collab tool: ${name}`);
  }
}
