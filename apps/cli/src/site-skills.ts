import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { defaultConfigPath } from "./config";

const identifier = /^[a-z0-9][a-z0-9_-]{0,63}$/;
function checkName(name: string): string {
  if (!identifier.test(name)) throw new Error("Use 1–64 lowercase letters, digits, underscores or hyphens, starting with a letter or digit.");
  return name;
}

function exactOrigin(value: unknown): string {
  const url = typeof value === "string" && /^https?:\/\/[^/?#*@\\\s]+\/?$/i.test(value) ? URL.parse(value) : null;
  if (!url || url.hostname.includes("*")) throw new Error("Specify one exact origin, e.g. https://example.com (no paths or wildcards).");
  return url.origin;
}

function readFile(dir: string, filename: string): string {
  const path = join(dir, filename);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 256 * 1024) throw new Error(`Expected a regular file up to 256 KiB at ${path}`);
  return readFileSync(path, "utf8");
}

const sample = `({ selector = "h1, h2" }) =>
  Array.from(document.querySelectorAll(selector), heading => heading.textContent.trim())
`;

const highlight = `({ color = "gold" }) => {
  const headings = document.querySelectorAll("h1, h2");
  for (const heading of headings) heading.style.backgroundColor = color;
  return headings.length;
}
`;

export class SiteSkills {
  constructor(readonly root = join(dirname(defaultConfigPath()), "skills")) {}

  private directory(name: string) {
    const dir = join(this.root, checkName(name));
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Unknown website skill: ${name}`);
    return dir;
  }

  init(name: string, site: string) {
    const origin = exactOrigin(site);
    const dir = join(this.root, checkName(name));
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    mkdirSync(dir, { mode: 0o700 });
    const files = {
      "skill.json": JSON.stringify({ origin }, null, 2) + "\n",
      "SKILL.md": `# ${name} on ${origin}\n\nUse run to read headings (optional selector). Use highlight to mark headings (optional color).\n\nloopin skills run ${name} --description "Reading headings"\nloopin skills run ${name} highlight --description "Highlighting headings"\n`,
      "run.js": sample,
      "highlight.js": highlight,
    };
    for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text, { mode: 0o600, flag: "wx" });
    return dir;
  }

  setEnabled(name: string, enabled: boolean) {
    const marker = join(this.directory(name), ".disabled");
    if (enabled) rmSync(marker, { force: true });
    else if (!existsSync(marker)) writeFileSync(marker, "", { mode: 0o600, flag: "wx" });
  }

  private describe(name: string) {
    const dir = this.directory(name);
    const origin = exactOrigin(JSON.parse(readFile(dir, "skill.json"))?.origin);
    const actions = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
      .map((entry) => entry.name.slice(0, -3)).filter((id) => identifier.test(id)).sort();
    return { name, origin, enabled: !existsSync(join(dir, ".disabled")), actions };
  }

  list() {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && identifier.test(entry.name) && existsSync(join(this.root, entry.name, "skill.json")))
      .map((entry) => entry.name).sort().map((name) => {
        try {
          return this.describe(name);
        } catch (err) {
          return { name, error: String(err) };
        }
      });
  }

  inspect(name: string) {
    const skill = this.describe(name);
    const dir = this.directory(name);
    const guide = readFile(dir, "SKILL.md");
    const scripts = Object.fromEntries(skill.actions.map((id) => [id, readFile(dir, id + ".js")]));
    return { ...skill, guide, scripts };
  }

  action(name: string, action = "run") {
    const skill = this.describe(name);
    if (!skill.enabled) throw new Error(`Website skill ${name} is disabled.`);
    if (!skill.actions.includes(checkName(action))) throw new Error(`No action ${action}.js in ${name}.`);
    const source = readFile(this.directory(name), action + ".js");
    if (!source.trim()) throw new Error("Empty website skill action.");
    return { name, action, origin: skill.origin, source };
  }
}

export type SiteAction = ReturnType<SiteSkills["action"]>;

// The browser evaluates the function. Arguments travel as data, even for "__proto__".
export function pageFunction({ origin, source }: SiteAction, args: Record<string, unknown>) {
  return `async () => {
    if (location.origin !== ${JSON.stringify(origin)}) throw new Error("Website skill origin changed");
    const action = (
${source.trim().replace(/;$/, "")}
    );
    return await action(JSON.parse(${JSON.stringify(JSON.stringify(args))}));
  }`;
}
