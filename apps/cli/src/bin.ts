/** The `loopin` executable: the npm `bin` (dist/cli.js) and the standalone binary Loopin.app ships. */
import { detectProgramName, runCli } from "./cli";

void runCli(process.argv.slice(2), { programName: detectProgramName(process.argv) }).then((code) => {
  if (code !== 0) process.exit(code);
});
