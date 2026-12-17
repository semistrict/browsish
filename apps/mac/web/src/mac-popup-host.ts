/** The shared popup's `PopupHost` in the Mac browser's toolbar popover. */
import type { AgentResponse, PopupHost } from "@loopin/browser-agent/popup";
import type { HostBridge, JSONValue } from "./host-bridge";
import { toTabInfo } from "./tab-info";

export function createMacPopupHost(bridge: HostBridge, brandIconUrl: string): PopupHost {
  const { call, on } = bridge;
  return {
    brandIconUrl,
    request: async (request) =>
      (await call("core.request", { request: request as unknown as JSONValue })) as unknown as AgentResponse,
    async getActiveTab() {
      const tab = await call("tabs.active");
      return tab && toTabInfo(tab);
    },
    async showTab(tabId) {
      await call("tabs.activate", { tabId });
      await call("popup.close");
    },
    async copyText(text) {
      await call("clipboard.writeText", { text });
    },
    async close() {
      await call("popup.close");
    },
    onStateChanged(listener) {
      on("storage.changed", () => listener());
    },
  };
}
