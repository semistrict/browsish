import { agentColor, formatTabShareId } from "@loopin/protocol";
import type { AgentRequest, AgentStateSnapshot, BrowsishHandoffStage } from "../agent-api";
import type { TabInfo } from "../platform";
import { describeRecentActivity, getRecentActivityKind, nextRelativeAgeChangeMs } from "../state/activity";
import { isAgentActive, type LocalAttachedTab, type PairedCliClient, type TabDescriptor } from "../state/store";
import { buildTabShareMessage, buildTabShareUrl } from "./agent-instructions";
import markup from "./popup-markup.html?raw";
import type { HostAccountPopupBridge, IframeOriginPermission, PopupHost, SitePermissionStatus } from "./popup-host";
import { formatHost, isScriptableUrl, monogramFor } from "./tab-display";
import styles from "./popup.css?inline";

interface CurrentTabHints {
  unshareable: string;
  unshared: string;
  shared: string;
  sharedEncrypted: string;
  sharedLocal: string;
}

/**
 * Explains the current tab's sharing state. On `"everyTab"` hosts every tab is shared; elsewhere
 * the user switches tabs on, and only `activeTab` hosts lose access on site changes.
 */
function currentTabHints({
  tabSharing,
  tabAccess,
  browserName,
}: Pick<AgentStateSnapshot, "tabSharing" | "tabAccess" | "browserName">): CurrentTabHints {
  if (tabSharing === "everyTab") {
    const pointAt = "Paste the link to point your agent at this one.";
    return {
      unshareable: "Open a page to share it with your agent.",
      unshared: "Sharing this tab…",
      shared: `Every ${browserName} tab is shared with your agent. ${pointAt}`,
      sharedEncrypted: `Every ${browserName} tab is shared with your agent, end-to-end encrypted via CLI. ${pointAt}`,
      sharedLocal: `Local mode (same machine only) — every ${browserName} tab is shared over 127.0.0.1. ${pointAt}`,
    };
  }
  if (tabAccess === "activeTab") {
    const persistence = "Stays active on this site; switching sites pauses access.";
    return {
      unshareable: "Chrome doesn’t allow extensions on browser pages. Open any website to share it.",
      unshared: `Switch on to let your agent see and use this tab. ${persistence}`,
      shared: `Paste the link into your agent. ${persistence}`,
      sharedEncrypted: "Paste the link into your agent. End-to-end encrypted via CLI; stays active on this site.",
      sharedLocal:
        "Local mode (same machine only) — paste the link into your local agent. No Cloudflare relay; stays active on this site.",
    };
  }
  return {
    unshareable: "Browser pages can’t be shared. Open any website to share it.",
    unshared: "Switch on to let your agent see and use this tab.",
    shared: "Paste the link into your agent. Stays active until you switch it off.",
    sharedEncrypted:
      "Paste the link into your agent. End-to-end encrypted via CLI; stays active until you switch it off.",
    sharedLocal:
      "Local mode (same machine only) — paste the link into your local agent. No Cloudflare relay.",
  };
}

function describeBrowsishStage(stage: BrowsishHandoffStage): string {
  switch (stage) {
    case "capturing":
      return "Capturing cookies & storage…";
    case "connecting":
      return "Starting Browsish container…";
    case "uploading":
      return "Encrypting & transferring session…";
    case "opening":
    case "done":
      return "Opening in Browsish…";
    case "error":
      return "Browsish handoff failed";
    case "cancelled":
      return "Browsish handoff cancelled";
  }
}

function createHandoffId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Renders the loopin popup into `root` and keeps it in sync with the agent. Its styles assume a
 * page of its own (`document`) or a shadow root whose host element is the popup.
 */
export function mountPopup(host: PopupHost, root: Document | ShadowRoot = document): void {
  function el<T extends HTMLElement>(id: string): T {
    const node = root.getElementById(id);
    if (!node) throw new Error(`Missing element #${id}`);
    return node as T;
  }

  const sheet = new CSSStyleSheet();
  sheet.replaceSync(styles);
  root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
  (root instanceof Document ? root.body : root).innerHTML = markup;
  const brandIcon = el<HTMLImageElement>("brand-icon");
  brandIcon.hidden = !host.brandIconUrl;
  if (host.brandIconUrl) brandIcon.src = host.brandIconUrl;

  const errorBanner = el<HTMLDivElement>("error-banner");
  const upgradeBanner = el<HTMLDivElement>("upgrade-banner");
  const upgradeText = el<HTMLDivElement>("upgrade-text");
  const upgradeLink = el<HTMLAnchorElement>("upgrade-link");
  const conn = el<HTMLDivElement>("conn");
  const connLabel = el<HTMLSpanElement>("conn-label");

  const viewSignedOut = el<HTMLElement>("view-signed-out");
  const hostOffer = el<HTMLDivElement>("host-offer");
  const hostOfferTitle = el<HTMLHeadingElement>("host-offer-title");
  const hostOfferText = el<HTMLParagraphElement>("host-offer-text");
  const hostOfferBtn = el<HTMLButtonElement>("host-offer-btn");
  const setupLink = el<HTMLAnchorElement>("setup-link");
  const welcomeText = el<HTMLParagraphElement>("welcome-text");
  const welcomeState = el<HTMLDivElement>("welcome-state");
  const deviceState = el<HTMLDivElement>("device-state");
  const loginBtn = el<HTMLButtonElement>("login-btn");
  const localBtn = el<HTMLButtonElement>("local-btn");
  const deviceCode = el<HTMLDivElement>("device-code");
  const deviceFpWrap = el<HTMLDivElement>("device-fp-wrap");
  const deviceFingerprint = el<HTMLElement>("device-fingerprint");
  const deviceLink = el<HTMLAnchorElement>("device-link");
  const cancelDeviceBtn = el<HTMLButtonElement>("cancel-device-btn");

  const siteAccess = el<HTMLElement>("site-access");
  const siteLabel = el<HTMLElement>("site-access-site");
  const siteAllow = el<HTMLButtonElement>("site-access-allow");
  const siteCancel = el<HTMLButtonElement>("site-access-cancel");
  const viewSignedIn = el<HTMLElement>("view-signed-in");
  const modeSwitch = el<HTMLDivElement>("mode-switch");
  const modeLocalBtn = el<HTMLButtonElement>("mode-local-btn");
  const modeCloudBtn = el<HTMLButtonElement>("mode-cloud-btn");
  const accessRemovedBanner = el<HTMLDivElement>("access-removed-banner");
  const accessRemovedText = el<HTMLDivElement>("access-removed-text");
  const dismissAccessRemovedBtn = el<HTMLButtonElement>("dismiss-access-removed-btn");
  const newDeviceBanner = el<HTMLDivElement>("new-device-banner");
  const newDeviceText = el<HTMLDivElement>("new-device-text");
  const newDeviceBouncerLink = el<HTMLAnchorElement>("new-device-bouncer-link");
  const dismissDeviceBtn = el<HTMLButtonElement>("dismiss-device-btn");
  const currentIcon = el<HTMLSpanElement>("current-icon");
  const currentTitle = el<HTMLDivElement>("current-title");
  const currentSub = el<HTMLDivElement>("current-sub");
  const currentSwitch = el<HTMLButtonElement>("current-switch");
  const shareRow = el<HTMLDivElement>("share-row");
  const shareUrl = el<HTMLElement>("share-url");
  const copyBtn = el<HTMLButtonElement>("copy-btn");
  const sitePermRow = el<HTMLDivElement>("site-perm-row");
  const sitePermSub = el<HTMLDivElement>("site-perm-sub");
  const sitePermSwitch = el<HTMLButtonElement>("site-perm-switch");
  const iframeRow = el<HTMLDivElement>("iframe-row");
  const iframeTitle = el<HTMLDivElement>("iframe-title");
  const iframeSub = el<HTMLDivElement>("iframe-sub");
  const iframeAllowBtn = el<HTMLButtonElement>("iframe-allow-btn");
  const iframeConfirmPanel = el<HTMLDivElement>("iframe-confirm-panel");
  const iframeConfirmText = el<HTMLParagraphElement>("iframe-confirm-text");
  const iframeConfirmContinue = el<HTMLButtonElement>("iframe-confirm-continue");
  const iframeConfirmCancel = el<HTMLButtonElement>("iframe-confirm-cancel");
  const browsishRow = el<HTMLDivElement>("browsish-row");
  const browsishSub = el<HTMLDivElement>("browsish-sub");
  const browsishBtn = el<HTMLButtonElement>("browsish-btn");
  const browsishConfirmPanel = el<HTMLDivElement>("browsish-confirm-panel");
  const browsishConfirmText = el<HTMLParagraphElement>("browsish-confirm-text");
  const browsishConfirmContinue = el<HTMLButtonElement>("browsish-confirm-continue");
  const browsishConfirmCancel = el<HTMLButtonElement>("browsish-confirm-cancel");
  const browsishDevicePanel = el<HTMLDivElement>("browsish-device-panel");
  const browsishDeviceCode = el<HTMLElement>("browsish-device-code");
  const browsishFpWrap = el<HTMLDivElement>("browsish-fp-wrap");
  const browsishDeviceFp = el<HTMLElement>("browsish-device-fp");
  const browsishDeviceLink = el<HTMLAnchorElement>("browsish-device-link");
  const browsishDeviceCancel = el<HTMLButtonElement>("browsish-device-cancel");
  const currentHint = el<HTMLParagraphElement>("current-hint");

  const others = el<HTMLDetailsElement>("others");
  const othersLabel = el<HTMLSpanElement>("others-label");
  const othersList = el<HTMLUListElement>("others-list");
  const stopAllBtn = el<HTMLButtonElement>("stop-all-btn");

  const e2eeSection = el<HTMLDetailsElement>("e2ee-section");
  const e2eeSectionTitle = el<HTMLSpanElement>("e2ee-section-title");
  const e2eeSummaryTag = el<HTMLSpanElement>("e2ee-summary-tag");
  const localRelayRow = el<HTMLDivElement>("local-relay-row");
  const localRelaySub = el<HTMLDivElement>("local-relay-sub");
  const localUrlEditBtn = el<HTMLButtonElement>("local-url-edit-btn");
  const localUrlPanel = el<HTMLDivElement>("local-url-panel");
  const localUrlInput = el<HTMLInputElement>("local-url-input");
  const localUrlSaveBtn = el<HTMLButtonElement>("local-url-save-btn");
  const localUrlCancelBtn = el<HTMLButtonElement>("local-url-cancel-btn");
  const e2eeRow = el<HTMLDivElement>("e2ee-row");
  const certRow = el<HTMLDivElement>("cert-row");
  const e2eeSwitch = el<HTMLButtonElement>("e2ee-switch");
  const hostedEndpoint = el<HTMLElement>("hosted-endpoint");
  const e2eeSub = el<HTMLDivElement>("e2ee-sub");
  const certSub = el<HTMLDivElement>("cert-sub");
  const manageDevicesLink = el<HTMLAnchorElement>("manage-devices-link");
  const pairSub = el<HTMLDivElement>("pair-sub");
  const pairBtn = el<HTMLButtonElement>("pair-btn");
  const pairPanel = el<HTMLDivElement>("pair-panel");
  const pairCmd = el<HTMLElement>("pair-cmd");
  const pairCopyBtn = el<HTMLButtonElement>("pair-copy-btn");
  const pairCancelBtn = el<HTMLButtonElement>("pair-cancel-btn");
  const pairedList = el<HTMLUListElement>("paired-list");

  const browserLabel = el<HTMLSpanElement>("browser-label");
  const logoutBtn = el<HTMLButtonElement>("logout-btn");

  const COPY_LABEL = "Copy";
  const CONN_LABELS: Record<AgentStateSnapshot["wsStatus"], string> = {
    connected: "Connected",
    connecting: "Connecting…",
    disconnected: "Offline",
  };

  let currentState: AgentStateSnapshot | null = null;
  let currentActiveTab: TabInfo | null = null;
  let devicePollTimer: ReturnType<typeof setInterval> | null = null;
  let ageRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let autoRegrantAttempted = false;
  let pairCopyResetTimer: ReturnType<typeof setTimeout> | null = null;
  let browsishSending = false;
  let browsishConfirm: {
    handoffId: string;
    tab: TabDescriptor;
    pattern: string;
    siteDomain: string;
  } | null = null;
  let pendingIframeOrigins: IframeOriginPermission[] = [];
  let iframeCheckGeneration = 0;
  let iframeConfirm: { tabId: number; item: IframeOriginPermission } | null = null;
  let currentSitePermission: { url: string; status: SitePermissionStatus } | null = null;
  let sitePermCheckGeneration = 0;
  let sitePermPending = false;
  let editingLocalUrl = false;

  // -----------------------------------------------------------------------------
  // Background actions
  // -----------------------------------------------------------------------------

  function showError(message: string | null): void {
    errorBanner.textContent = message ?? "";
    errorBanner.classList.toggle("hidden", !message);
  }

  /** Runs a background request, renders the resulting state, and surfaces failures. */
  function act(request: () => Promise<AgentStateSnapshot>): void {
    void request()
      .then(renderState)
      .catch((err: unknown) => showError(err instanceof Error ? err.message : String(err)));
  }

  async function sendRequest(request: AgentRequest): Promise<AgentStateSnapshot> {
    const response = await host.request(request);
    if (!response?.ok) {
      throw new Error(response?.error ?? "loopin agent request failed");
    }
    return response.data;
  }

  function describeTab(tab: TabInfo): TabDescriptor {
    return {
      tabId: tab.tabId,
      windowId: tab.windowId,
      url: tab.url,
      title: tab.title,
      favIconUrl: tab.favIconUrl,
    };
  }

  async function attachActiveTab(): Promise<AgentStateSnapshot> {
    const tab = await host.getActiveTab();
    if (!tab) throw new Error("No active tab available.");
    currentActiveTab = tab;
    return sendRequest({ type: "tab_attach", tab: describeTab(tab) });
  }

  /** Null until the background has learned this browser's prefix from the server. */
  function shareIdFor(state: AgentStateSnapshot, tab: LocalAttachedTab): string | null {
    return state.browserPrefix ? formatTabShareId(state.browserPrefix, tab.tabId) : null;
  }

  /** The current tab's ID outside loopin's relay, where the host has one. */
  function directShareId(): string | undefined {
    return (currentActiveTab && host.directShareId?.(currentActiveTab)) ?? undefined;
  }

  function detachTab(tabId: number): Promise<AgentStateSnapshot> {
    return sendRequest({ type: "tab_detach", tabId });
  }

  // -----------------------------------------------------------------------------
  // Rendering
  // -----------------------------------------------------------------------------

  function renderTabIcon(slot: HTMLElement, url?: string, favIconUrl?: string): void {
    const showMonogram = () => {
      const { letter, hue } = monogramFor(url);
      slot.replaceChildren(letter);
      slot.classList.add("monogram");
      slot.style.setProperty("--hue", String(hue));
    };

    slot.classList.remove("monogram");
    slot.style.removeProperty("--hue");
    if (!favIconUrl || !isLoadableIconUrl(favIconUrl)) {
      showMonogram();
      return;
    }
    const img = document.createElement("img");
    img.alt = "";
    img.src = favIconUrl;
    img.addEventListener("error", showMonogram, { once: true });
    slot.replaceChildren(img);
  }

  /** Popup pages cannot load chrome:// or other internal-scheme icons. */
  function isLoadableIconUrl(url: string): boolean {
    return /^(https?|data):/.test(url);
  }

  function setSwitch(button: HTMLButtonElement, entry: LocalAttachedTab | undefined): void {
    button.setAttribute("aria-checked", String(Boolean(entry)));
    button.toggleAttribute("data-paused", Boolean(entry && !entry.activeTabGranted));
  }

  function statusSub(target: HTMLElement, host: string, entry: LocalAttachedTab | undefined): void {
    if (!entry) {
      target.replaceChildren(host);
      return;
    }
    const status = document.createElement("span");
    let script: string | undefined;
    if (!entry.activeTabGranted) {
      status.className = "status-paused";
      status.textContent = "Paused";
    } else {
      const now = Date.now();
      const recent = getRecentActivityKind(entry.activity, now);
      if (recent) {
        status.className = `status-${recent.kind}`;
        status.textContent = describeRecentActivity(recent.kind, now - recent.at);
        if (entry.activity?.hasScriptDescription) script = entry.activity.lastCommandLabel;
      } else {
        status.className = "status-live";
        status.textContent = "Live";
      }
    }
    target.replaceChildren(status, ` · ${host}`);
    if (script) {
      const detail = document.createElement("span");
      detail.className = "script-description";
      detail.textContent = `Script · ${script}`;
      target.append(detail);
    }
    if (entry.agent) {
      const name = document.createElement("span");
      name.className = "agent-name";
      name.textContent = entry.agent;
      name.title = entry.agent;
      name.style.setProperty("--agent-color", agentColor(entry.agent));
      status.after(" · ", name);
    }
  }

  function renderConnection(state: AgentStateSnapshot): void {
    const active = isAgentActive(state);
    conn.classList.toggle("hidden", !active);
    if (state.upgradeRequired) {
      conn.dataset.status = "disconnected";
      connLabel.textContent = "Update required";
      return;
    }
    if (state.connectionMode === "local") {
      conn.dataset.status = state.wsStatus === "connected" ? "connected" : "connecting";
      connLabel.textContent = state.wsStatus === "connected" ? "Local" : "Local · waiting";
      return;
    }
    conn.dataset.status = state.wsStatus;
    connLabel.textContent = CONN_LABELS[state.wsStatus];
  }

  function renderUpgradeRequired(state: AgentStateSnapshot): void {
    const req = state.upgradeRequired;
    upgradeBanner.classList.toggle("hidden", !req);
    if (!req) return;
    upgradeText.textContent = req.message;
    upgradeLink.classList.toggle("hidden", !req.upgradeUrl);
    if (req.upgradeUrl) upgradeLink.href = req.upgradeUrl;
  }

  function renderHostOffer(bridge: HostAccountPopupBridge): void {
    const offer = bridge.offer();
    hostOfferTitle.textContent = offer.title;
    hostOfferText.textContent = offer.text;
    hostOfferBtn.textContent = offer.actionLabel;
  }

  function renderSignedOut(state: AgentStateSnapshot): void {
    hostOffer.classList.toggle("hidden", !host.hostAccount);
    if (host.hostAccount) {
      welcomeState.classList.add("hidden");
      deviceState.classList.add("hidden");
      renderHostOffer(host.hostAccount);
      return;
    }
    const pending = state.pendingDeviceLogin;
    setupLink.href = `${state.backendUrl.replace(/\/+$/, "")}/#connect`;
    const scope = state.tabSharing === "everyTab"
      ? "Signing in shares every Loopin tab with your agent."
      : "Choose which tabs to share after signing in.";
    welcomeText.textContent = scope + (state.e2eeOnly
      ? " Run loopin login for end-to-end encrypted access."
      : " Hosted MCP is enabled and can read shared tab data.");
    welcomeState.classList.toggle("hidden", Boolean(pending));
    deviceState.classList.toggle("hidden", !pending);
    if (pending) {
      deviceCode.textContent = pending.userCode;
      deviceLink.href = pending.verificationUriComplete;
      deviceFpWrap.classList.toggle("hidden", !pending.deviceFingerprint);
      deviceFingerprint.textContent = pending.deviceFingerprint ?? "";
    }
  }

  function renderCurrentTab(state: AgentStateSnapshot): void {
    const tab = currentActiveTab;
    const entry = state.attachedTabs.find((t) => t.tabId === tab?.tabId);
    const everyTab = state.tabSharing === "everyTab";
    const shareable = tab !== null && (everyTab || isScriptableUrl(tab.url));
    const hints = currentTabHints(state);
    const host = formatHost(tab?.url) || "Browser page";

    renderTabIcon(currentIcon, tab?.url, tab?.favIconUrl ?? entry?.favIconUrl);
    currentTitle.textContent = tab?.title || "Current tab";
    // Where every tab is shared there is nothing to switch.
    currentSwitch.classList.toggle("hidden", everyTab);
    setSwitch(currentSwitch, entry);
    currentSwitch.disabled = !shareable;
    shareRow.classList.toggle("hidden", !entry?.activeTabGranted);

    if (!shareable) {
      currentSub.textContent = host;
      currentHint.textContent = hints.unshareable;
      return;
    }

    statusSub(currentSub, host, entry);

    if (!entry) {
      currentHint.textContent = hints.unshared;
    } else if (entry.activeTabGranted) {
      const shareId = shareIdFor(state, entry);
      const isLocal = state.connectionMode === "local";
      const displayUrl = shareId
        ? buildTabShareUrl(state.backendUrl, shareId, {
            local: isLocal,
            localRelayUrl: state.localRelayUrl,
            localRelayConnected: state.wsStatus === "connected",
            browsishShareId: directShareId(),
          }).replace(/^https?:\/\//, "")
        : "Connecting…";
      shareUrl.textContent = displayUrl;
      copyBtn.disabled = !shareId;
      const savedSite =
        currentSitePermission?.url === tab?.url && currentSitePermission?.status.granted
          ? currentSitePermission.status.host
          : null;
      currentHint.textContent = isLocal
        ? savedSite
          ? `Local mode (same machine only) — saved for ${savedSite}. Paste the link into your local agent.`
          : hints.sharedLocal
        : savedSite
          ? `Paste the link into your agent. Saved for ${savedSite} — stays active across redirects and reloads.`
          : state.e2eeOnly
            ? hints.sharedEncrypted
            : hints.shared;
    } else {
      const resume = document.createElement("button");
      resume.type = "button";
      resume.className = "inline-action";
      resume.textContent = "Resume";
      resume.addEventListener("click", () => act(attachActiveTab));
      currentSub.append(" · ", resume);
      currentHint.textContent = entry.pendingSiteAccess
        ? "Your agent opened this tab and is waiting for access."
        : "This tab switched sites, so access was paused.";
    }
  }

  function renderOtherTab(tab: LocalAttachedTab, canStop: boolean): HTMLLIElement {
    const li = document.createElement("li");
    li.className = "row";

    const icon = document.createElement("span");
    icon.className = "tab-icon";
    renderTabIcon(icon, tab.url, tab.favIconUrl);

    const text = document.createElement("button");
    text.type = "button";
    text.className = "row-text";
    text.title = "Switch to this tab";
    text.addEventListener("click", () => {
      void host.showTab(tab.tabId, tab.windowId);
    });

    const title = document.createElement("span");
    title.className = "row-title";
    title.textContent = tab.title || (tab.pendingSiteAccess ? "New tab opened by your agent" : "Untitled tab");
    const sub = document.createElement("span");
    sub.className = "row-sub";
    statusSub(sub, formatHost(tab.url) || "Tab", tab);
    text.append(title, sub);
    li.append(icon, text);
    if (!canStop) return li;

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "switch small";
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-label", `Stop sharing ${tab.title || "tab"}`);
    setSwitch(toggle, tab);
    toggle.addEventListener("click", () => act(() => detachTab(tab.tabId)));

    li.append(toggle);
    return li;
  }

  function renderOtherTabs(state: AgentStateSnapshot): void {
    const activeId = currentActiveTab?.tabId;
    const otherTabs = state.attachedTabs.filter((t) => t.tabId !== activeId);
    const canStop = state.tabSharing === "chosen";
    stopAllBtn.classList.toggle("hidden", !canStop);
    others.classList.toggle("hidden", otherTabs.length === 0);
    if (otherTabs.length === 0) return;

    const currentShared = otherTabs.length < state.attachedTabs.length;
    othersLabel.textContent = `${currentShared ? "Other shared tabs" : "Shared tabs"} · ${otherTabs.length}`;
    othersList.replaceChildren(...otherTabs.map((tab) => renderOtherTab(tab, canStop)));
  }

  function renderPairedClient(client: PairedCliClient): HTMLLIElement {
    const li = document.createElement("li");
    li.className = "row";

    const text = document.createElement("div");
    text.className = "row-text";

    const name = document.createElement("span");
    name.className = "row-title";
    name.textContent = client.name;

    const fp = document.createElement("span");
    fp.className = "paired-fp";
    fp.textContent = client.fingerprint;

    text.append(name, fp);

    const revoke = document.createElement("button");
    revoke.type = "button";
    revoke.className = "label-action";
    revoke.textContent = "Revoke";
    revoke.addEventListener("click", () => act(() => sendRequest({ type: "pair_revoke", keyId: client.keyId })));

    li.append(text, revoke);
    return li;
  }

  function renderAccessRemovals({ accessRemovals }: AgentStateSnapshot): void {
    accessRemovedBanner.classList.toggle("hidden", accessRemovals.length === 0);
    accessRemovedText.replaceChildren(
      ...accessRemovals.map(({ agent, site }) => {
        const line = document.createElement("div");
        line.textContent = `${agent ?? "Your agent"} removed loopin's access to ${site ?? "a tab"}`;
        return line;
      }),
    );
  }

  function renderEncryption(state: AgentStateSnapshot): void {
    const isLocal = state.connectionMode === "local";
    const bouncerHome = `${state.bouncerIssuer.replace(/\/+$/, "")}/`;
    manageDevicesLink.href = bouncerHome;
    newDeviceBouncerLink.href = bouncerHome;

    const unseenDevices = isLocal ? [] : state.knownCertifiedDevices.filter((d) => d.unseen);
    newDeviceBanner.classList.toggle("hidden", unseenDevices.length === 0);
    if (unseenDevices.length === 1) {
      const dev = unseenDevices[0]!;
      newDeviceText.textContent = `New device connected: ${dev.name} (${dev.fingerprint})`;
    } else if (unseenDevices.length > 1) {
      newDeviceText.textContent = `${unseenDevices.length} new Bouncer-certified devices connected`;
    }

    e2eeSectionTitle.textContent = isLocal ? "Local connection" : "End-to-end encryption";
    localRelayRow.classList.toggle("hidden", !isLocal);
    localUrlPanel.classList.toggle("hidden", !isLocal || !editingLocalUrl);
    e2eeRow.classList.toggle("hidden", isLocal);
    certRow.classList.toggle("hidden", isLocal);

    if (isLocal) {
      const displayHost = state.localRelayUrl.replace(/^https?:\/\//, "");
      localRelaySub.textContent =
        `${displayHost} · For agents on this machine only. Disconnect and sign in for remote agents.`;
      if (!editingLocalUrl) {
        localUrlInput.value = state.localRelayUrl;
      }
      e2eeSummaryTag.textContent = "Local · PQ";
    } else {
      e2eeSummaryTag.textContent = state.e2eeOnly ? "CLI only · PQ" : "Hosted MCP on";
      e2eeSwitch.setAttribute("aria-checked", String(state.e2eeOnly));
      e2eeSub.textContent = state.e2eeOnly
        ? "Includes local stdio (loopin mcp). Turn off only if your agent can’t run the CLI. Hosted MCP can then read shared URLs, titles, commands and results."
        : "Hosted MCP can read shared URLs, titles, commands and results. Turn on to block it. The CLI stays encrypted.";
      hostedEndpoint.hidden = state.e2eeOnly;
      hostedEndpoint.textContent = state.e2eeOnly ? "" : state.mcpUrl;

      certSub.textContent = state.deviceCertified
        ? state.browserFingerprint
          ? `Certified · ${state.browserFingerprint}`
          : "Certified · zero-pairing E2EE active"
        : "Sign out & back in for zero-pairing E2EE";
    }

    const count = state.pairedClients.length;
    pairSub.textContent =
      count === 0
        ? isLocal
          ? "Auto-paired via link or local bridge"
          : "Optional encrypted setup"
        : isLocal
          ? `${count} paired CLI${count === 1 ? "" : "s"}`
          : `${count} manually paired CLI${count === 1 ? "" : "s"}`;

    const pairing = state.activePairing;
    pairPanel.classList.toggle("hidden", !pairing);
    pairBtn.disabled = !state.browserPrefix;
    if (pairing) {
      pairCmd.textContent = pairing.command;
    }

    pairedList.classList.toggle("hidden", count === 0);
    if (count > 0) {
      pairedList.replaceChildren(...state.pairedClients.map(renderPairedClient));
    }
  }

  function renderSitePermission(state: AgentStateSnapshot): void {
    const tab = currentActiveTab;
    const entry = state.attachedTabs.find((t) => t.tabId === tab?.tabId);
    const bridge = host.sitePermissions;
    const supported =
      Boolean(bridge) &&
      state.tabAccess === "activeTab" &&
      Boolean(entry?.activeTabGranted) &&
      isScriptableUrl(tab?.url);

    if (!supported || !tab?.url || currentSitePermission?.url !== tab.url) {
      sitePermRow.classList.add("hidden");
      return;
    }

    const { status } = currentSitePermission;
    sitePermRow.classList.remove("hidden");
    sitePermSwitch.setAttribute("aria-checked", String(status.granted));
    sitePermSwitch.disabled = sitePermPending;
    sitePermSub.textContent = status.granted
      ? `Saved for ${status.host} · survives redirects & reloads`
      : `Temporary on ${status.host} · resets if you leave`;
  }

  function syncSitePermission(state: AgentStateSnapshot): void {
    const tab = currentActiveTab;
    const entry = state.attachedTabs.find((t) => t.tabId === tab?.tabId);
    const bridge = host.sitePermissions;
    const supported =
      Boolean(bridge) &&
      state.tabAccess === "activeTab" &&
      Boolean(entry?.activeTabGranted) &&
      isScriptableUrl(tab?.url);

    if (!supported || !tab?.url || !bridge) {
      currentSitePermission = null;
      renderSitePermission(state);
      return;
    }

    const url = tab.url;
    const gen = ++sitePermCheckGeneration;
    void bridge
      .check(url)
      .then((status) => {
        if (gen !== sitePermCheckGeneration) return;
        currentSitePermission = { url, status };
        if (currentState) {
          renderCurrentTab(currentState);
          renderSitePermission(currentState);
        }
      })
      .catch(() => {
        if (gen !== sitePermCheckGeneration) return;
        currentSitePermission = null;
        if (currentState) renderSitePermission(currentState);
      });
  }

  function renderIframePermissions(state: AgentStateSnapshot): void {
    const tab = currentActiveTab;
    const entry = state.attachedTabs.find((t) => t.tabId === tab?.tabId);
    const bridge = host.iframePermissions;
    const blocked = entry?.activeTabGranted ? (entry.blockedIframeOrigins ?? []) : [];

    if (!bridge || !tab || blocked.length === 0) {
      pendingIframeOrigins = [];
      iframeConfirm = null;
      iframeRow.classList.add("hidden");
      iframeConfirmPanel.classList.add("hidden");
      return;
    }

    const ungranted = pendingIframeOrigins.filter((item) => !item.granted && blocked.includes(item.origin));
    if (ungranted.length === 0) {
      iframeConfirm = null;
      iframeRow.classList.add("hidden");
      iframeConfirmPanel.classList.add("hidden");
      return;
    }

    if (iframeConfirm && (iframeConfirm.tabId !== tab.tabId || !ungranted.some((u) => u.origin === iframeConfirm!.item.origin))) {
      iframeConfirm = null;
    }

    const first = ungranted[0]!;
    const extra = ungranted.length - 1;
    iframeTitle.textContent = ungranted.length > 1 ? "Embedded frames" : "Embedded frame";
    iframeRow.classList.remove("hidden");

    if (iframeConfirm) {
      iframeSub.textContent = `Needs site access for ${iframeConfirm.item.host}`;
      iframeAllowBtn.disabled = true;
      iframeConfirmText.textContent =
        `Chrome will ask for permission to access ${iframeConfirm.item.host} so your agent can see and use embedded frames from it (saved for this site).`;
      iframeConfirmPanel.classList.remove("hidden");
      return;
    }

    iframeSub.textContent =
      extra > 0
        ? `${first.host} (+${extra} more) · blocked by Chrome`
        : `${first.host} · blocked by Chrome`;
    iframeAllowBtn.disabled = false;
    iframeConfirmPanel.classList.add("hidden");
  }

  function syncIframePermissions(state: AgentStateSnapshot): void {
    const tab = currentActiveTab;
    const entry = state.attachedTabs.find((t) => t.tabId === tab?.tabId);
    const bridge = host.iframePermissions;
    const blocked = entry?.activeTabGranted ? (entry.blockedIframeOrigins ?? []) : [];

    if (!bridge || !tab || blocked.length === 0) {
      pendingIframeOrigins = [];
      renderIframePermissions(state);
      return;
    }

    const gen = ++iframeCheckGeneration;
    void bridge
      .checkOrigins(blocked)
      .then((checked) => {
        if (gen !== iframeCheckGeneration) return;
        pendingIframeOrigins = checked;
        if (currentState) renderIframePermissions(currentState);
      })
      .catch(() => {
        if (gen !== iframeCheckGeneration) return;
        pendingIframeOrigins = [];
        if (currentState) renderIframePermissions(currentState);
      });
  }

  function renderBrowsish(state: AgentStateSnapshot): void {
    const tab = currentActiveTab;
    const entry = state.attachedTabs.find((t) => t.tabId === tab?.tabId);
    const supported =
      state.connectionMode !== "local" &&
      Boolean(host.browsishHandoff) &&
      Boolean(entry?.activeTabGranted) &&
      isScriptableUrl(tab?.url);
    browsishRow.classList.toggle("hidden", !supported);
    const pending = state.pendingBrowsishLogin ?? state.pendingDeviceLogin;
    browsishDevicePanel.classList.toggle("hidden", !supported || !pending);
    const activeHandoff =
      state.activeBrowsishHandoff && state.activeBrowsishHandoff.sourceTab.tabId === tab?.tabId
        ? state.activeBrowsishHandoff
        : null;
    const inFlight = Boolean(activeHandoff) || browsishSending;

    if (!supported || browsishConfirm?.tab.url !== tab?.url) {
      browsishConfirm = null;
    }
    const showConfirm = supported && !pending && !inFlight && browsishConfirm !== null;
    browsishConfirmPanel.classList.toggle("hidden", !showConfirm);
    if (!supported) return;

    if (pending) {
      browsishDeviceCode.textContent = pending.userCode;
      browsishDeviceLink.href = pending.verificationUriComplete;
      browsishFpWrap.classList.toggle("hidden", !pending.deviceFingerprint);
      browsishDeviceFp.textContent = pending.deviceFingerprint ?? "";
      browsishSub.textContent = "Approve Browsish sign-in in Bouncer…";
      browsishBtn.textContent = "Waiting…";
      browsishBtn.disabled = true;
      return;
    }

    if (inFlight) {
      browsishSub.textContent = activeHandoff
        ? describeBrowsishStage(activeHandoff.stage)
        : "Opening in Browsish…";
      if (activeHandoff?.handoffTabId !== undefined) {
        browsishBtn.textContent = "View";
        browsishBtn.disabled = false;
      } else {
        browsishBtn.textContent = "Opening…";
        browsishBtn.disabled = true;
      }
      return;
    }

    if (browsishConfirm) {
      browsishConfirmText.textContent =
        `Chrome will ask to read cookies on ${browsishConfirm.siteDomain} (saved so future handoffs don’t prompt again).`;
      browsishSub.textContent = `Needs cookie permission for ${browsishConfirm.siteDomain}`;
      browsishBtn.textContent = "Open";
      browsishBtn.disabled = true;
      return;
    }

    browsishBtn.disabled = false;
    if (!state.browsishSignedIn) {
      browsishSub.textContent = "Sign in to Browsish once to hand off";
      browsishBtn.textContent = "Connect";
      return;
    }

    browsishBtn.textContent = "Open";
    const last = state.lastBrowsishHandoff;
    if (last && last.url === tab?.url && Date.now() - last.at < 60_000) {
      const parts: string[] = [];
      if (last.seeded.cookies > 0) parts.push(`${last.seeded.cookies} cookies`);
      const webStorage = last.seeded.localStorage + last.seeded.sessionStorage;
      if (webStorage > 0) parts.push(`${webStorage} storage`);
      if (last.seeded.indexedDbDatabases > 0) parts.push(`${last.seeded.indexedDbDatabases} IDB`);
      browsishSub.textContent = parts.length > 0 ? `Opened · ${parts.join(" · ")}` : "Opened in Browsish";
    } else {
      browsishSub.textContent = "Sends encrypted cookies & site storage";
    }
  }

  // A programmatically opened popup has no activeTab grant. A toolbar click that
  // already revealed the URL takes the existing temporary-access path instead.
  function pendingSite(state: AgentStateSnapshot | null) {
    if (!state || !isAgentActive(state) || !host.requestSiteAccess || !currentActiveTab || currentActiveTab.url) {
      return null;
    }
    const { tabId } = currentActiveTab;
    const entry = state.attachedTabs.find((tab) => tab.tabId === tabId);
    const pending = entry?.pendingSiteAccess;
    if (entry?.activeTabGranted || !pending?.site || pending.stage === "loading") return null;
    return { tabId, site: pending.site };
  }

  function renderState(state: AgentStateSnapshot): void {
    currentState = state;
    const active = isAgentActive(state);
    const isLocal = state.connectionMode === "local";
    showError(state.lastError);
    renderUpgradeRequired(state);
    renderConnection(state);
    manageDevicePollTimer(
      (!active && Boolean(state.pendingDeviceLogin)) ||
        Boolean(state.pendingBrowsishLogin) ||
        (isLocal && state.wsStatus !== "connected"),
    );

    viewSignedOut.classList.toggle("hidden", active);
    const approval = pendingSite(state);
    siteAccess.classList.toggle("hidden", !approval);
    viewSignedIn.classList.toggle("hidden", !active || Boolean(approval));
    if (approval) {
      clearAgeRefreshTimer();
      siteLabel.textContent = approval.site;
      return;
    }

    if (!active) {
      clearAgeRefreshTimer();
      editingLocalUrl = false;
      renderSignedOut(state);
      return;
    }

    browserLabel.textContent = isLocal ? `Local · ${state.browserName}` : state.browserName;
    logoutBtn.textContent = host.hostAccount ? "Turn off" : isLocal ? "Disconnect" : "Sign out";
    modeSwitch.classList.toggle("hidden", Boolean(host.hostAccount));
    e2eeSection.classList.toggle("hidden", Boolean(host.hostAccount));
    modeLocalBtn.setAttribute("aria-pressed", String(isLocal));
    modeCloudBtn.setAttribute("aria-pressed", String(!isLocal));
    modeLocalBtn.title = "Local loopback relay — for agents on this computer only (no Cloudflare relay)";
    modeCloudBtn.textContent = !state.session ? "Another computer · Sign in" : "Another computer";
    modeCloudBtn.title = !state.session
      ? "Sign in with Bouncer to share tabs with an agent on another computer (keeps your shared tabs)"
      : "Encrypted cloud relay — share tabs with an agent on another computer";
    renderCurrentTab(state);
    renderSitePermission(state);
    syncSitePermission(state);
    renderIframePermissions(state);
    syncIframePermissions(state);
    renderBrowsish(state);
    renderOtherTabs(state);
    scheduleAgeRefresh(state);
    renderAccessRemovals(state);
    if (!host.hostAccount) renderEncryption(state);
  }

  // -----------------------------------------------------------------------------
  // Refresh loop
  // -----------------------------------------------------------------------------

  function clearAgeRefreshTimer(): void {
    if (ageRefreshTimer !== null) {
      clearTimeout(ageRefreshTimer);
      ageRefreshTimer = null;
    }
  }

  function scheduleAgeRefresh(state: AgentStateSnapshot): void {
    clearAgeRefreshTimer();
    const now = Date.now();
    let earliest: number | null = null;
    for (const tab of state.attachedTabs) {
      if (!tab.activeTabGranted) continue;
      const recent = getRecentActivityKind(tab.activity, now);
      if (!recent) continue;
      const delay = nextRelativeAgeChangeMs(recent.at, now);
      if (delay !== null && (earliest === null || delay < earliest)) {
        earliest = delay;
      }
    }
    if (earliest === null) return;
    ageRefreshTimer = setTimeout(() => {
      ageRefreshTimer = null;
      if (!currentSub.isConnected || !currentState || !isAgentActive(currentState) || pendingSite(currentState)) {
        return;
      }
      renderCurrentTab(currentState);
      renderOtherTabs(currentState);
      scheduleAgeRefresh(currentState);
    }, earliest);
  }

  function manageDevicePollTimer(active: boolean): void {
    if (active && !devicePollTimer) {
      devicePollTimer = setInterval(() => void refreshAll(), 1_500);
    } else if (!active && devicePollTimer) {
      clearInterval(devicePollTimer);
      devicePollTimer = null;
    }
  }

  async function refreshAll(): Promise<void> {
    try {
      const [tab, state] = await Promise.all([host.getActiveTab(), sendRequest({ type: "get_state" })]);
      currentActiveTab = tab;

      // Opening the popup re-grants activeTab, so a paused current tab can resume silently.
      const entry = state.attachedTabs.find((t) => t.tabId === tab?.tabId);
      if (
        !autoRegrantAttempted &&
        isAgentActive(state) &&
        entry &&
        !entry.activeTabGranted &&
        isScriptableUrl(tab?.url)
      ) {
        autoRegrantAttempted = true;
        // By now the share may have ended, so this only resumes it if it is still there.
        renderState(await sendRequest({ type: "tab_resume", tabId: entry.tabId }));
        return;
      }

      renderState(state);
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  }

  // -----------------------------------------------------------------------------
  // Event wiring
  // -----------------------------------------------------------------------------

  async function respondToSiteRequest(allow: boolean): Promise<void> {
    const approval = pendingSite(currentState);
    if (!approval || !host.requestSiteAccess || siteAllow.disabled) return;
    siteAllow.disabled = siteCancel.disabled = true;
    showError(null);
    try {
      if (allow) {
        // Keep the Chrome permission call inside the click gesture. The service
        // worker observes onAdded even if Chrome dismisses this popup.
        if (!(await host.requestSiteAccess(approval.site))) {
          showError("Access was declined. The tab is still paused.");
          return;
        }
        const refreshedTab = await host.getActiveTab();
        if (refreshedTab && refreshedTab.tabId === approval.tabId && !refreshedTab.url) {
          showError(
            `Allowed ${formatHost(approval.site) || approval.site}, but this tab redirected to another site. Click the loopin toolbar icon on this tab to allow the current page.`,
          );
          return;
        }
      } else {
        await detachTab(approval.tabId);
      }
      await host.close();
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    } finally {
      siteAllow.disabled = siteCancel.disabled = false;
    }
  }

  siteAllow.addEventListener("click", () => void respondToSiteRequest(true));
  siteCancel.addEventListener("click", () => void respondToSiteRequest(false));

  sitePermSwitch.addEventListener("click", () => {
    const bridge = host.sitePermissions;
    const perm = currentSitePermission;
    if (!bridge || !perm || sitePermPending || !currentState) return;
    const { url, status } = perm;
    sitePermPending = true;
    sitePermSwitch.disabled = true;
    showError(null);
    // Invoke chrome.permissions.request synchronously inside the user's click gesture.
    const action = status.granted
      ? bridge.remove(status.origins).then((removed) => (removed ? false : status.granted))
      : bridge.request(status.origins);
    void action
      .then((granted) => {
        sitePermPending = false;
        if (currentSitePermission?.url === url) {
          currentSitePermission = { url, status: { ...status, granted } };
        }
        if (currentState) {
          renderCurrentTab(currentState);
          renderSitePermission(currentState);
        }
      })
      .catch((err: unknown) => {
        sitePermPending = false;
        if (currentState) renderSitePermission(currentState);
        showError(err instanceof Error ? err.message : String(err));
      });
  });

  loginBtn.addEventListener("click", () => {
    showError(null);
    act(() => sendRequest({ type: "auth_start_device" }));
  });

  localBtn.addEventListener("click", () => {
    showError(null);
    act(() => sendRequest({ type: "local_enable" }));
  });

  modeLocalBtn.addEventListener("click", () => {
    if (currentState?.connectionMode === "local") return;
    showError(null);
    act(() => sendRequest({ type: "local_enable" }));
  });

  modeCloudBtn.addEventListener("click", () => {
    if (currentState?.connectionMode === "cloud" && currentState.session) return;
    showError(null);
    act(() => sendRequest({ type: "cloud_enable" }));
  });

  localUrlEditBtn.addEventListener("click", () => {
    if (!currentState) return;
    editingLocalUrl = !editingLocalUrl;
    if (editingLocalUrl) {
      localUrlInput.value = currentState.localRelayUrl;
    }
    renderEncryption(currentState);
    if (editingLocalUrl) localUrlInput.focus();
  });

  localUrlCancelBtn.addEventListener("click", () => {
    editingLocalUrl = false;
    if (currentState) renderEncryption(currentState);
  });

  localUrlSaveBtn.addEventListener("click", () => {
    const value = localUrlInput.value.trim();
    if (!value) return;
    showError(null);
    void sendRequest({ type: "local_set_url", localRelayUrl: value })
      .then((nextState) => {
        editingLocalUrl = false;
        renderState(nextState);
      })
      .catch((err: unknown) => showError(err instanceof Error ? err.message : String(err)));
  });

  function runHostAccount(button: HTMLButtonElement, change: () => Promise<void>): void {
    button.disabled = true;
    showError(null);
    void change()
      .then(refreshAll)
      .catch((err: unknown) => showError(err instanceof Error ? err.message : String(err)))
      .finally(() => {
        button.disabled = false;
      });
  }

  cancelDeviceBtn.addEventListener("click", () => act(() => sendRequest({ type: "auth_cancel_device" })));
  logoutBtn.addEventListener("click", () => {
    if (host.hostAccount) runHostAccount(logoutBtn, () => host.hostAccount!.turnOff());
    else act(() => sendRequest({ type: "auth_logout" }));
  });
  hostOfferBtn.addEventListener("click", () => {
    if (host.hostAccount) runHostAccount(hostOfferBtn, () => host.hostAccount!.offer().act());
  });
  // The button sits in the collapsible section's <summary>: stop all without toggling the section.
  stopAllBtn.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    act(() => sendRequest({ type: "tab_detach_all" }));
  });

  currentSwitch.addEventListener("click", () => {
    const tabId = currentActiveTab?.tabId;
    const shared = currentState?.attachedTabs.some((t) => t.tabId === tabId);
    act(() => (shared && tabId !== undefined ? detachTab(tabId) : attachActiveTab()));
  });

  e2eeSwitch.addEventListener("click", () => {
    if (!currentState) return;
    const enabled = !currentState.e2eeOnly;
    act(() => sendRequest({ type: "set_e2ee_only", enabled }));
  });

  pairBtn.addEventListener("click", () => {
    act(() => sendRequest({ type: "pair_start" }));
  });

  pairCancelBtn.addEventListener("click", () => {
    act(() => sendRequest({ type: "pair_cancel" }));
  });

  dismissAccessRemovedBtn.addEventListener("click", () => {
    act(() => sendRequest({ type: "dismiss_access_removals" }));
  });

  dismissDeviceBtn.addEventListener("click", () => {
    act(() => sendRequest({ type: "dismiss_device_notices" }));
  });

  pairCopyBtn.addEventListener("click", () => {
    const cmd = currentState?.activePairing?.command;
    if (!cmd) return;
    void host
      .copyText(cmd)
      .then(() => {
        pairCopyBtn.textContent = "Copied";
        pairCopyBtn.toggleAttribute("data-copied", true);
        if (pairCopyResetTimer) clearTimeout(pairCopyResetTimer);
        pairCopyResetTimer = setTimeout(() => {
          pairCopyBtn.textContent = COPY_LABEL;
          pairCopyBtn.toggleAttribute("data-copied", false);
          pairCopyResetTimer = null;
        }, 1_500);
      })
      .catch((err: unknown) => showError(err instanceof Error ? err.message : String(err)));
  });

  function runBrowsishHandoffTab(tab: TabDescriptor, handoffId?: string): void {
    if (!currentState || browsishSending) return;
    browsishSending = true;
    browsishConfirm = null;
    renderBrowsish(currentState);
    void sendRequest({ type: "browsish_handoff_tab", tab, ...(handoffId ? { handoffId } : {}) })
      .then((nextState) => {
        browsishSending = false;
        renderState(nextState);
      })
      .catch((err: unknown) => {
        browsishSending = false;
        if (currentState) renderBrowsish(currentState);
        const msg = err instanceof Error ? err.message : String(err);
        if (!/was cancelled/i.test(msg)) showError(msg);
      });
  }

  iframeAllowBtn.addEventListener("click", () => {
    if (!currentState || !currentActiveTab) return;
    const blocked =
      currentState.attachedTabs.find((t) => t.tabId === currentActiveTab?.tabId)?.blockedIframeOrigins ?? [];
    const next = pendingIframeOrigins.find((item) => !item.granted && blocked.includes(item.origin));
    if (!next) return;
    showError(null);
    // Never call chrome.permissions.request here — always show loopin's own confirmation first.
    iframeConfirm = { tabId: currentActiveTab.tabId, item: next };
    renderIframePermissions(currentState);
  });

  iframeConfirmCancel.addEventListener("click", () => {
    iframeConfirm = null;
    if (currentState) renderIframePermissions(currentState);
  });

  iframeConfirmContinue.addEventListener("click", () => {
    const confirm = iframeConfirm;
    const bridge = host.iframePermissions;
    if (!confirm || !bridge || !currentState) return;
    showError(null);
    // Invoked synchronously inside the user's explicit Continue click gesture (no preceding await).
    void bridge
      .requestOrigin(confirm.item.pattern)
      .then((granted) => {
        iframeConfirm = null;
        if (!granted) {
          if (currentState) renderIframePermissions(currentState);
          showError(`Embedded frame access for ${confirm.item.host} was not granted.`);
          return;
        }
        act(() => sendRequest({ type: "iframe_origin_granted", pattern: confirm.item.pattern }));
      })
      .catch((err: unknown) => {
        iframeConfirm = null;
        if (currentState) renderIframePermissions(currentState);
        showError(err instanceof Error ? err.message : String(err));
      });
  });

  browsishDeviceCancel.addEventListener("click", () => {
    act(() => sendRequest({ type: "browsish_auth_cancel" }));
  });

  browsishConfirmCancel.addEventListener("click", () => {
    const cancelled = browsishConfirm;
    browsishConfirm = null;
    if (cancelled && host.browsishHandoff) {
      void host.browsishHandoff.clearPendingHandoff(cancelled.handoffId).catch(() => undefined);
    }
    if (currentState) renderBrowsish(currentState);
  });

  browsishConfirmContinue.addEventListener("click", () => {
    const confirm = browsishConfirm;
    const bridge = host.browsishHandoff;
    if (!confirm || !bridge || !currentState || browsishSending) return;
    showError(null);
    // Keep the staged entry fresh (without awaiting!) and request permission synchronously inside
    // this click gesture. On macOS Chrome, showing the native permission sheet closes the popup
    // immediately; the background service worker's `chrome.permissions.onAdded` listener then picks
    // up the staged entry and finishes the handoff automatically.
    void bridge
      .stagePendingHandoff(confirm.handoffId, confirm.tab, confirm.pattern, confirm.siteDomain)
      .catch(() => undefined);
    void bridge
      .requestPermission(confirm.pattern)
      .then((granted) => {
        if (!granted) {
          browsishConfirm = null;
          void bridge.clearPendingHandoff(confirm.handoffId).catch(() => undefined);
          if (currentState) renderBrowsish(currentState);
          showError(`Cookie access for ${confirm.siteDomain} was declined.`);
          return;
        }
        // Popup stayed open (non-macOS / tests): clear staged entry and run handoff (deduped by handoffId).
        void bridge.clearPendingHandoff(confirm.handoffId).catch(() => undefined);
        runBrowsishHandoffTab(confirm.tab, confirm.handoffId);
      })
      .catch((err: unknown) => {
        browsishConfirm = null;
        void bridge.clearPendingHandoff(confirm.handoffId).catch(() => undefined);
        if (currentState) renderBrowsish(currentState);
        showError(err instanceof Error ? err.message : String(err));
      });
  });

  browsishBtn.addEventListener("click", () => {
    const bridge = host.browsishHandoff;
    if (!currentState || !currentActiveTab?.url || !bridge) return;
    const activeHandoff =
      currentState.activeBrowsishHandoff &&
      currentState.activeBrowsishHandoff.sourceTab.tabId === currentActiveTab.tabId
        ? currentState.activeBrowsishHandoff
        : null;
    if (activeHandoff?.handoffTabId !== undefined) {
      void host
        .showTab(activeHandoff.handoffTabId, activeHandoff.handoffWindowId)
        .then(() => host.close())
        .catch(() => undefined);
      return;
    }
    if (browsishSending || activeHandoff) return;
    showError(null);
    if (!currentState.browsishSignedIn) {
      act(() => sendRequest({ type: "browsish_auth_start" }));
      return;
    }
    const tab = describeTab(currentActiveTab);
    const url = currentActiveTab.url;
    void bridge
      .checkPermission(url)
      .then(async (perm) => {
        if (perm.granted) {
          runBrowsishHandoffTab(tab);
          return;
        }
        const handoffId = createHandoffId();
        browsishConfirm = {
          handoffId,
          tab,
          pattern: perm.pattern,
          siteDomain: perm.siteDomain,
        };
        // Start warming the Browsish container while the user reviews the permission prompt.
        void host.request({ type: "browsish_warm" }).catch(() => undefined);
        // Stage immediately so it is persisted in session storage before the user clicks Continue.
        await bridge.stagePendingHandoff(handoffId, tab, perm.pattern, perm.siteDomain);
        if (currentState) renderBrowsish(currentState);
      })
      .catch((err: unknown) => {
        showError(err instanceof Error ? err.message : String(err));
      });
  });

  copyBtn.addEventListener("click", () => {
    const state = currentState;
    const entry = state?.attachedTabs.find((t) => t.tabId === currentActiveTab?.tabId);
    const shareId = state && entry ? shareIdFor(state, entry) : null;
    if (!state || !entry || !shareId) return;

    void (async () => {
      let effectiveState = state;
      // In local mode with no paired CLI yet, mint a single-use pairing token so the agent reading
      // the link can auto-start the local relay and pair without asking the user to open a terminal.
      if (effectiveState.connectionMode === "local" && effectiveState.pairedClients.length === 0) {
        effectiveState = await sendRequest({ type: "local_prepare_copy" });
        currentState = effectiveState;
      }
      const nextEntry = effectiveState.attachedTabs.find((t) => t.tabId === currentActiveTab?.tabId) ?? entry;
      const nextShareId = shareIdFor(effectiveState, nextEntry) ?? shareId;
      const isLocal = effectiveState.connectionMode === "local";
      const text = buildTabShareMessage(effectiveState.backendUrl, nextShareId, {
        title: currentActiveTab?.title?.trim() || nextEntry.title,
        local: isLocal,
        localRelayUrl: effectiveState.localRelayUrl,
        localRelayConnected: effectiveState.wsStatus === "connected",
        browsishShareId: directShareId(),
        pairingToken:
          isLocal && effectiveState.pairedClients.length === 0
            ? effectiveState.activePairing?.token
            : undefined,
      });
      await host.copyText(text);
      copyBtn.textContent = "Copied";
      copyBtn.toggleAttribute("data-copied", true);
      // The link is on the clipboard, headed for the agent: get out of the user's way.
      await host.close();
    })().catch((err: unknown) => showError(err instanceof Error ? err.message : String(err)));
  });

  host.onStateChanged(() => void refreshAll());

  void refreshAll();
}
