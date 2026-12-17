/** The same checkout works for CLI commands and the local stdio server. */
export const LOOPIN_REPOSITORY = "https://github.com/semistrict/browsish";
export const CLI_FROM_SOURCE = [
  `git clone ${LOOPIN_REPOSITORY}`,
  "cd browsish",
  "pnpm install --frozen-lockfile",
  "pnpm --filter @semistrict/loopin build",
  "node apps/cli/dist/cli.js login",
].join("\n");
