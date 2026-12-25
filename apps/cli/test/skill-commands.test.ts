import { BUILTIN_MANIFEST, loopinBrowserSkill } from "@loopin/mcp-tools";
import { describe, expect, it } from "vitest";
import { LOCAL_ONLY_CLI_COMMANDS } from "../src/runtime";

/** Options every command takes. */
const GLOBAL_FLAGS = ["tab", "json", "help", "session", "local"];

/** Each `loopin <command> ...` of the skill, from its code blocks and inline code. */
function commandsInSkill(): Array<{ line: string; command: string; flags: string[] }> {
  const code = [...loopinBrowserSkill().matchAll(/```sh\n([\s\S]*?)```|`(loopin [^`]+)`/g)].map((m) => m[1] ?? m[2]!);
  return [...code.join("\n").matchAll(/^loopin ([a-z][a-z-]*)(.*)$/gm)].map(([line, command, rest]) => {
    const options = rest!.replace(/'[^']*'?|"[^"]*"?/g, "").replace(/#.*$/, "");
    return { line, command: command!, flags: [...options.matchAll(/--([a-z-]+)/g)].map((m) => m[1]!) };
  });
}

describe("the loopin-browser skill", () => {
  it("names only commands and options this CLI has", () => {
    const uses = commandsInSkill();
    expect(uses.length).toBeGreaterThan(30);
    const catalog = new Map(BUILTIN_MANIFEST.commands.map((entry) => [entry.cli, entry]));
    for (const { line, command, flags } of uses) {
      const entry = catalog.get(command);
      if (!entry) {
        expect([...LOCAL_ONLY_CLI_COMMANDS], line).toContain(command);
        continue;
      }
      const known = [...entry.params.map((param) => param.cli?.flag), entry.cliExtras?.outFileFlag, ...GLOBAL_FLAGS];
      for (const flag of flags) expect(known, line).toContain(flag);
    }
  });
});
