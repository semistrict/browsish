import { mountPopup, type AgentResponse, type PopupHost } from "@loopin/browser-agent/popup";
import type { TabInfo } from "@loopin/browser-agent";
import brandIconUrl from "../../../extension/public/icons/icon-48.png";

declare global {
  interface Window {
    ipc?: { postMessage(message: string): void };
    __loopinPopup?: {
      reply(msg: { callId: string; result?: unknown; error?: string }): void;
      emit(event: string, payload: unknown): void;
    };
  }
}

interface PendingCall {
  resolve(value: unknown): void;
  reject(err: Error): void;
}

const pending = new Map<string, PendingCall>();
const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
let nextCallId = 1;

window.__loopinPopup = {
  reply(msg) {
    const slot = pending.get(msg.callId);
    if (!slot) return;
    pending.delete(msg.callId);
    if (msg.error !== undefined) {
      slot.reject(new Error(msg.error));
    } else {
      slot.resolve(msg.result);
    }
  },
  emit(event, payload) {
    const listeners = eventListeners.get(event);
    if (!listeners) return;
    for (const fn of listeners) {
      fn(payload);
    }
  },
};

function callHost<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const callId = `p${nextCallId++}`;
    pending.set(callId, {
      resolve: resolve as (v: unknown) => void,
      reject,
    });
    window.ipc?.postMessage(JSON.stringify({ type: "bridge.call", callId, method, params }));
  });
}

function onHostEvent(event: string, listener: (payload: unknown) => void): () => void {
  let set = eventListeners.get(event);
  if (!set) {
    set = new Set();
    eventListeners.set(event, set);
  }
  set.add(listener);
  return () => set.delete(listener);
}

const host: PopupHost = {
  brandIconUrl,
  request: async (request) =>
    (await callHost<AgentResponse>("core.request", { request })) as AgentResponse,
  async getActiveTab() {
    const tab = await callHost<TabInfo | null>("tabs.active");
    return tab ?? null;
  },
  async showTab(tabId) {
    await callHost("tabs.activate", { tabId });
    await callHost("popup.close");
  },
  async copyText(text) {
    await callHost("clipboard.writeText", { text });
  },
  async close() {
    await callHost("popup.close");
  },
  onStateChanged(listener) {
    onHostEvent("storage.changed", () => listener());
  },
};

// Style the floating popup container nicely so it reads as an elevated popover over the active tab.
document.documentElement.style.overflowX = "hidden";
document.body.style.borderRadius = "10px";
document.body.style.boxShadow = "0 12px 32px rgba(0, 0, 0, 0.28)";
document.body.style.border = "1px solid rgba(128, 128, 128, 0.25)";

mountPopup(host);

// Keep the native popup overlay sized to the rendered popup height.
let lastHeight = 0;
function reportHeight(): void {
  const height = Math.ceil(document.documentElement.scrollHeight);
  if (height > 0 && height !== lastHeight) {
    lastHeight = height;
    window.ipc?.postMessage(JSON.stringify({ type: "popup.resize", height }));
  }
}

const ro = new ResizeObserver(() => reportHeight());
ro.observe(document.body);
ro.observe(document.documentElement);
requestAnimationFrame(reportHeight);

window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    window.ipc?.postMessage(JSON.stringify({ type: "popup.close" }));
  }
});
