import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";

/** The slow link of lane `index`; `set(profile)` and `counters()` return its counters so far. */
export async function startShaper(index, cdpPort) {
  const name = `slow${index}`;
  const hostIp = `10.78.${index}.1`;
  const script = path.join(import.meta.dirname, "shaper.py");
  const proc = spawn("python3", ["-I", script, name, hostIp, `10.78.${index}.2`, "--forward", `${cdpPort}`], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = new Promise((resolve) => proc.once("exit", resolve));
  const lines = readline.createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const next = async () => {
    const { value, done } = await lines.next();
    if (done) throw new Error(`the shaper of ${name} ended`);
    return JSON.parse(value);
  };
  await next();
  const ask = (line) => {
    proc.stdin.write(`${JSON.stringify(line)}\n`);
    return next();
  };
  return {
    hostIp,
    launcher: ["ip", "netns", "exec", name],
    set: (profile) => ask(profile),
    counters: () => ask({}),
    stop: async () => {
      proc.stdin.end();
      await exited;
    },
  };
}
