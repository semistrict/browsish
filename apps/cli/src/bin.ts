/** The `loopin` executable: the npm `bin` (dist/cli.js) and optional standalone SEA binary. */
import { detectProgramName, runCli } from "./cli";
import { startDaemonServer, stopDaemon, tryRunViaDaemon } from "./daemon";

const argv = process.argv.slice(2);

async function main(): Promise<void> {
  if (argv[0] === "__daemon") {
    const handle = await startDaemonServer({
      onExit: () => process.exit(0),
    });
    const shutdown = () => {
      void handle.close().finally(() => process.exit(0));
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  if (argv[0] === "daemon" && argv[1] === "stop") {
    const stopped = await stopDaemon();
    process.stdout.write(stopped ? "Stopped loopin daemon.\n" : "No loopin daemon running.\n");
    return;
  }

  const programName = detectProgramName(process.argv);
  const viaDaemon = await tryRunViaDaemon(argv, programName);
  if (viaDaemon !== null) {
    if (viaDaemon.stdout) process.stdout.write(viaDaemon.stdout);
    if (viaDaemon.stderr) process.stderr.write(viaDaemon.stderr);
    if (viaDaemon.exitCode !== 0) process.exit(viaDaemon.exitCode);
    return;
  }

  const code = await runCli(argv, { programName });
  if (argv[0] === "pair" || argv[0] === "unpair" || argv[0] === "logout" || argv[0] === "local") {
    await stopDaemon().catch(() => {});
  }
  if (code !== 0) process.exit(code);
}

void main();
