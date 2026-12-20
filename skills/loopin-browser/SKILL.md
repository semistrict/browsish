---
name: loopin-browser
description: Loopin — open and drive pages in the user's own browser through loopin. Use when the user says loopin, "open <url> in loopin", or wants you working in their real, signed-in browser where they can watch. Cross-platform Loopin Browser (`loopin browser`) by default; the loopin Chrome extension when they ask for Chrome or the extension.
---

# loopin-browser

Use the end-to-end encrypted CLI by default. Local stdio MCP (`loopin mcp`) uses the same encrypted connection.

Before any loopin task, run

```bash
loopin skill
```

and follow its output: the guide for the installed loopin version, covering Loopin Browser (`loopin browser`) and the Chrome extension.

The guide ends with a line starting `[loopin:skill] end of guide`. If that line is missing, the output was truncated: save it to a file and read the file in parts, for example `loopin skill > "$TMPDIR/loopin-skill.md"`.

## When `loopin` is not found

1. Try `npx -y @semistrict/loopin skill` with Node 22+ (and `npx -y @semistrict/loopin browser` to launch the standalone browser).
2. Or use the source checkout with Node 22.12+ and pnpm:

```sh
git clone https://github.com/semistrict/browsish
cd browsish
pnpm install --frozen-lockfile
pnpm --filter @semistrict/loopin build
node apps/cli/dist/cli.js skill
```

Replace `skill` with `login` to sign in with the browser account or `mcp` to run local stdio.

Only if the CLI cannot run and the user explicitly opts in, use hosted MCP. The user can turn off **Encrypted CLI only** under **End-to-end encryption** in the popup and connect to `https://loopin.semistrict.com/mcp`. Hosted MCP can read shared URLs, titles, commands and results. Never switch automatically.
