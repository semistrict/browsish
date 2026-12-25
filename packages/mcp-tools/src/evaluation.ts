import { SANDBOX_API_ID, SANDBOX_API_TYPES, type ConnectedBrowser } from "@loopin/protocol";

export const EVALUATION_API_URI = "loopin://evaluation/api";

function describeBrowser({ browserName, browserPrefix, evaluationApi }: ConnectedBrowser): string {
  const label = `- ${browserName} browser=${browserPrefix}`;
  if (evaluationApi === SANDBOX_API_ID) return `${label} — sandbox, supports the page API below.`;
  if (evaluationApi === "native") return `${label} — live page interpreter. Use document or the ref argument. No page proxy.`;
  if (evaluationApi) return `${label} — different API version (${evaluationApi}). Check for updates before using page.`;
  return `${label} — API unknown. This browser did not report its capabilities. Do not assume sandbox isolation.`;
}

/** Use the same description and JavaScript for CLI and MCP. */
function example(description: string, source: string, ref?: string) {
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  return [
    "```sh",
    `loopin eval --description ${quote(description)}${ref ? ` --ref ${ref}` : ""} ${quote(source)}`,
    "```",
    "",
    "browser_evaluate",
    "```json",
    JSON.stringify({ description, function: source, ref }, null, 2),
    "```",
  ].join("\n");
}

/** Read connection metadata only. Help stays usable offline and never dispatches a tab command. */
export async function evaluationReference(list: () => Promise<ConnectedBrowser[]>): Promise<string> {
  let status: string;
  try {
    const browsers = await list();
    status = browsers.length ? browsers.map(describeBrowser).join("\n") : "No connected browsers.";
  } catch {
    status = "Browser discovery unavailable. Showing the bundled reference only.";
  }

  return `# Loopin evaluation API

${status}

The first character of a tab share ID identifies its browser. Pass a JavaScript function to browser_evaluate or loopin eval. Use ref to pass an element as the first argument and select its frame. Return a JSON value or a promise for one.

Include a short description of what the script does. This optional text appears on the page, in the popup and in the toolbar tooltip. Use at most 80 characters and omit sensitive data. Use element to name the target and description to explain the action.

## Reads on either host

${example("Reading the page title", "() => document.title")}

Use a ref from the latest snapshot in place of e12.

${example("Reading the selected text", "(el) => el.textContent", "e12")}

## Chrome sandbox (${SANDBOX_API_ID})

The document, window, location and optional element argument describe a snapshot of one frame. It has no layout engine, live page globals, cookies, direct network access or extension APIs. Snapshot edits stay local except for supported background highlights.

Use page for live operations. Await each call. A selector that matches nothing returns null or an empty array. Handles expire when the element is replaced, the document changes, sharing ends or the evaluation finishes.

\`\`\`ts
${SANDBOX_API_TYPES}
\`\`\`

${example("Reading section headings", `async () => {
  const headings = await page.querySelectorAll("h1, h2")
  return Promise.all(headings.map(heading => heading.textContent()))
}`)}

${example("Filling the search field", `async () => {
  const field = await page.querySelector("input[type=search]")
  if (!field) return null
  await field.fill("release notes")
  return await field.value()
}`)}

Use value() for form values. It rejects password, hidden and file inputs. fill() supports editable text fields and textareas and fires input and change events. getAttribute() blocks value, nonce, srcdoc and names beginning with on.

The sandbox allows 8 seconds, 500 live calls per evaluation and 500 matches per query. Use built-in browser commands for navigation. Pass JavaScript without TypeScript annotations.`;
}
