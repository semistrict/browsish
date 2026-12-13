import { newMessagePortRpcSession } from "capnweb";
import type { EvaluationSnapshot, EvaluationOutput, EvaluationBridge } from "@loopin/browser-agent";
import type { SandboxEvaluator } from "./worker";
import { Page, checkColor } from "./page";

type HostClient = { url: string; postMessage(message: string, ports: MessagePort[]): void };
const { clients } = globalThis as unknown as {
  clients: { matchAll(options: { includeUncontrolled: boolean }): Promise<HostClient[]> };
};

let opening: Promise<HostClient> | undefined;
async function openHost() {
  const url = chrome.runtime.getURL("offscreen.html");
  const find = async () => (await clients.matchAll({ includeUncontrolled: true })).find((c) => c.url === url);
  const existing = await find();
  if (existing) return existing;
  await chrome.offscreen.createDocument({
    url,
    reasons: [chrome.offscreen.Reason.WORKERS],
    justification: "Host a sandboxed iframe and disposable worker to evaluate functions on shared page snapshots.",
  });
  const client = await find();
  if (!client) throw new Error("The sandbox host did not start.");
  return client;
}

function validateOutput({ valueJson, highlights }: EvaluationOutput): EvaluationOutput {
  if (typeof valueJson !== "string" || valueJson.length > 1024 * 1024 ||
      !Array.isArray(highlights) || highlights.length > 500) {
    throw new Error("Invalid or oversized sandbox result.");
  }
  return { valueJson, highlights: highlights.map(({ id, color }) => {
    if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid highlight target.");
    return { id, color: checkColor(color) };
  }) };
}

export async function evaluateSnapshot(source: string, snapshot: EvaluationSnapshot, bridge: EvaluationBridge) {
  const host = await (opening ??= openHost().finally(() => { opening = undefined; }));
  const channel = new MessageChannel();
  const cancel = new MessageChannel();
  const page = new Page(bridge);
  const evaluator = newMessagePortRpcSession<SandboxEvaluator>(channel.port1, page, {
    limits: { maxMessageSize: 2 * 1024 * 1024, maxDepth: 32 },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    host.postMessage("loopin.evaluate", [channel.port2, cancel.port2]);
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Sandbox evaluation timed out.")), 8_000);
    });
    return validateOutput(await Promise.race([evaluator.run(source, snapshot), deadline]));
  } finally {
    clearTimeout(timer);
    page[Symbol.dispose]();
    evaluator[Symbol.dispose]();
    channel.port1.close();
    cancel.port1.postMessage(null);
    cancel.port1.close();
  }
}
