import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { startLoopinBenchEnv, type LoopinBenchEnv } from "./loopin-env.ts";
import { BENCH_TASKS, startBenchServer, type BenchResult, type BenchTask } from "./server.ts";

const execFileAsync = promisify(execFile);

type ArmName = "loopin-cli" | "loopin-mcp" | "playwright-mcp" | "agent-browser";
const ALL_ARMS: readonly ArmName[] = ["loopin-cli", "loopin-mcp", "playwright-mcp", "agent-browser"];

interface ToolTraceEntry {
  index: number;
  name: string;
  inputSummary: string;
  resultChars: number;
  isError: boolean;
  errorPreview?: string;
}

interface RunMetrics {
  arm: ArmName;
  taskId: string;
  suite: BenchTask["suite"];
  passed: boolean;
  rawReward: number;
  reason: string;
  turns: number;
  toolCalls: number;
  toolErrors: number;
  toolResultChars: number;
  maxToolResultChars: number;
  inputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalContextTokens: number;
  costUsd: number;
  durationMs: number;
  apiDurationMs: number;
  nonApiDurationMs: number;
  toolBreakdown: Record<string, number>;
  trace: ToolTraceEntry[];
  finalText: string;
  benchDetails?: Record<string, unknown>;
}

function parseCliFlags(argv: readonly string[]): {
  arms: ArmName[];
  tasks: BenchTask[];
  model: string;
  outPath: string;
  skipMicro: boolean;
  resume: boolean;
} {
  let armsArg = ALL_ARMS.join(",");
  let tasksArg = "all";
  let model = "claude-haiku-4-5-20251001";
  let outPath = `/tmp/loopin-bench-results/run-${Date.now()}.json`;
  let skipMicro = false;
  let resume = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--arms" && argv[i + 1]) {
      armsArg = argv[++i]!;
    } else if (arg === "--tasks" && argv[i + 1]) {
      tasksArg = argv[++i]!;
    } else if (arg === "--model" && argv[i + 1]) {
      model = argv[++i]!;
    } else if (arg === "--out" && argv[i + 1]) {
      outPath = argv[++i]!;
    } else if (arg === "--skip-micro") {
      skipMicro = true;
    } else if (arg === "--resume") {
      resume = true;
    }
  }

  const arms = armsArg
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is ArmName => (ALL_ARMS as readonly string[]).includes(s));

  let tasks: BenchTask[];
  if (tasksArg === "all") {
    tasks = BENCH_TASKS.filter((t) => t.suite !== "live");
  } else if (tasksArg === "miniwob" || tasksArg === "spa" || tasksArg === "live") {
    tasks = BENCH_TASKS.filter((t) => t.suite === tasksArg);
  } else {
    const wanted = new Set(tasksArg.split(",").map((s) => s.trim()));
    tasks = BENCH_TASKS.filter((t) => wanted.has(t.id));
  }

  return { arms, tasks, model, outPath, skipMicro, resume };
}

function systemPromptForArm(arm: ArmName): string {
  switch (arm) {
    case "loopin-cli":
      return [
        "You are a fast, accurate browser automation agent using the `loopin` CLI via Bash.",
        "Available commands (always prefer concise commands):",
        "  loopin navigate <url>                  # navigate current tab to url",
        "  loopin open <url>                      # open url in a new tab",
        "  loopin snapshot [--interactive] [--include <pat>]",
        "  loopin click <ref> --element <desc>    # click element ref (or --selector <css> fallback when an element has no ARIA ref)",
        "  loopin type <ref> <text> --element <desc> [--submit]  # replaces existing text automatically",
        "  loopin select-option <ref> <val...> --element <desc>",
        "  loopin fill-form '<json-fields>'       # batch multiple textbox/checkbox/radio/combobox fields in one call, e.g. '[{\"ref\":\"e5\",\"type\":\"checkbox\",\"value\":true}]'",
        "  loopin press <key>",
        "  loopin wait --text <str> | --time <sec>",
        "  loopin eval '<js-fn>'                  # sandboxed JS: read DOM snapshot or use async () => { await page.querySelector(...).click() }",
        "Notes: `loopin navigate <url>` reuses the active tab and returns a snapshot directly. Refs go stale after DOM mutations. You may chain independent actions or use `loopin eval` when helpful.",
        "Finish as soon as the task is completed on the page and report briefly.",
      ].join("\n");

    case "loopin-mcp":
      return [
        "You are a fast, accurate browser automation agent using the Loopin MCP browser tools.",
        "Start by navigating the active tab with `browser_navigate` (or `browser_open_tab` if needed) to the target URL, inspect the page with `browser_snapshot` (use `onlyInteractive: true` or `includePatterns` on large pages if helpful), and interact using `browser_click`, `browser_type`, `browser_fill_form`, `browser_select_option`, `browser_press_key`, `browser_wait_for`, or `browser_evaluate`.",
        "Finish as soon as the task is completed on the page and report briefly.",
      ].join("\n");

    case "playwright-mcp":
      return [
        "You are a fast, accurate browser automation agent using the Playwright MCP browser tools.",
        "Start by navigating to the target URL with `browser_navigate`, inspect the page with `browser_snapshot`, and interact using the Playwright MCP tools (`browser_click`, `browser_type`, `browser_fill_form`, `browser_select_option`, `browser_press_key`, `browser_wait_for`, `browser_evaluate`).",
        "Finish as soon as the task is completed on the page and report briefly.",
      ].join("\n");

    case "agent-browser":
      return [
        "You are a fast, accurate browser automation agent using the `agent-browser` CLI via Bash.",
        "Available commands:",
        "  agent-browser open <url>               # navigate to url",
        "  agent-browser snapshot [-i] [-c]       # accessibility tree with @eN refs (-i interactive only, -c compact)",
        "  agent-browser click @e1                # click ref or selector",
        "  agent-browser fill @e1 <text>          # clear and fill input",
        "  agent-browser type @e1 <text>          # type into input",
        "  agent-browser select @e1 <val>         # select dropdown option",
        "  agent-browser check @e1 / uncheck @e1",
        "  agent-browser press <key>",
        "  agent-browser wait <ms|selector>",
        "  agent-browser eval <js>",
        "Finish as soon as the task is completed on the page and report briefly.",
      ].join("\n");
  }
}

function summarizeInput(name: string, input: Record<string, unknown>): string {
  if (name === "Bash" && typeof input.command === "string") {
    return input.command.replace(/\s+/g, " ").slice(0, 140);
  }
  return JSON.stringify(input).slice(0, 140);
}

function classifyToolCall(arm: ArmName, name: string, input: Record<string, unknown>): string {
  if (name === "Bash" && typeof input.command === "string") {
    const cmd = input.command.trim();
    if (arm === "loopin-cli") {
      const m = /\bloopin\s+([a-z0-9_-]+)/.exec(cmd);
      return m?.[1] ? `loopin:${m[1]}` : "bash:other";
    }
    if (arm === "agent-browser") {
      const m = /\bagent-browser\s+([a-z0-9_-]+)/.exec(cmd);
      return m?.[1] ? `ab:${m[1]}` : "bash:other";
    }
  }
  return name.replace(/^mcp__[^_]+__/, "");
}

function extractResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && "text" in item && typeof (item as { text: unknown }).text === "string") {
          return (item as { text: string }).text;
        }
        return JSON.stringify(item);
      })
      .join("\n");
  }
  return content == null ? "" : JSON.stringify(content);
}

async function runClaudeArm(opts: {
  arm: ArmName;
  task: BenchTask;
  url: string;
  model: string;
  loopinEnv?: LoopinBenchEnv;
  workDir: string;
  wrapperBinDir?: string;
}): Promise<{
  metrics: Omit<RunMetrics, "passed" | "rawReward" | "reason" | "benchDetails">;
}> {
  const { arm, task, url, model, loopinEnv, workDir, wrapperBinDir } = opts;
  const mcpConfigPath = join(workDir, `mcp-${arm}.json`);
  const args: string[] = [
    "-p",
    `Target URL: ${url}\n\nTask: ${task.prompt}`,
    "--model",
    model,
    "--output-format",
    "stream-json",
    "--verbose",
    "--max-turns",
    String(task.maxTurns),
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--dangerously-skip-permissions",
    "--system-prompt",
    systemPromptForArm(arm),
  ];

  const env: NodeJS.ProcessEnv = { ...process.env };

  if (arm === "loopin-cli") {
    args.push("--tools", "Bash", "--allowedTools", "Bash");
    if (wrapperBinDir) {
      env.PATH = `${wrapperBinDir}:${env.PATH ?? ""}`;
    }
  } else if (arm === "agent-browser") {
    args.push("--tools", "Bash", "--allowedTools", "Bash");
  } else if (arm === "loopin-mcp") {
    if (!loopinEnv) throw new Error("loopinEnv required for loopin-mcp");
    writeFileSync(
      mcpConfigPath,
      JSON.stringify({
        mcpServers: {
          loopin: {
            command: process.execPath,
            args: [loopinEnv.cliBin, "mcp"],
            env: loopinEnv.cliEnv,
          },
        },
      }),
    );
    args.push("--tools", "", "--mcp-config", mcpConfigPath);
  } else if (arm === "playwright-mcp") {
    writeFileSync(
      mcpConfigPath,
      JSON.stringify({
        mcpServers: {
          playwright: {
            command: "npx",
            args: ["-y", "@playwright/mcp", "--headless", "--viewport-size", "1280x900"],
          },
        },
      }),
    );
    args.push("--tools", "", "--mcp-config", mcpConfigPath);
  }

  const t0 = performance.now();
  const stdoutLines: string[] = [];
  let stderrText = "";

  await new Promise<void>((resolveProc, rejectProc) => {
    const child = spawn("claude", args, {
      cwd: workDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      rejectProc(new Error(`Claude timed out after 180s on ${arm}/${task.id}`));
    }, 180_000);

    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        if (line) stdoutLines.push(line);
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timeout);
      rejectProc(err);
    });
    child.on("close", () => {
      clearTimeout(timeout);
      if (buf.trim()) stdoutLines.push(buf.trim());
      resolveProc();
    });
  });

  const wallMs = Math.round(performance.now() - t0);
  const trace: ToolTraceEntry[] = [];
  const pendingTools = new Map<string, ToolTraceEntry>();
  const toolBreakdown: Record<string, number> = {};
  let toolResultChars = 0;
  let maxToolResultChars = 0;
  let toolErrors = 0;

  let turns = 0;
  let inputTokens = 0;
  let cacheCreationTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let durationMs = wallMs;
  let apiDurationMs = 0;
  let finalText = "";

  for (const line of stdoutLines) {
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (ev.type === "assistant" && ev.message && typeof ev.message === "object") {
      const msg = ev.message as { content?: Array<Record<string, unknown>> };
      for (const block of msg.content ?? []) {
        if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
          const input = (block.input && typeof block.input === "object" ? block.input : {}) as Record<string, unknown>;
          const key = classifyToolCall(arm, block.name, input);
          toolBreakdown[key] = (toolBreakdown[key] ?? 0) + 1;
          const entry: ToolTraceEntry = {
            index: trace.length + 1,
            name: key,
            inputSummary: summarizeInput(block.name, input),
            resultChars: 0,
            isError: false,
          };
          trace.push(entry);
          pendingTools.set(block.id, entry);
        }
      }
    } else if (ev.type === "user" && ev.message && typeof ev.message === "object") {
      const msg = ev.message as { content?: Array<Record<string, unknown>> };
      for (const block of msg.content ?? []) {
        if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
          const entry = pendingTools.get(block.tool_use_id);
          const text = extractResultText(block.content);
          const len = text.length;
          toolResultChars += len;
          if (len > maxToolResultChars) maxToolResultChars = len;
          const isErr = Boolean(block.is_error) || /^Error \[/.test(text.trim());
          if (isErr) toolErrors += 1;
          if (entry) {
            entry.resultChars = len;
            entry.isError = isErr;
            if (isErr) entry.errorPreview = text.slice(0, 180);
          }
        }
      }
    } else if (ev.type === "result") {
      turns = Number(ev.num_turns ?? turns);
      costUsd = Number(ev.total_cost_usd ?? 0);
      durationMs = Number(ev.duration_ms ?? wallMs);
      apiDurationMs = Number(ev.duration_api_ms ?? 0);
      finalText = typeof ev.result === "string" ? ev.result.slice(0, 1200) : "";
      const usage = (ev.usage ?? {}) as Record<string, unknown>;
      inputTokens = Number(usage.input_tokens ?? 0);
      cacheCreationTokens = Number(usage.cache_creation_input_tokens ?? 0);
      cacheReadTokens = Number(usage.cache_read_input_tokens ?? 0);
      outputTokens = Number(usage.output_tokens ?? 0);
    }
  }

  if (turns === 0 && stderrText) {
    finalText = `STDERR: ${stderrText.slice(0, 300)}`;
  }

  return {
    metrics: {
      arm,
      taskId: task.id,
      suite: task.suite,
      turns,
      toolCalls: trace.length,
      toolErrors,
      toolResultChars,
      maxToolResultChars,
      inputTokens,
      cacheCreationTokens,
      cacheReadTokens,
      outputTokens,
      totalContextTokens: inputTokens + cacheCreationTokens + cacheReadTokens + outputTokens,
      costUsd,
      durationMs,
      apiDurationMs,
      nonApiDurationMs: Math.max(0, durationMs - apiDurationMs),
      toolBreakdown,
      trace,
      finalText,
    },
  };
}

async function runMicroBench(
  benchOrigin: string,
  loopinEnv: LoopinBenchEnv | undefined,
): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {};
  const catalogUrl = `${benchOrigin}/app/catalog?runId=micro-1`;
  const tableUrl = `${benchOrigin}/app/admin-table?runId=micro-2`;

  if (loopinEnv) {
    await loopinEnv.resetForTask();
    const navCat = await loopinEnv.runCli("navigate", catalogUrl);
    const snapCatFull = await loopinEnv.runCli("snapshot");
    const snapCatInter = await loopinEnv.runCli("snapshot", "--interactive");
    const navTbl = await loopinEnv.runCli("navigate", tableUrl);
    const snapTblFull = await loopinEnv.runCli("snapshot");
    const snapTblInter = await loopinEnv.runCli("snapshot", "--interactive");
    const evalTbl = await loopinEnv.runCli("eval", "() => document.querySelectorAll('tbody tr').length");
    results["loopin-cli"] = {
      catalogNavigateMs: navCat.ms,
      catalogNavigateChars: navCat.stdout.length,
      catalogSnapshotFullMs: snapCatFull.ms,
      catalogSnapshotFullChars: snapCatFull.stdout.length,
      catalogSnapshotInteractiveMs: snapCatInter.ms,
      catalogSnapshotInteractiveChars: snapCatInter.stdout.length,
      tableNavigateMs: navTbl.ms,
      tableNavigateChars: navTbl.stdout.length,
      tableSnapshotFullMs: snapTblFull.ms,
      tableSnapshotFullChars: snapTblFull.stdout.length,
      tableSnapshotInteractiveMs: snapTblInter.ms,
      tableSnapshotInteractiveChars: snapTblInter.stdout.length,
      tableEvalMs: evalTbl.ms,
    };
  }

  // agent-browser micro-bench
  try {
    await execFileAsync("agent-browser", ["close", "--all"]).catch(() => {});
    const runAb = async (...args: string[]) => {
      const t0 = performance.now();
      const res = await execFileAsync("agent-browser", args, { timeout: 20_000 });
      return { stdout: res.stdout, ms: Math.round(performance.now() - t0) };
    };
    const openCat = await runAb("open", catalogUrl);
    const snapCatFull = await runAb("snapshot");
    const snapCatInter = await runAb("snapshot", "-i");
    const snapCatCompact = await runAb("snapshot", "-i", "-c");
    const openTbl = await runAb("open", tableUrl);
    const snapTblFull = await runAb("snapshot");
    const snapTblInter = await runAb("snapshot", "-i");
    const evalTbl = await runAb("eval", "document.querySelectorAll('tbody tr').length");
    await execFileAsync("agent-browser", ["close", "--all"]).catch(() => {});
    results["agent-browser"] = {
      catalogOpenMs: openCat.ms,
      catalogOpenChars: openCat.stdout.length,
      catalogSnapshotFullMs: snapCatFull.ms,
      catalogSnapshotFullChars: snapCatFull.stdout.length,
      catalogSnapshotInteractiveMs: snapCatInter.ms,
      catalogSnapshotInteractiveChars: snapCatInter.stdout.length,
      catalogSnapshotCompactMs: snapCatCompact.ms,
      catalogSnapshotCompactChars: snapCatCompact.stdout.length,
      tableOpenMs: openTbl.ms,
      tableSnapshotFullMs: snapTblFull.ms,
      tableSnapshotFullChars: snapTblFull.stdout.length,
      tableSnapshotInteractiveMs: snapTblInter.ms,
      tableSnapshotInteractiveChars: snapTblInter.stdout.length,
      tableEvalMs: evalTbl.ms,
    };
  } catch (err) {
    results["agent-browser-error"] = String(err);
  }

  return results;
}

function printSummaryTable(runs: readonly RunMetrics[], arms: readonly ArmName[]): void {
  console.log("\n================ PER-TASK RESULTS ================");
  const taskIds = [...new Set(runs.map((r) => r.taskId))];
  for (const taskId of taskIds) {
    console.log(`\nTask: ${taskId}`);
    console.log("  Arm             | Pass | Turns | Tools | Err | ResultKB | MaxKB | CostUSD | Wall(s) | NonAPI(s)");
    console.log("  ----------------|------|-------|-------|-----|----------|-------|---------|---------|----------");
    for (const arm of arms) {
      const r = runs.find((x) => x.taskId === taskId && x.arm === arm);
      if (!r) continue;
      console.log(
        `  ${arm.padEnd(15)} | ${(r.passed ? "PASS" : "FAIL").padEnd(4)} | ${String(r.turns).padStart(5)} | ${String(r.toolCalls).padStart(5)} | ${String(r.toolErrors).padStart(3)} | ${(r.toolResultChars / 1024).toFixed(1).padStart(8)} | ${(r.maxToolResultChars / 1024).toFixed(1).padStart(5)} | ${r.costUsd.toFixed(4).padStart(7)} | ${(r.durationMs / 1000).toFixed(1).padStart(7)} | ${(r.nonApiDurationMs / 1000).toFixed(1).padStart(9)}`,
      );
    }
  }

  console.log("\n================ AGGREGATE BY ARM ================");
  console.log("Arm             | Pass Rate | AvgTurns | AvgTools | AvgResKB | TotalCost | AvgWall(s) | AvgNonAPI(s)");
  console.log("----------------|-----------|----------|----------|----------|-----------|------------|-------------");
  for (const arm of arms) {
    const ar = runs.filter((r) => r.arm === arm);
    if (!ar.length) continue;
    const passed = ar.filter((r) => r.passed).length;
    const avgTurns = ar.reduce((s, r) => s + r.turns, 0) / ar.length;
    const avgTools = ar.reduce((s, r) => s + r.toolCalls, 0) / ar.length;
    const avgResKb = ar.reduce((s, r) => s + r.toolResultChars, 0) / ar.length / 1024;
    const totalCost = ar.reduce((s, r) => s + r.costUsd, 0);
    const avgWall = ar.reduce((s, r) => s + r.durationMs, 0) / ar.length / 1000;
    const avgNonApi = ar.reduce((s, r) => s + r.nonApiDurationMs, 0) / ar.length / 1000;
    console.log(
      `${arm.padEnd(15)} | ${`${passed}/${ar.length}`.padStart(9)} | ${avgTurns.toFixed(1).padStart(8)} | ${avgTools.toFixed(1).padStart(8)} | ${avgResKb.toFixed(1).padStart(8)} | $${totalCost.toFixed(3).padStart(8)} | ${avgWall.toFixed(1).padStart(10)} | ${avgNonApi.toFixed(1).padStart(12)}`,
    );
  }
}

async function main(): Promise<void> {
  const { arms, tasks, model, outPath, skipMicro, resume } = parseCliFlags(process.argv.slice(2));
  console.log(`Starting Browser-Use Benchmark: arms=[${arms.join(", ")}] tasks=${tasks.length} model=${model}`);

  let existingRuns: RunMetrics[] = [];
  if (resume && existsSync(outPath)) {
    try {
      const prev = JSON.parse(readFileSync(outPath, "utf8")) as { runs?: RunMetrics[] };
      existingRuns = prev.runs ?? [];
      console.log(`Resuming from ${outPath} (${existingRuns.length} completed runs loaded)`);
    } catch {
      existingRuns = [];
    }
  }

  const server = await startBenchServer();
  const needsLoopin = arms.includes("loopin-cli") || arms.includes("loopin-mcp");
  let loopinEnv: LoopinBenchEnv | undefined;
  const workDir = mkdtempSync(join(tmpdir(), "loopin-bench-work-"));
  const wrapperBinDir = join(workDir, "bin");
  mkdirSync(wrapperBinDir, { recursive: true });

  try {
    if (needsLoopin) {
      console.log("Booting self-contained Loopin stack (FakeBouncer + Worker/UserDO + MV3 Extension + E2EE CLI)...");
      loopinEnv = await startLoopinBenchEnv(server.origin, {
        allowAllWebOrigins: tasks.some((t) => t.suite === "live"),
      });
      const wrapperPath = join(wrapperBinDir, "loopin");
      const envExports = Object.entries(loopinEnv.cliEnv)
        .map(([k, v]) => `export ${k}=${JSON.stringify(v)}`)
        .join("\n");
      writeFileSync(
        wrapperPath,
        `#!/bin/sh\n${envExports}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(loopinEnv.cliBin)} "$@"\n`,
      );
      chmodSync(wrapperPath, 0o755);
      console.log(`Loopin ready (browser=${loopinEnv.browserPrefix})`);
    }

    let microBench: Record<string, unknown> = {};
    if (!skipMicro) {
      console.log("Running raw latency & snapshot-size micro-benchmark...");
      microBench = await runMicroBench(server.origin, loopinEnv);
      console.log("Micro-benchmark:", JSON.stringify(microBench, null, 2));
    }

    const runs: RunMetrics[] = [...existingRuns];
    for (const task of tasks) {
      for (const arm of arms) {
        if (runs.some((r) => r.taskId === task.id && r.arm === arm)) {
          console.log(`Skipping already-completed [${arm}] on ${task.id}`);
          continue;
        }
        if (arm === "loopin-cli" || arm === "loopin-mcp") {
          await loopinEnv!.resetForTask();
        } else if (arm === "agent-browser") {
          await execFileAsync("agent-browser", ["close", "--all"]).catch(() => {});
        }

        const { runId, url } = server.createRun(task);
        process.stdout.write(`Running [${arm}] on ${task.id}... `);

        const { metrics } = await runClaudeArm({
          arm,
          task,
          url,
          model,
          loopinEnv,
          workDir,
          wrapperBinDir,
        });

        if (arm === "agent-browser") {
          await execFileAsync("agent-browser", ["close", "--all"]).catch(() => {});
        }

        // Wait briefly for any in-flight beacon fetch from the page
        await new Promise((r) => setTimeout(r, 250));
        const benchRes: BenchResult | undefined = server.getResult(runId);

        let passed = Boolean(benchRes?.passed);
        let rawReward = benchRes?.rawReward ?? 0;
        let reason = benchRes?.reason ?? "no_result_submitted";

        if (task.suite === "live" && task.expectedPatterns && task.expectedPatterns.length > 0) {
          const lowerFinal = metrics.finalText.toLowerCase();
          const missing = task.expectedPatterns.filter((pat) => !lowerFinal.includes(pat.toLowerCase()));
          passed = missing.length === 0;
          rawReward = passed ? 1 : -1;
          reason = passed ? "matched_all_facts" : `missing: ${missing.join(", ")}`;
        }

        const full: RunMetrics = {
          ...metrics,
          passed,
          rawReward,
          reason,
          benchDetails: benchRes?.details,
        };
        runs.push(full);
        console.log(
          `${full.passed ? "PASS" : "FAIL"} (${full.reason}) | turns=${full.turns} tools=${full.toolCalls} err=${full.toolErrors} resKB=${(full.toolResultChars / 1024).toFixed(1)} cost=$${full.costUsd.toFixed(4)} wall=${(full.durationMs / 1000).toFixed(1)}s`,
        );

        // Save incremental checkpoint after each run
        mkdirSync(dirname(resolve(outPath)), { recursive: true });
        writeFileSync(outPath, JSON.stringify({ model, arms, microBench, runs }, null, 2));
      }
    }

    printSummaryTable(runs, arms);
    console.log(`\nSaved full benchmark report to: ${outPath}`);
  } finally {
    await loopinEnv?.close();
    await server.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
