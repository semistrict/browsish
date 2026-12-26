/**
 * `/api/loopin`: the panel of the Loopin built into the browser. The client draws it
 * (client/src/loopin_panel.ts); the agent runs in the browser's own Chromium, reached through the
 * container bridge (deploy/cloudflare/container/mcp/loopin.mjs).
 *
 * Loopin has no sign-in of its own here. While it is on, each request from the owner's page tops
 * up its session with one exchanged from the Browsish sign-in that request carries.
 */
import { BouncerError, type BouncerClient } from "@bouncer/client";

export const LOOPIN_PANEL_PATH = "/api/loopin";

/** Renew Loopin's one-hour session this long before it runs out. */
const SESSION_RENEW_MARGIN_MS = 15 * 60_000;

/** What the bridge reports. `state` is Loopin's `AgentStateSnapshot`, passed through to the client. */
export interface LoopinReading {
  enabled: boolean;
  state: { session: { expiresAt: number } | null };
  /** Browsish's tab IDs with the ones Loopin uses for the same tabs. */
  tabs: Array<{ tabId: number; loopinTabId: number }>;
}

export interface LoopinChange {
  enabled?: boolean;
  session?: { accessToken: string; expiresAt: number };
}

/**
 * Why Loopin has no usable session: `sign_in_again` when the Browsish sign-in cannot vouch for it
 * (it ended, or predates Loopin's approval), `unavailable` when a later try may work.
 */
export type LoopinProblem = "sign_in_again" | "impersonating" | "unavailable";

export type LoopinPanelReply = LoopinReading & { problem: LoopinProblem | null };

export interface LoopinPanelDeps {
  /** Loopin's origin, or null where this deployment does not delegate to it. */
  loopinOrigin: string | null;
  /** Whether the request may use the panel: the browser's signed-in owner, with write access. */
  isOwner: boolean;
  /** The origin the client is served from. */
  origin: string;
  bouncer: Pick<BouncerClient, "exchangeSessionForApp">;
  /** Calls the bridge's `/loopin`; null when the browser is not running. Never starts it. */
  callBrowser(change?: LoopinChange): Promise<LoopinReading | null>;
}

const HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

function refuse(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: HEADERS });
}

function problemOf(err: unknown): LoopinProblem {
  if (!(err instanceof BouncerError)) return "unavailable";
  if (err.code === "impersonating") return "impersonating";
  return err.status !== undefined && err.status < 500 && err.status !== 429 ? "sign_in_again" : "unavailable";
}

async function readChange(request: Request): Promise<boolean | null> {
  const body = (await request.json().catch(() => null)) as { enabled?: unknown } | null;
  return typeof body?.enabled === "boolean" ? body.enabled : null;
}

export async function serveLoopinPanel(request: Request, deps: LoopinPanelDeps): Promise<Response> {
  const { loopinOrigin, isOwner, origin, bouncer, callBrowser } = deps;
  if (!loopinOrigin || !isOwner) return refuse(404, "Loopin is not available here.");

  let change: LoopinChange | undefined;
  if (request.method === "POST") {
    if (request.headers.get("origin") !== origin) return refuse(403, "Forbidden origin");
    const enabled = await readChange(request);
    if (enabled === null) return refuse(400, "Expected { enabled: boolean }");
    change = { enabled };
  } else if (request.method !== "GET") {
    return refuse(405, "Method not allowed");
  }

  let reading = await callBrowser(change);
  if (!reading) return refuse(409, "The browser is asleep.");

  let problem: LoopinProblem | null = null;
  const expiresAt = reading.state.session?.expiresAt ?? 0;
  if (reading.enabled && expiresAt - Date.now() <= SESSION_RENEW_MARGIN_MS) {
    try {
      const { accessToken, expiresIn } = await bouncer.exchangeSessionForApp(request, { resource: loopinOrigin });
      const session = { accessToken, expiresAt: Date.now() + expiresIn * 1000 };
      reading = (await callBrowser({ session })) ?? reading;
    } catch (err) {
      problem = problemOf(err);
      console.warn("Could not sign the built-in Loopin in:", err instanceof BouncerError ? err.code : err);
    }
  }
  return Response.json({ ...reading, problem } satisfies LoopinPanelReply, { headers: HEADERS });
}
