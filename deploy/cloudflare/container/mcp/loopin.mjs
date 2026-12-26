// The built-in Loopin extension, for its panel in the Browsish client: reads its state, turns it
// on and off, and hands it the session the control plane got from the user's Browsish sign-in.
// It answers through `globalThis.loopinHost` (apps/extension/src/browsish-host.ts).

import { evaluateInTarget } from "./cdp-evaluate.mjs";

/** Fixed by the `key` in the extension's manifest. */
export const LOOPIN_EXTENSION_ID = "bckkdkglbcghhkppcpdigcpgjccdggig";

const WORKER_START_TIMEOUT_MS = 5_000;

async function workerSocket(cdpEndpoint) {
  const res = await fetch(new URL("/json/list", cdpEndpoint), { signal: AbortSignal.timeout(3_000) });
  const targets = await res.json();
  return targets.find(
    (t) => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${LOOPIN_EXTENSION_ID}/`),
  )?.webSocketDebuggerUrl;
}

/**
 * The extension's service worker, ready to answer. Chrome stops it when idle, so it is started if
 * need be, and lists it before its script has run.
 */
async function readyWorker({ config, browsishFetch }) {
  const deadline = Date.now() + WORKER_START_TIMEOUT_MS;
  let startRequested = false;
  while (Date.now() < deadline) {
    const socket = await workerSocket(config.cdpEndpoint);
    if (socket) {
      const ready = evaluateInTarget(socket, "'loopinHost' in globalThis", deadline - Date.now());
      if (await ready.catch(() => false)) return socket;
    } else if (!startRequested) {
      startRequested = true;
      await browsishFetch(`/api/extensions/${LOOPIN_EXTENSION_ID}/service-worker/start`, { method: "POST", body: {} });
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Loopin did not start.");
}

/** Applies `change` (`{ enabled?, session? }`), if any, and returns what the panel shows. */
export async function callLoopin(deps, change) {
  const expression = change ? `loopinHost.update(${JSON.stringify(change)})` : "loopinHost.read()";
  const { enabled, state, tabIds } = await evaluateInTarget(await readyWorker(deps), expression);
  const { tabs } = await deps.browsishFetch("/api/tabs");
  return {
    enabled,
    state,
    tabs: tabs.flatMap((t) =>
      tabIds[t.devtools_id] === undefined ? [] : [{ tabId: t.tab_id, loopinTabId: tabIds[t.devtools_id] }],
    ),
  };
}

/** `/loopin` on the bridge: GET reads, POST changes. Pages in the browser can reach this port, so any page is refused. */
export async function handleLoopinRequest({ method, headers, readBody, call }) {
  if (headers.origin || headers["sec-fetch-site"]) return { status: 403, body: { error: "Forbidden origin" } };
  if (method === "GET") return { status: 200, body: await call() };
  if (method !== "POST") return { status: 405, body: { error: "Method not allowed" } };
  const { enabled, session } = await readBody();
  return { status: 200, body: await call({ enabled, session }) };
}
