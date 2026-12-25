import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pkg from "../package.json";
import { LoopinRelayClient, type LoopinRelayClientOptions } from "./client";
import { createFileConfigStore, defaultConfigPath } from "./config";
import { runCli } from "./cli";
import { resolveSelfSpawnSpec } from "./self-spawn";

const IDLE_TIMEOUT_MS = 5 * 60_000;
const DIR_CHECK_INTERVAL_MS = 30_000;
const CONNECT_TIMEOUT_MS = 150;
const REQUEST_TIMEOUT_MS = 65_000;
const MAX_UNIX_SOCKET_PATH = 96;

const SKIP_DAEMON_COMMANDS = new Set([
  "mcp",
  "login",
  "logout",
  "skill",
  "skills",
  "daemon",
  "__daemon",
  "pair",
  "unpair",
  "local",
  "browser",
]);

/** Settings of a single command. The daemon gets them with each request and must not keep its own. */
const REQUEST_ENV = ["LOOPIN_SESSION", "LOOPIN_ORIGIN", "LOOPIN_LOCAL", "BOUNCER_ISSUER", "BROWSISH_URL"] as const;

interface DaemonRequest {
  type: "exec" | "stop" | "ping";
  version: string;
  argv?: string[];
  programName?: string;
  env?: Record<string, string | undefined>;
  cwd?: string;
}

interface DaemonResponse {
  stale?: boolean;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  pid?: number;
  version?: string;
}

export function daemonBuildVersion(scriptPath = process.argv[1] || ""): string {
  try {
    if (scriptPath && existsSync(scriptPath)) {
      const st = statSync(scriptPath);
      return `${pkg.version}:${Math.floor(st.mtimeMs)}:${st.size}`;
    }
  } catch {
    // Fall back to package version (e.g. SEA binary where argv[1] may not be a file)
  }
  return pkg.version;
}

export function resolveDaemonSocketPath(configPath = defaultConfigPath()): string {
  const dir = dirname(configPath);
  const direct = join(dir, "daemon.sock");
  if (direct.length <= MAX_UNIX_SOCKET_PATH) {
    return direct;
  }
  // macOS sun_path is capped at 104 bytes; hash long temp/worktree paths into tmpdir.
  const digest = createHash("sha256").update(dir).digest("hex").slice(0, 16);
  return join(tmpdir(), `loopin-d-${digest}.sock`);
}

function firstCommandToken(argv: readonly string[]): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") return argv[i + 1] ?? null;
    if (token === "--session" || token === "--origin" || token === "--issuer") {
      i += 1;
      continue;
    }
    if (token.startsWith("--session=") || token.startsWith("--origin=") || token.startsWith("--issuer=")) {
      continue;
    }
    if (token === "--json" || token === "--local" || token === "--cloud") continue;
    if (token === "-h" || token === "--help" || token === "-v" || token === "--version") {
      return null;
    }
    if (token.startsWith("-")) continue;
    return token;
  }
  return null;
}

export function shouldUseDaemon(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (process.platform === "win32") return false;
  if (env.LOOPIN_NO_DAEMON === "1" || env.LOOPIN_DAEMON === "1") return false;
  if (argv.length === 0) return false;
  if (argv.includes("-h") || argv.includes("--help") || argv.includes("-v") || argv.includes("--version")) {
    return false;
  }
  // Commands reading from stdin ("-") run directly so stdin streams naturally.
  if (argv.includes("-")) return false;
  const cmd = firstCommandToken(argv);
  if (!cmd || SKIP_DAEMON_COMMANDS.has(cmd)) return false;
  return true;
}

function sendSocketRequest(
  socketPath: string,
  req: DaemonRequest,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<DaemonResponse | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val: DaemonResponse | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(reqTimer);
      socket.destroy();
      resolve(val);
    };

    const socket = createConnection(socketPath);
    const connectTimer = setTimeout(() => done(null), CONNECT_TIMEOUT_MS);
    const reqTimer = setTimeout(() => done(null), timeoutMs);

    let buf = "";
    socket.on("connect", () => {
      clearTimeout(connectTimer);
      socket.write(`${JSON.stringify(req)}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        try {
          done(JSON.parse(buf.slice(0, nl)) as DaemonResponse);
        } catch {
          done(null);
        }
      }
    });
    socket.on("error", () => done(null));
    socket.on("end", () => {
      if (buf.trim()) {
        try {
          done(JSON.parse(buf.trim()) as DaemonResponse);
          return;
        } catch {
          // fall through
        }
      }
      done(null);
    });
  });
}

function spawnBackgroundDaemon(): void {
  try {
    const { command, prefixArgs } = resolveSelfSpawnSpec();
    const env: NodeJS.ProcessEnv = { ...process.env, LOOPIN_DAEMON: "1" };
    for (const name of REQUEST_ENV) delete env[name];
    const child = spawn(command, [...prefixArgs, "__daemon"], { detached: true, stdio: "ignore", env });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Non-fatal: caller executes in-process.
  }
}

export async function tryRunViaDaemon(
  argv: string[],
  programName: string,
): Promise<{ stdout: string; stderr: string; exitCode: number } | null> {
  if (!shouldUseDaemon(argv)) return null;
  const socketPath = resolveDaemonSocketPath();
  const version = daemonBuildVersion();

  if (!existsSync(socketPath)) {
    spawnBackgroundDaemon();
    return null;
  }

  const resp = await sendSocketRequest(socketPath, {
    type: "exec",
    version,
    argv,
    programName,
    env: Object.fromEntries(REQUEST_ENV.map((name) => [name, process.env[name]])),
    cwd: process.cwd(),
  });

  if (!resp || resp.stale) {
    // Socket was stale, dead, or running an older CLI build: spawn fresh daemon in background
    // and execute this command immediately in-process so command #1 has zero extra wait.
    spawnBackgroundDaemon();
    return null;
  }

  return {
    stdout: resp.stdout ?? "",
    stderr: resp.stderr ?? "",
    exitCode: resp.exitCode ?? 0,
  };
}

export async function stopDaemon(configPath = defaultConfigPath()): Promise<boolean> {
  const socketPath = resolveDaemonSocketPath(configPath);
  if (!existsSync(socketPath)) return false;
  const resp = await sendSocketRequest(
    socketPath,
    { type: "stop", version: daemonBuildVersion() },
    2_000,
  );
  if (!resp) {
    try {
      rmSync(socketPath, { force: true });
    } catch {
      // ignore
    }
    return false;
  }
  return true;
}

export interface DaemonServerHandle {
  socketPath: string;
  close(): Promise<void>;
}

export async function startDaemonServer(options: {
  configPath?: string;
  socketPath?: string;
  version?: string;
  idleTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  onExit?: () => void;
} = {}): Promise<DaemonServerHandle> {
  const configPath = options.configPath ?? defaultConfigPath();
  const configDir = dirname(configPath);
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const socketPath = options.socketPath ?? resolveDaemonSocketPath(configPath);
  const version = options.version ?? daemonBuildVersion();
  const idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;

  try {
    rmSync(socketPath, { force: true });
  } catch {
    // ignore
  }

  const store = createFileConfigStore(configPath);
  const clientPool = new Map<string, LoopinRelayClient>();
  let activeRequests = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const getClient = (opts: LoopinRelayClientOptions): LoopinRelayClient => {
    const key = `${opts.origin ?? ""}|${opts.issuer ?? ""}|${opts.browsishUrl ?? ""}|${opts.agent ?? ""}|${opts.local ?? ""}`;
    let client = clientPool.get(key);
    if (!client) {
      client = new LoopinRelayClient({
        ...opts,
        fetchImpl: opts.fetchImpl ?? options.fetchImpl,
      });
      clientPool.set(key, client);
    }
    return client;
  };

  let server: Server;

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (idleTimer) clearTimeout(idleTimer);
    clearInterval(dirWatcher);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    try {
      rmSync(socketPath, { force: true });
    } catch {
      // ignore
    }
    options.onExit?.();
  };

  const resetIdleTimer = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    if (activeRequests > 0 || closed) return;
    idleTimer = setTimeout(() => {
      void close();
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  // Auto-exit if our config directory disappears (e.g. disposable test/bench temp dir cleaned up).
  const dirWatcher = setInterval(() => {
    if (!existsSync(configDir)) {
      void close();
    }
  }, DIR_CHECK_INTERVAL_MS);
  dirWatcher.unref?.();

  const handleSocket = (socket: Socket): void => {
    let buf = "";
    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const rawLine = buf.slice(0, nl);
      buf = "";

      void (async () => {
        let req: DaemonRequest;
        try {
          req = JSON.parse(rawLine) as DaemonRequest;
        } catch {
          socket.end(`${JSON.stringify({ exitCode: 1, stderr: "Invalid daemon request\n" })}\n`);
          return;
        }

        if (req.type === "ping") {
          socket.end(`${JSON.stringify({ pid: process.pid, version })}\n`);
          return;
        }

        if (req.type === "stop") {
          socket.end(`${JSON.stringify({ exitCode: 0 })}\n`);
          void close();
          return;
        }

        if (req.version !== version) {
          socket.end(`${JSON.stringify({ stale: true })}\n`);
          void close();
          return;
        }

        activeRequests += 1;
        if (idleTimer) clearTimeout(idleTimer);
        const outLines: string[] = [];
        const errLines: string[] = [];
        let exitCode = 1;
        try {
          exitCode = await runCli(req.argv ?? [], {
            store,
            fetchImpl: options.fetchImpl,
            programName: req.programName ?? "loopin",
            env: req.env,
            cwd: req.cwd,
            getClient,
            io: {
              stdout: (text) => outLines.push(`${text}\n`),
              stderr: (text) => errLines.push(`${text}\n`),
            },
          });
        } catch (err) {
          errLines.push(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
          exitCode = 1;
        } finally {
          activeRequests -= 1;
          resetIdleTimer();
        }

        const resp: DaemonResponse = {
          stdout: outLines.join(""),
          stderr: errLines.join(""),
          exitCode,
        };
        socket.end(`${JSON.stringify(resp)}\n`);
      })();
    });
  };

  server = createServer(handleSocket);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      try {
        chmodSync(socketPath, 0o600);
      } catch {
        // ignore
      }
      resolve();
    });
  });

  resetIdleTimer();
  return { socketPath, close };
}
