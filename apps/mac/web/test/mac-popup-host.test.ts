import { describe, expect, it, vi } from "vitest";
import { createMacPopupHost } from "../src/mac-popup-host";
import { FakeBridge } from "./fake-bridge";

describe("Mac popup host", () => {
  it("sends requests to the agent core through core.request", async () => {
    const bridge = new FakeBridge();
    bridge.core = async (request) => ({ ok: false, error: `saw ${(request as { type: string }).type}` });
    const host = createMacPopupHost(bridge, "icon.png");
    expect(await host.request({ type: "get_state" })).toEqual({ ok: false, error: "saw get_state" });
    expect(host.brandIconUrl).toBe("icon.png");
  });

  it("reports the focused window's selected tab, or none", async () => {
    const bridge = new FakeBridge();
    const host = createMacPopupHost(bridge, "icon.png");
    expect(await host.getActiveTab()).toBeNull();
    bridge.openTab(2, "https://a.test/", "A");
    bridge.activeTabId = 2;
    expect(await host.getActiveTab()).toMatchObject({ tabId: 2, url: "https://a.test/", title: "A", active: true });
  });

  it("shows a tab by selecting it, focusing its window and closing the popover", async () => {
    const bridge = new FakeBridge();
    bridge.openTab(2, "https://a.test/");
    await createMacPopupHost(bridge, "icon.png").showTab(2, 1);
    expect(bridge.calls.map((c) => c.method)).toEqual(["tabs.activate", "popup.close"]);
    expect(bridge.activeTabId).toBe(2);
  });

  it("copies through the native clipboard, which needs no page permission", async () => {
    const bridge = new FakeBridge();
    await createMacPopupHost(bridge, "icon.png").copyText("User has shared tab https://x/tab/k3");
    expect(bridge.clipboard).toEqual(["User has shared tab https://x/tab/k3"]);
  });

  it("closes the popover once the share link is copied", async () => {
    const bridge = new FakeBridge();
    await createMacPopupHost(bridge, "icon.png").close();
    expect(bridge.calls.map((c) => c.method)).toEqual(["popup.close"]);
  });

  it("re-renders when the agent's stored state changes", () => {
    const bridge = new FakeBridge();
    const listener = vi.fn();
    createMacPopupHost(bridge, "icon.png").onStateChanged(listener);
    bridge.emit("storage.changed", { keys: ["loopin_attached_tabs"] });
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
