// Auto-generated from @playwright/mcp@0.0.86 (capabilities: core, vision)
// and container/mcp/extension_tools.mjs.
// Run `node scripts/sync-container-tools.mjs` to regenerate after changing either.

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export const PLAYWRIGHT_MCP_VERSION = "0.0.86";

/** Tools the container MCP bridge runs: @playwright/mcp browser tools + Browsish extension tools. */
export const CONTAINER_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    "name": "browser_close",
    "description": "Close the browser and all open tabs.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "Close browser",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_resize",
    "description": "Resize the browser window",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "width": {
          "type": "number",
          "description": "Width of the browser window"
        },
        "height": {
          "type": "number",
          "description": "Height of the browser window"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "width",
        "height"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Resize browser window",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_console_messages",
    "description": "Returns all console messages",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "level": {
          "default": "info",
          "description": "Level of the console messages to return. Each level includes the messages of more severe levels. Defaults to \"info\".",
          "type": "string",
          "enum": [
            "error",
            "warning",
            "info",
            "debug"
          ]
        },
        "all": {
          "description": "Return all console messages since the beginning of the session, not just since the last navigation. Defaults to false.",
          "type": "boolean"
        },
        "filename": {
          "description": "File name to save the console messages to. Relative file names are resolved against the workspace root. If not provided, messages are returned as text.",
          "type": "string"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "Get console messages",
      "readOnlyHint": true,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_handle_dialog",
    "description": "Handle a dialog",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "accept": {
          "type": "boolean",
          "description": "Whether to accept the dialog."
        },
        "promptText": {
          "description": "The text of the prompt in case of a prompt dialog.",
          "type": "string"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "accept"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Handle a dialog",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_emulate_media",
    "description": "Emulate CSS media features for the page, for example switch between the light and dark color scheme. Omitted parameters are left unchanged; null clears an override.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "colorScheme": {
          "description": "Emulates the prefers-color-scheme media feature",
          "anyOf": [
            {
              "type": "string",
              "enum": [
                "light",
                "dark"
              ]
            },
            {
              "type": "null"
            }
          ]
        },
        "reducedMotion": {
          "description": "Emulates the prefers-reduced-motion media feature",
          "anyOf": [
            {
              "type": "string",
              "enum": [
                "reduce",
                "no-preference"
              ]
            },
            {
              "type": "null"
            }
          ]
        },
        "forcedColors": {
          "description": "Emulates the forced-colors media feature",
          "anyOf": [
            {
              "type": "string",
              "enum": [
                "active",
                "none"
              ]
            },
            {
              "type": "null"
            }
          ]
        },
        "contrast": {
          "description": "Emulates the prefers-contrast media feature",
          "anyOf": [
            {
              "type": "string",
              "enum": [
                "more",
                "no-preference"
              ]
            },
            {
              "type": "null"
            }
          ]
        },
        "media": {
          "description": "Changes the CSS media type of the page",
          "anyOf": [
            {
              "type": "string",
              "enum": [
                "screen",
                "print"
              ]
            },
            {
              "type": "null"
            }
          ]
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "Emulate media features",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_evaluate",
    "description": "Evaluate JavaScript expression on page or element",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "element": {
          "description": "Human-readable element description used to obtain permission to interact with the element",
          "type": "string"
        },
        "target": {
          "description": "Exact target element reference from the page snapshot, or a unique element selector",
          "type": "string"
        },
        "function": {
          "type": "string",
          "description": "() => { /* code */ } or (element) => { /* code */ } when element is provided"
        },
        "filename": {
          "description": "File name to save the result to. Relative file names are resolved against the workspace root. If not provided, result is returned as text.",
          "type": "string"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "function"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Evaluate JavaScript",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_file_upload",
    "description": "Upload one or multiple files",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "paths": {
          "description": "The absolute paths to the files to upload. Can be single file or multiple files. If omitted, file chooser is cancelled.",
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "Upload files",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_drop",
    "description": "Drop files or MIME-typed data onto an element, as if dragged from outside the page. At least one of \"paths\" or \"data\" must be provided.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "element": {
          "description": "Human-readable element description used to obtain permission to interact with the element",
          "type": "string"
        },
        "target": {
          "type": "string",
          "description": "Exact target element reference from the page snapshot, or a unique element selector"
        },
        "paths": {
          "description": "Absolute paths to files to drop onto the element.",
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "data": {
          "description": "Data to drop, as a map of MIME type to string value (e.g. {\"text/plain\": \"hello\", \"text/uri-list\": \"https://example.com\"}).",
          "type": "object",
          "propertyNames": {
            "type": "string"
          },
          "additionalProperties": {
            "type": "string"
          }
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "target"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Drop files or data onto an element",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_find",
    "description": "Search the accessibility snapshot of the current page for text or a regular expression. Returns matching snapshot nodes with a few lines of surrounding context (like search snippets), each shown under its path from the root of the tree, which is cheaper than capturing the whole snapshot when you only need to locate an element and its ref.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "text": {
          "description": "Plain text to search for in the page snapshot (case-insensitive substring match). Provide either text or regex, not both.",
          "type": "string"
        },
        "regex": {
          "description": "Regular expression to search for in the page snapshot. Matching is case-sensitive by default; wrap the pattern in slashes to add flags, e.g. \"/error/i\" for case-insensitive. Provide either text or regex, not both.",
          "type": "string"
        },
        "maxResults": {
          "description": "Maximum number of matching items to return. Defaults to returning all matches.",
          "type": "number"
        },
        "filename": {
          "description": "Save results to a file instead of returning them in the response. Relative file names are resolved against the workspace root.",
          "type": "string"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "Find in page snapshot",
      "readOnlyHint": true,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_fill_form",
    "description": "Fill multiple form fields",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "fields": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "element": {
                "description": "Human-readable element description used to obtain permission to interact with the element",
                "type": "string"
              },
              "target": {
                "type": "string",
                "description": "Exact target element reference from the page snapshot, or a unique element selector"
              },
              "name": {
                "type": "string",
                "description": "Human-readable field name"
              },
              "type": {
                "type": "string",
                "enum": [
                  "textbox",
                  "checkbox",
                  "radio",
                  "combobox",
                  "slider"
                ],
                "description": "Type of the field"
              },
              "value": {
                "type": "string",
                "description": "Value to fill in the field. If the field is a checkbox, the value should be `true` or `false`. If the field is a combobox, the value should be the text of the option."
              }
            },
            "required": [
              "target",
              "name",
              "type",
              "value"
            ],
            "additionalProperties": false
          },
          "description": "Fields to fill in"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "fields"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Fill form",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_press_key",
    "description": "Press a key on the keyboard",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "key": {
          "type": "string",
          "description": "Name of the key to press or a character to generate, such as `ArrowLeft` or `a`"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "key"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Press a key",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_type",
    "description": "Type text into editable element",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "element": {
          "description": "Human-readable element description used to obtain permission to interact with the element",
          "type": "string"
        },
        "target": {
          "type": "string",
          "description": "Exact target element reference from the page snapshot, or a unique element selector"
        },
        "text": {
          "type": "string",
          "description": "Text to type into the element"
        },
        "submit": {
          "description": "Whether to submit entered text (press Enter after)",
          "type": "boolean"
        },
        "slowly": {
          "description": "Whether to type one character at a time. Useful for triggering key handlers in the page. By default entire text is filled in at once.",
          "type": "boolean"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "target",
        "text"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Type text",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_mouse_move_xy",
    "description": "Move mouse to a given position",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "x": {
          "type": "number",
          "description": "X coordinate"
        },
        "y": {
          "type": "number",
          "description": "Y coordinate"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "x",
        "y"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Move mouse",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_mouse_click_xy",
    "description": "Click mouse button at a given position",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "x": {
          "type": "number",
          "description": "X coordinate"
        },
        "y": {
          "type": "number",
          "description": "Y coordinate"
        },
        "button": {
          "description": "Button to click, defaults to left",
          "type": "string",
          "enum": [
            "left",
            "right",
            "middle"
          ]
        },
        "clickCount": {
          "description": "Number of clicks, defaults to 1",
          "type": "number"
        },
        "delay": {
          "description": "Time to wait between mouse down and mouse up in milliseconds, defaults to 0",
          "type": "number"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "x",
        "y"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Click",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_mouse_drag_xy",
    "description": "Drag left mouse button to a given position",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "startX": {
          "type": "number",
          "description": "Start X coordinate"
        },
        "startY": {
          "type": "number",
          "description": "Start Y coordinate"
        },
        "endX": {
          "type": "number",
          "description": "End X coordinate"
        },
        "endY": {
          "type": "number",
          "description": "End Y coordinate"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "startX",
        "startY",
        "endX",
        "endY"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Drag mouse",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_mouse_down",
    "description": "Press mouse down",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "button": {
          "description": "Button to press, defaults to left",
          "type": "string",
          "enum": [
            "left",
            "right",
            "middle"
          ]
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "Press mouse down",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_mouse_up",
    "description": "Press mouse up",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "button": {
          "description": "Button to press, defaults to left",
          "type": "string",
          "enum": [
            "left",
            "right",
            "middle"
          ]
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "Press mouse up",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_mouse_wheel",
    "description": "Scroll mouse wheel",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "deltaX": {
          "default": 0,
          "description": "X delta",
          "type": "number"
        },
        "deltaY": {
          "default": 0,
          "description": "Y delta",
          "type": "number"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "Scroll mouse wheel",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_navigate",
    "description": "Navigate to a URL",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "url": {
          "type": "string",
          "description": "The URL to navigate to"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "url"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Navigate to a URL",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_navigate_back",
    "description": "Go back to the previous page in the history",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "Go back",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_network_requests",
    "description": "Returns a numbered list of network requests since loading the page. Use browser_network_request with the number to get full details.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "static": {
          "default": false,
          "description": "Whether to include successful static resources like images, fonts, scripts, etc. Defaults to false.",
          "type": "boolean"
        },
        "filter": {
          "description": "Only return requests whose URL matches this regexp (e.g. \"/api/.*user\").",
          "type": "string"
        },
        "all": {
          "description": "Return all network requests since the beginning of the session, not just since the last navigation. Defaults to false.",
          "type": "boolean"
        },
        "filename": {
          "description": "File name to save the network requests to. Relative file names are resolved against the workspace root. If not provided, requests are returned as text.",
          "type": "string"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "List network requests",
      "readOnlyHint": true,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_network_request",
    "description": "Returns full details (headers and body) of a single network request, or a single part if `part` is set. Use the number from browser_network_requests.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "index": {
          "type": "integer",
          "minimum": 1,
          "maximum": 9007199254740991,
          "description": "1-based index of the request, as printed by browser_network_requests."
        },
        "part": {
          "description": "Return only this part of the request. Omit to return full details.",
          "type": "string",
          "enum": [
            "request-headers",
            "request-body",
            "response-headers",
            "response-body"
          ]
        },
        "filename": {
          "description": "File name to save the result to. Relative file names are resolved against the workspace root. If not provided, output is returned as text.",
          "type": "string"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "index"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Show network request details",
      "readOnlyHint": true,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_run_code_unsafe",
    "description": "Run a Playwright code snippet. Unsafe: executes arbitrary JavaScript in the Playwright server process and is RCE-equivalent.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "code": {
          "description": "A JavaScript function containing Playwright code to execute. It will be invoked with a single argument, page, which you can use for any page interaction. For example: `async (page) => { await page.getByRole('button', { name: 'Submit' }).click(); return await page.title(); }`",
          "type": "string"
        },
        "filename": {
          "description": "Load code from the specified file. Relative file names are resolved against the workspace root. If both code and filename are provided, code will be ignored.",
          "type": "string"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "Run Playwright code (unsafe)",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_take_screenshot",
    "description": "Take a screenshot of the current page. Use browser_snapshot for actions by default. With the vision capability enabled, use screenshot coordinates with the coordinate-based mouse tools for elements not exposed in the accessibility snapshot.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "element": {
          "description": "Human-readable element description used to obtain permission to interact with the element",
          "type": "string"
        },
        "target": {
          "description": "Exact target element reference from the page snapshot, or a unique element selector",
          "type": "string"
        },
        "type": {
          "description": "Image format for the screenshot. If unset, inferred from the filename extension, otherwise png.",
          "type": "string",
          "enum": [
            "png",
            "jpeg",
            "webp"
          ]
        },
        "filename": {
          "description": "File name to save the screenshot to. Relative file names are resolved against the workspace root. If not specified, the screenshot is saved into the output directory as `page-{timestamp}.{png|jpeg|webp}`.",
          "type": "string"
        },
        "fullPage": {
          "description": "When true, takes a screenshot of the full scrollable page, instead of the currently visible viewport. Cannot be used with element screenshots.",
          "type": "boolean"
        },
        "scale": {
          "default": "css",
          "description": "Image resolution scale. \"css\" produces a screenshot sized in CSS pixels (smaller, consistent across devices). \"device\" produces a high-resolution screenshot using device pixels (larger, accounts for the device pixel ratio). Default is css.",
          "type": "string",
          "enum": [
            "css",
            "device"
          ]
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "Take a screenshot",
      "readOnlyHint": true,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_snapshot",
    "description": "Capture accessibility snapshot of the current page, this is better than screenshot",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "target": {
          "description": "Exact target element reference from the page snapshot, or a unique element selector",
          "type": "string"
        },
        "filename": {
          "description": "Save snapshot to a file instead of returning it in the response. Relative file names are resolved against the workspace root.",
          "type": "string"
        },
        "depth": {
          "description": "Limit the depth of the snapshot tree",
          "type": "number"
        },
        "boxes": {
          "description": "Include each element's bounding box as [box=x,y,width,height] in the snapshot. Coordinates are viewport-relative, in CSS pixels (Element.getBoundingClientRect)",
          "type": "boolean"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "Page snapshot",
      "readOnlyHint": true,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_click",
    "description": "Perform click on a web page",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "element": {
          "description": "Human-readable element description used to obtain permission to interact with the element",
          "type": "string"
        },
        "target": {
          "type": "string",
          "description": "Exact target element reference from the page snapshot, or a unique element selector"
        },
        "doubleClick": {
          "description": "Whether to perform a double click instead of a single click",
          "type": "boolean"
        },
        "button": {
          "description": "Button to click, defaults to left",
          "type": "string",
          "enum": [
            "left",
            "right",
            "middle"
          ]
        },
        "modifiers": {
          "description": "Modifier keys to press",
          "type": "array",
          "items": {
            "type": "string",
            "enum": [
              "Alt",
              "Control",
              "ControlOrMeta",
              "Meta",
              "Shift"
            ]
          }
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "target"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Click",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_drag",
    "description": "Perform drag and drop between two elements",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "startElement": {
          "description": "Human-readable source element description used to obtain the permission to interact with the element",
          "type": "string"
        },
        "startTarget": {
          "type": "string",
          "description": "Exact target element reference from the page snapshot, or a unique element selector"
        },
        "endElement": {
          "description": "Human-readable target element description used to obtain the permission to interact with the element",
          "type": "string"
        },
        "endTarget": {
          "type": "string",
          "description": "Exact target element reference from the page snapshot, or a unique element selector"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "startTarget",
        "endTarget"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Drag mouse",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_hover",
    "description": "Hover over element on page",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "element": {
          "description": "Human-readable element description used to obtain permission to interact with the element",
          "type": "string"
        },
        "target": {
          "type": "string",
          "description": "Exact target element reference from the page snapshot, or a unique element selector"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "target"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Hover mouse",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_select_option",
    "description": "Select an option in a dropdown",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "element": {
          "description": "Human-readable element description used to obtain permission to interact with the element",
          "type": "string"
        },
        "target": {
          "type": "string",
          "description": "Exact target element reference from the page snapshot, or a unique element selector"
        },
        "values": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Array of values to select in the dropdown. This can be a single value or multiple values."
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "target",
        "values"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Select option",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_tabs",
    "description": "List, create, close, or select a browser tab.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "action": {
          "type": "string",
          "enum": [
            "list",
            "new",
            "close",
            "select"
          ],
          "description": "Operation to perform"
        },
        "index": {
          "description": "Tab index, used for close/select. If omitted for close, current tab is closed.",
          "type": "number"
        },
        "url": {
          "description": "URL to navigate to in the new tab, used for new.",
          "type": "string"
        },
        "isolatedContext": {
          "description": "Name of an isolated browser context to create the new tab in, used for new. Tabs in the same isolated context share cookies and storage, tabs in different contexts are fully isolated. If omitted or \"default\", the tab is created in the default context.",
          "type": "string"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "action"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Manage tabs",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "browser_wait_for",
    "description": "Wait for text to appear or disappear or a specified time to pass. When both text and textGone are provided, waits for the first one to happen",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "time": {
          "description": "The time to wait in seconds, at most 30. When combined with text or textGone, serves as a timeout for them instead of the default action timeout",
          "type": "number"
        },
        "text": {
          "description": "The text to wait for",
          "type": "string"
        },
        "textGone": {
          "description": "The text to wait for to disappear",
          "type": "string"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "Wait for",
      "readOnlyHint": true,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_extension_list",
    "description": "List installed extensions with their toolbar action state (title, badge text and colors, icon, pinned), keyboard commands, site access and service worker state, as seen from the active tab.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "tab_id": {
          "type": "number",
          "description": "Browsish tab id the interaction applies to. Defaults to the active browser tab."
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "List extensions",
      "readOnlyHint": true,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_extension_get",
    "description": "Get one extension's full state: action title/badge/icon/popup/pinned for a tab, permissions, install warnings, commands, site access and whether its service worker is running.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "extension_id": {
          "type": "string",
          "description": "Extension ID (32 chars a-p), as returned by browsish_extension_list or browsish_extension_load_unpacked."
        },
        "tab_id": {
          "type": "number",
          "description": "Browsish tab id the interaction applies to. Defaults to the active browser tab."
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "extension_id"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Get extension",
      "readOnlyHint": true,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_extension_load_unpacked",
    "description": "Load an unpacked extension, like \"Load unpacked\" in chrome://extensions with developer mode on. Pass `path` (a directory containing manifest.json, readable by this MCP server; it is loaded in place when the browser runs on this machine, otherwise zipped and uploaded) or `zip_base64` (a zip of the extension directory). Re-loading the same directory or `name` keeps the extension id (the manifest `key` is honored).",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "Absolute path of the unpacked extension directory (e.g. a build's dist/)."
        },
        "zip_base64": {
          "type": "string",
          "description": "Base64 zip of the extension directory (manifest.json at the top level or in one folder)."
        },
        "name": {
          "type": "string",
          "description": "Stable slot name for uploads; defaults to the manifest name."
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "Load unpacked extension",
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_extension_reload",
    "description": "Reload an unpacked extension after a rebuild (the Reload button in chrome://extensions) without recreating the browser session or profile. For extensions uploaded as a zip, pass the new build as `path` or `zip_base64`.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "extension_id": {
          "type": "string",
          "description": "Extension ID (32 chars a-p), as returned by browsish_extension_list or browsish_extension_load_unpacked."
        },
        "path": {
          "type": "string",
          "description": "New build directory to upload first (uploaded extensions only)."
        },
        "zip_base64": {
          "type": "string",
          "description": "New build as a base64 zip (uploaded extensions only)."
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "extension_id"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Reload extension",
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_extension_click_action",
    "description": "Click the extension's toolbar button on a tab exactly like a user: Chrome grants activeTab for that tab, then opens the popup, toggles the side panel, or fires action.onClicked. When a popup opens it becomes the current tab for browser_snapshot / browser_click / browser_type etc. (unless select_popup is false).",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "extension_id": {
          "type": "string",
          "description": "Extension ID (32 chars a-p), as returned by browsish_extension_list or browsish_extension_load_unpacked."
        },
        "tab_id": {
          "type": "number",
          "description": "Browsish tab id the interaction applies to. Defaults to the active browser tab."
        },
        "select_popup": {
          "type": "boolean",
          "description": "Make the opened popup the current tab for browser_* tools (default true)."
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "extension_id"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Click extension action",
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_extension_close_popup",
    "description": "Close the open extension popup, as clicking outside it does (the popup's pagehide/unload handlers run).",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "Close extension popup",
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_extension_set_pinned",
    "description": "Pin the extension's action to the toolbar or unpin it into the extensions menu.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "extension_id": {
          "type": "string",
          "description": "Extension ID (32 chars a-p), as returned by browsish_extension_list or browsish_extension_load_unpacked."
        },
        "pinned": {
          "type": "boolean"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "extension_id",
        "pinned"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Pin or unpin extension",
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_extension_run_command",
    "description": "Trigger one of the extension's `commands` through the browser window's keyboard shortcut handling, as pressing its shortcut does. `_execute_action` opens the popup (and grants activeTab). List commands with browsish_extension_get.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "extension_id": {
          "type": "string",
          "description": "Extension ID (32 chars a-p), as returned by browsish_extension_list or browsish_extension_load_unpacked."
        },
        "command": {
          "type": "string",
          "description": "Command name from the manifest, e.g. `_execute_action` or `toggle-feature`."
        },
        "tab_id": {
          "type": "number",
          "description": "Browsish tab id the interaction applies to. Defaults to the active browser tab."
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "extension_id",
        "command"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Press extension shortcut",
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_extension_context_menu",
    "description": "Right-click a page element and list the extension's context menu items for it (as chrome.contextMenus shows them), or click one with `item_id` (fires contextMenus.onClicked and grants activeTab). Target the element with `target` (a ref from browser_snapshot, or a selector), or `x`/`y` CSS pixel coordinates. Use context \"action\" for items on the toolbar button's own menu.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "extension_id": {
          "type": "string",
          "description": "Extension ID (32 chars a-p), as returned by browsish_extension_list or browsish_extension_load_unpacked."
        },
        "target": {
          "type": "string",
          "description": "Exact target element reference from the current tab's browser_snapshot, or a unique element selector."
        },
        "element": {
          "type": "string",
          "description": "Human-readable element description (for the log)."
        },
        "x": {
          "type": "number",
          "description": "X coordinate in CSS pixels (when not using target)."
        },
        "y": {
          "type": "number",
          "description": "Y coordinate in CSS pixels (when not using target)."
        },
        "context": {
          "type": "string",
          "enum": [
            "page",
            "action"
          ],
          "description": "page (default): right-click the page; action: the toolbar button's context menu."
        },
        "item_id": {
          "type": "string",
          "description": "Menu item id (from a previous listing) to click."
        },
        "tab_id": {
          "type": "number",
          "description": "Browsish tab id the interaction applies to. Defaults to the active browser tab."
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "extension_id"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Extension context menu",
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_extension_site_access",
    "description": "Choose the extension's site access for the tab's site, as in the extensions menu: on_click, on_site, or on_all_sites.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "extension_id": {
          "type": "string",
          "description": "Extension ID (32 chars a-p), as returned by browsish_extension_list or browsish_extension_load_unpacked."
        },
        "access": {
          "type": "string",
          "enum": [
            "on_click",
            "on_site",
            "on_all_sites"
          ]
        },
        "tab_id": {
          "type": "number",
          "description": "Browsish tab id the interaction applies to. Defaults to the active browser tab."
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "extension_id",
        "access"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Set extension site access",
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_extension_side_panel",
    "description": "Open or close the extension's side panel in the browser window. An opened side panel is listed by browsish_extension_surfaces and can be selected for browser_* tools.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "extension_id": {
          "type": "string",
          "description": "Extension ID (32 chars a-p), as returned by browsish_extension_list or browsish_extension_load_unpacked."
        },
        "tab_id": {
          "type": "number",
          "description": "Browsish tab id the interaction applies to. Defaults to the active browser tab."
        },
        "select": {
          "type": "boolean",
          "description": "Select the opened side panel for browser_* tools (default true)."
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "extension_id"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Toggle extension side panel",
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_extension_open_options",
    "description": "Open the extension's options page and make it the current tab. mode \"tab\" (default) opens the options URL in a tab; \"chrome\" uses Chrome's own behavior (may embed it in chrome://extensions).",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "extension_id": {
          "type": "string",
          "description": "Extension ID (32 chars a-p), as returned by browsish_extension_list or browsish_extension_load_unpacked."
        },
        "mode": {
          "type": "string",
          "enum": [
            "tab",
            "chrome"
          ]
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "extension_id"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Open extension options",
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_extension_surfaces",
    "description": "List open extension surfaces — action popup, side panel, offscreen documents, extension pages in tabs — and service workers, with the tab_id to select or evaluate in.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "extension_id": {
          "type": "string",
          "description": "Only this extension (optional)."
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "List extension surfaces",
      "readOnlyHint": true,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_extension_select_surface",
    "description": "Make an extension surface (popup, side panel, options or other extension tab) the current tab, so browser_snapshot, browser_click, browser_type, browser_press_key, browser_select_option, browser_hover, browser_take_screenshot and browser_evaluate act on it. Pass a tab_id from browsish_extension_surfaces, or extension_id + kind.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "tab_id": {
          "type": "number",
          "description": "Surface tab_id from browsish_extension_surfaces."
        },
        "extension_id": {
          "type": "string",
          "description": "Extension ID (32 chars a-p), as returned by browsish_extension_list or browsish_extension_load_unpacked."
        },
        "kind": {
          "type": "string",
          "enum": [
            "extension_popup",
            "extension_side_panel",
            "offscreen_document",
            "tab"
          ]
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "Select extension surface",
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_extension_evaluate",
    "description": "Evaluate a JavaScript expression in any extension surface by tab_id, including offscreen documents that have no visible page. Returns the JSON value (promises are awaited).",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "tab_id": {
          "type": "number",
          "description": "Surface tab_id from browsish_extension_surfaces."
        },
        "expression": {
          "type": "string"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "tab_id",
        "expression"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Evaluate in extension surface",
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_extension_service_worker",
    "description": "Inspect or control the extension's MV3 service worker: status (running or stopped), stop (terminate it, as Chrome does when idle), start (wake it), or evaluate an expression in it.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "extension_id": {
          "type": "string",
          "description": "Extension ID (32 chars a-p), as returned by browsish_extension_list or browsish_extension_load_unpacked."
        },
        "action": {
          "type": "string",
          "enum": [
            "status",
            "stop",
            "start",
            "evaluate"
          ]
        },
        "expression": {
          "type": "string",
          "description": "JavaScript expression for action=evaluate (promises are awaited)."
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "extension_id",
        "action"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Extension service worker",
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_extension_logs",
    "description": "Read console output, uncaught errors and lifecycle events (service worker started/stopped) from the extension's service worker and pages. Poll incrementally with `since` (the returned last_seq).",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "extension_id": {
          "type": "string",
          "description": "Extension ID (32 chars a-p), as returned by browsish_extension_list or browsish_extension_load_unpacked."
        },
        "since": {
          "type": "number",
          "description": "Only entries with seq greater than this."
        },
        "level": {
          "type": "string",
          "enum": [
            "debug",
            "info",
            "warning",
            "error"
          ],
          "description": "Minimum level."
        },
        "source": {
          "type": "string",
          "enum": [
            "service_worker",
            "extension_page",
            "manifest",
            "lifecycle"
          ]
        },
        "limit": {
          "type": "number",
          "description": "Maximum entries (newest kept), default 200."
        },
        "clear": {
          "type": "boolean",
          "description": "Clear the stored log after reading."
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "extension_id"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Extension logs",
      "readOnlyHint": true,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_prompts",
    "description": "List browser prompts: extension install/permission dialogs (chrome.permissions.request), web permission requests (notifications, camera, geolocation...) from pages and extension pages, JavaScript dialogs and file choosers.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "state": {
          "type": "string",
          "enum": [
            "pending",
            "accepted",
            "denied",
            "dismissed"
          ],
          "description": "Filter by state (default pending)."
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "List browser prompts",
      "readOnlyHint": true,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_prompt_resolve",
    "description": "Answer a prompt from browsish_prompts as the user: accept / deny for permission and extension prompts (accept_once for one-time web permissions), accept / dismiss for dialogs.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "prompt_id": {
          "type": "string"
        },
        "action": {
          "type": "string",
          "enum": [
            "accept",
            "accept_once",
            "deny",
            "dismiss"
          ]
        },
        "prompt_text": {
          "type": "string",
          "description": "Text for window.prompt() dialogs."
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "prompt_id",
        "action"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Answer browser prompt",
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_notifications",
    "description": "List notifications shown by pages and extensions (chrome.notifications), newest first.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "List notifications",
      "readOnlyHint": true,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_notification_action",
    "description": "Click (optionally a button) or close a notification as the user, firing chrome.notifications.onClicked / onButtonClicked / onClosed or the service worker notificationclick.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "notification_id": {
          "type": "string"
        },
        "action": {
          "type": "string",
          "enum": [
            "click",
            "close"
          ]
        },
        "button_index": {
          "type": "number",
          "description": "Button to click (action=click)."
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "notification_id",
        "action"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Click or close notification",
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_extension_install",
    "description": "Install a packed extension from the Chrome Web Store (ID or URL) or a base64 .crx.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "store_id_or_url": {
          "type": "string"
        },
        "crx_base64": {
          "type": "string"
        },
        "filename": {
          "type": "string"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "title": "Install packed extension",
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_extension_set_enabled",
    "description": "Enable or disable an installed extension.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "extension_id": {
          "type": "string",
          "description": "Extension ID (32 chars a-p), as returned by browsish_extension_list or browsish_extension_load_unpacked."
        },
        "enabled": {
          "type": "boolean"
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "extension_id",
        "enabled"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Enable or disable extension",
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  {
    "name": "browsish_extension_uninstall",
    "description": "Uninstall an extension.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "extension_id": {
          "type": "string",
          "description": "Extension ID (32 chars a-p), as returned by browsish_extension_list or browsish_extension_load_unpacked."
        },
        "instance": {
          "type": "string",
          "description": "Optional Browsish browser instance slug or ID to target. Omit to use the currently selected browser instance."
        }
      },
      "required": [
        "extension_id"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "title": "Uninstall extension",
      "readOnlyHint": false,
      "destructiveHint": true,
      "openWorldHint": true
    }
  }
];

export const CONTAINER_TOOL_NAMES = new Set<string>(
  CONTAINER_MCP_TOOLS.map((t) => t.name),
);
