import { HttpPathSchema, type ProblemReportSource } from "@loopin/protocol";
import type { ManifestExecutionRuntime, SharedTabsListing } from "@loopin/mcp-tools";
import type { LoopinRelayClient, TabsListOutcome } from "./client";
import { submitProblemReport } from "./reports";

export const LOCAL_ONLY_CLI_COMMANDS: ReadonlySet<string> = new Set([
  "local",
  "login",
  "logout",
  "pair",
  "unpair",
  "status",
  "session",
  "sessions",
  "skills",
  "skill",
  "mcp",
  "browsers",
  "browser",
  "tabs",
  "select",
  "daemon",
  "browsish",
]);

function encodeQueryParams(path: string, params: Record<string, unknown>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) query.append(key, String(item));
    } else {
      query.set(key, String(value));
    }
  }
  const qs = query.toString();
  if (!qs) return path;
  return `${path}${path.includes("?") ? "&" : "?"}${qs}`;
}

async function readHttpError(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { message?: string; error?: string };
    if (typeof body.message === "string" && body.message.trim()) return body.message;
    if (typeof body.error === "string" && body.error.trim()) return body.error;
  } catch {
    // Non-JSON error
  }
  return `${fallback} (HTTP ${res.status})`;
}

export function createCliManifestRuntime(
  client: LoopinRelayClient,
  options: {
    source: ProblemReportSource;
    cliVersion: string;
    buildTabsListing?: (outcome: TabsListOutcome) => SharedTabsListing;
  },
): ManifestExecutionRuntime {
  return {
    async runTabRpc(command, tab, runOptions) {
      const outcome = await client.executeCommand(command, { tab, signal: runOptions?.signal });
      const listing =
        options.buildTabsListing && outcome.ok && outcome.result.type === "snapshot"
          ? options.buildTabsListing(await client.listTabs())
          : undefined;
      return {
        outcome,
        shareId: outcome.ok ? outcome.shareId : undefined,
        listing,
      };
    },
    runBrowserInventory: (browser) => client.inventory(browser),
    runBrowserCommand: (command, browser) => client.runBrowserCommand(command, browser),
    submitProblemReport: (input) =>
      submitProblemReport(client, input, {
        source: options.source,
        cliVersion: options.cliVersion,
      }),
    async runHttpRequest({ method, path, auth, params }) {
      const safePath = HttpPathSchema.parse(path);
      const isQueryMethod = method === "GET" || method === "DELETE";
      const targetPath = isQueryMethod ? encodeQueryParams(safePath, params) : safePath;
      const init: RequestInit = isQueryMethod
        ? { method }
        : {
            method,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(params),
          };
      const res =
        auth === "bearer"
          ? await client.authorizedFetch(targetPath, init)
          : await client.publicFetch(targetPath, init);
      if (res.status === 401) {
        throw new Error("Session rejected by server. Run 'loopin login' again.");
      }
      if (!res.ok) {
        throw new Error(await readHttpError(res, `${method} ${safePath} failed`));
      }
      const contentType = res.headers.get("Content-Type") ?? "";
      if (contentType.includes("application/json")) {
        return await res.json();
      }
      return await res.text();
    },
  };
}
