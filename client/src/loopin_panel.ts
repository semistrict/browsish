// The built-in Loopin's panel. Loopin itself runs in the remote browser as an extension without
// any pages; this client draws its popup, with the code the Loopin extension and desktop app use,
// over `/api/loopin` (packages/control-plane/src/loopin_panel.ts). It is signed in through the
// page's own Browsish sign-in, so there is no login here, nor pairing or end-to-end encryption.

import type { AgentStateSnapshot, HostAccountOffer, TabInfo as LoopinTab } from "@loopin/browser-agent/popup";
import { bubblePlace } from "./bubble";
import type { TabInfo } from "./bvs/types";

export const LOOPIN_EXTENSION_ID = "bckkdkglbcghhkppcpdigcpgjccdggig";

/** What the Loopin CLI calls Browsish when it reaches it directly (apps/cli/src/browsish-browser.ts). */
const CLI_BROWSISH_PREFIX = "b";
/** How often the open panel re-reads Loopin's state. */
const REFRESH_MS = 2_000;
/** The same while Loopin cannot be signed in, since every read then tries again. */
const REFRESH_AFTER_PROBLEM_MS = 30_000;
/** Loopin's session lasts an hour and is renewed by requests in its last 15 minutes. */
const KEEP_SIGNED_IN_MS = 10 * 60_000;

/** How soon to ask again whether Loopin is available when it did not answer, doubling up to the last. */
const PROBE_RETRY_MS = 2_000;
const PROBE_RETRY_MAX_MS = 60_000;

/** `/api/loopin`'s answer; see `LoopinPanelReply`. */
interface LoopinReply {
  enabled: boolean;
  state: AgentStateSnapshot;
  tabs: Array<{ tabId: number; loopinTabId: number }>;
  problem: "sign_in_again" | "impersonating" | "unavailable" | null;
}

export interface LoopinPanelHost {
  apiPath(path: string): string;
  /** The toolbar button the panel hangs from. */
  anchor(): HTMLElement | null;
  contentArea(): DOMRect;
  iconUrl(): string | null;
  activeTab(): TabInfo | null;
  selectTab(tabId: number): void;
  focusPage(): void;
  /** Loopin became available or unavailable to this viewer. */
  onAvailabilityChanged(): void;
}

export class LoopinPanel {
  /** Whether this viewer may use Loopin: the browser's owner, where the deployment has it. */
  available = false;
  private bubble: { el: HTMLElement; refreshTimer: number } | null = null;
  private latest: LoopinReply | null = null;
  private latestAt = 0;
  /** The deployment has no Loopin, or this viewer does not own the browser. */
  private refused = false;
  private reading: Promise<LoopinReply> | null = null;
  private keepSignedInTimer: number | null = null;
  private probeTimer: number | undefined;
  private probeRetryMs = PROBE_RETRY_MS;

  constructor(private readonly host: LoopinPanelHost) {
    window.addEventListener("resize", () => this.layout(), { passive: true });
    window.addEventListener("pointerdown", (e) => this.onPointerDown(e), true);
    document.addEventListener("visibilitychange", () => {
      if (this.available && !document.hidden) void this.probe();
    });
  }

  /** Finds out whether the panel is available, and if so keeps Loopin signed in while this page is open. */
  async probe(): Promise<void> {
    if (this.refused) return;
    window.clearTimeout(this.probeTimer);
    const reply = await this.read().catch(() => null);
    if (!reply) {
      // A browser that is still starting does not answer yet.
      if (!this.refused && !this.available) this.retryProbe();
      return;
    }
    if (!this.available) {
      this.available = true;
      this.host.onAvailabilityChanged();
    }
    this.keepSignedInTimer ??= window.setInterval(() => void this.read().catch(() => {}), KEEP_SIGNED_IN_MS);
  }

  private retryProbe(): void {
    window.clearTimeout(this.probeTimer);
    this.probeTimer = window.setTimeout(() => void this.probe(), this.probeRetryMs);
    this.probeRetryMs = Math.min(this.probeRetryMs * 2, PROBE_RETRY_MAX_MS);
  }

  toggle(): void {
    if (this.bubble) this.close(true);
    else void this.open();
  }

  close(focusPage: boolean): void {
    if (!this.bubble) return;
    window.clearInterval(this.bubble.refreshTimer);
    this.bubble.el.remove();
    this.bubble = null;
    if (focusPage) this.host.focusPage();
  }

  private async open(): Promise<void> {
    const el = document.createElement("div");
    el.className = "ext-popup-bubble loopin-panel";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", "Loopin");
    el.tabIndex = -1;
    // Keys typed in the panel are not for the remote page.
    for (const type of ["keydown", "keyup"] as const) {
      el.addEventListener(type, (e) => {
        e.stopPropagation();
        if (type === "keydown" && e.key === "Escape") this.close(true);
      });
    }
    const popup = document.createElement("div");
    el.append(popup);
    document.body.append(el);
    let refresh = () => {};
    this.bubble = { el, refreshTimer: window.setInterval(() => refresh(), REFRESH_MS) };
    this.layout();
    el.focus({ preventScroll: true });

    const { formatTabShareId, mountPopup } = await import("@loopin/browser-agent/popup");
    if (this.bubble?.el !== el) return;
    mountPopup(
      {
        brandIconUrl: this.host.iconUrl() ?? "",
        request: async (request) => {
          if (request.type !== "get_state") return { ok: false, error: `Browsish does not support ${request.type}.` };
          return { ok: true, data: (await this.read()).state };
        },
        getActiveTab: async () => this.loopinTab(await this.read(), this.host.activeTab()),
        showTab: async (loopinTabId) => {
          const tab = this.latest?.tabs.find((t) => t.loopinTabId === loopinTabId);
          if (tab) this.host.selectTab(tab.tabId);
          this.close(true);
        },
        copyText: (text) => navigator.clipboard.writeText(text),
        close: async () => this.close(true),
        onStateChanged: (listener) => {
          refresh = () => {
            const interval = this.latest?.problem ? REFRESH_AFTER_PROBLEM_MS : 0;
            if (!document.hidden && Date.now() - this.latestAt >= interval) listener();
          };
        },
        hostAccount: { offer: () => this.offer(), turnOff: () => this.setEnabled(false) },
        directShareId: (tab) => {
          const known = this.latest?.tabs.find((t) => t.loopinTabId === tab.tabId);
          return known ? formatTabShareId(CLI_BROWSISH_PREFIX, known.tabId) : null;
        },
      },
      popup.attachShadow({ mode: "open" }),
    );
  }

  /** The Browsish tab as Loopin knows it, or null for one it does not share. */
  private loopinTab({ tabs, state }: LoopinReply, tab: TabInfo | null): LoopinTab | null {
    const known = tab && tabs.find((t) => t.tabId === tab.tabId);
    if (!known) return null;
    return {
      tabId: known.loopinTabId,
      windowId: state.attachedTabs.find((t) => t.tabId === known.loopinTabId)?.windowId ?? 0,
      url: tab.url,
      title: tab.title,
      favIconUrl: tab.faviconUrl || undefined,
      status: tab.isLoading ? "loading" : "complete",
      active: true,
    };
  }

  private offer(): HostAccountOffer {
    const retry = async () => void (await this.read());
    if (this.latest?.enabled) {
      switch (this.latest.problem) {
        case "sign_in_again":
          return {
            title: "Sign in to Browsish again",
            text: "Loopin uses your Browsish sign-in, and this one can no longer sign it in.",
            actionLabel: "Sign in",
            act: async () => {
              const returnTo = encodeURIComponent(location.pathname + location.search);
              location.href = `/auth/login?return_to=${returnTo}`;
            },
          };
        case "impersonating":
          return {
            title: "Not available while acting as someone else",
            text: "Loopin can only be signed in by the browser's owner.",
            actionLabel: "Try again",
            act: retry,
          };
        default:
          return {
            title: "Loopin could not sign in",
            text: "Your Browsish sign-in is fine, but Loopin did not answer.",
            actionLabel: "Try again",
            act: retry,
          };
      }
    }
    return {
      title: "Let your AI agents use this browser",
      text: "Every tab here becomes available to the agents connected to your Loopin account, which can read and control them. It uses your Browsish sign-in.",
      actionLabel: "Turn on",
      act: () => this.setEnabled(true),
    };
  }

  /** Reads Loopin's state; callers at the same moment share one request. */
  private read(): Promise<LoopinReply> {
    this.reading ??= this.call().finally(() => {
      this.reading = null;
    });
    return this.reading;
  }

  private async setEnabled(enabled: boolean): Promise<void> {
    // An earlier read must not overwrite what this change answers.
    await this.reading?.catch(() => {});
    await this.call({ enabled });
  }

  private async call(change?: { enabled: boolean }): Promise<LoopinReply> {
    const res = await fetch(this.host.apiPath("/api/loopin"), {
      cache: "no-store",
      ...(change
        ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) }
        : {}),
    });
    this.refused = res.status === 404;
    const body = (await res.json().catch(() => null)) as (LoopinReply & { error?: string }) | null;
    if (!res.ok || !body?.state) throw new Error(body?.error ?? "Loopin did not answer.");
    this.latest = body;
    this.latestAt = Date.now();
    return body;
  }

  private layout(): void {
    if (!this.bubble) return;
    const { el } = this.bubble;
    const place = bubblePlace(this.host.anchor(), this.host.contentArea());
    el.style.top = `${place.top}px`;
    el.style.maxHeight = `${place.maxHeight}px`;
    el.style.left = `${place.leftFor(el.offsetWidth)}px`;
  }

  private onPointerDown(e: PointerEvent): void {
    const { target } = e;
    if (!this.bubble || !(target instanceof Element) || this.bubble.el.contains(target)) return;
    // Its own toolbar button toggles it (see ChromeUiController).
    if (target.closest(`[data-extension-id="${LOOPIN_EXTENSION_ID}"]`)) return;
    this.close(false);
  }
}
