import "./chrome.css";
import brandIconUrl from "../../../extension/public/icons/icon-48.png";

interface IndicatorState {
  agent?: string;
  dot: string | null;
  badgeText: string;
  badgeColor: string;
  title: string;
  pulsePhase: number;
}

interface ChromeTabView {
  tabId: number;
  url: string;
  title: string;
  favIconUrl?: string;
  status: "loading" | "complete";
  active: boolean;
  indicator?: IndicatorState;
}

interface DownloadNotice {
  id: number;
  filename: string;
  status: string;
  path?: string;
}

interface ChromeState {
  tabs: ChromeTabView[];
  activeTabId: number | null;
  url: string;
  title: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  indicator: IndicatorState | null;
  popupOpen: boolean;
  downloads: DownloadNotice[];
  platform: string;
}

declare global {
  interface Window {
    ipc?: { postMessage(message: string): void };
    __loopinChrome?: {
      setState(state: ChromeState): void;
      focusAddressBar(): void;
    };
  }
}

function send(msg: Record<string, unknown>): void {
  window.ipc?.postMessage(JSON.stringify(msg));
}

function displayTabTitle(tab: ChromeTabView): string {
  if (tab.title && tab.title.trim()) return tab.title.trim();
  if (tab.url && tab.url !== "about:blank") {
    try {
      const parsed = new URL(tab.url);
      return parsed.host || tab.url;
    } catch {
      return tab.url;
    }
  }
  return "New Tab";
}

function displayAddress(url: string): string {
  return !url || url === "about:blank" ? "" : url;
}

const ICONS = {
  back: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10.5 3.5 6 8l4.5 4.5"/></svg>`,
  forward: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 3.5 10 8l-4.5 4.5"/></svg>`,
  reload: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13 8a5 5 0 1 1-1.35-3.42"/><path d="M13 3.2v2.9h-2.9"/></svg>`,
  stop: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4.5 4.5 11.5 11.5M11.5 4.5l-7 7"/></svg>`,
  plus: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M8 3.5v9M3.5 8h9"/></svg>`,
  close: `<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M3 3l6 6M9 3 3 9"/></svg>`,
  lock: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7"/></svg>`,
  globe: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35"><circle cx="8" cy="8" r="5.5"/><path d="M2.8 8h10.4M8 2.5c1.6 1.5 2.4 3.4 2.4 5.5S9.6 12 8 13.5C6.4 12 5.6 10.1 5.6 8S6.4 4 8 2.5Z"/></svg>`,
};

const root = document.getElementById("app")!;
root.innerHTML = `
  <div class="chrome">
    <div class="tab-strip" id="tab-strip"></div>
    <div class="toolbar">
      <div class="nav-group">
        <button class="icon-btn" id="btn-back" title="Back" disabled>${ICONS.back}</button>
        <button class="icon-btn" id="btn-forward" title="Forward" disabled>${ICONS.forward}</button>
        <button class="icon-btn" id="btn-reload" title="Reload">${ICONS.reload}</button>
      </div>
      <div class="address-wrap">
        <span class="address-icon" id="address-icon">${ICONS.globe}</span>
        <input class="address-input" id="address-input" type="text" spellcheck="false" autocomplete="off" placeholder="Search or enter website name" />
      </div>
      <button class="downloads-pill" id="downloads-pill" hidden title="Click to dismiss"></button>
      <button class="loopin-btn" id="btn-loopin" title="Loopin">
        <span class="loopin-icon-wrap">
          <img src="${brandIconUrl}" alt="Loopin" />
          <span class="loopin-dot" id="loopin-dot" hidden></span>
        </span>
        <span class="loopin-badge" id="loopin-badge" hidden></span>
      </button>
    </div>
  </div>
`;

const tabStrip = document.getElementById("tab-strip")!;
const btnBack = document.getElementById("btn-back") as HTMLButtonElement;
const btnForward = document.getElementById("btn-forward") as HTMLButtonElement;
const btnReload = document.getElementById("btn-reload") as HTMLButtonElement;
const addressIcon = document.getElementById("address-icon")!;
const addressInput = document.getElementById("address-input") as HTMLInputElement;
const downloadsPill = document.getElementById("downloads-pill") as HTMLButtonElement;
const btnLoopin = document.getElementById("btn-loopin") as HTMLButtonElement;
const loopinDot = document.getElementById("loopin-dot")!;
const loopinBadge = document.getElementById("loopin-badge")!;

let currentState: ChromeState | null = null;
let addressEditing = false;

btnBack.addEventListener("click", () => send({ type: "ui.back" }));
btnForward.addEventListener("click", () => send({ type: "ui.forward" }));
btnReload.addEventListener("click", () => {
  if (currentState?.isLoading) {
    send({ type: "ui.stop" });
  } else {
    send({ type: "ui.reload" });
  }
});
btnLoopin.addEventListener("click", () => send({ type: "ui.togglePopup" }));
downloadsPill.addEventListener("click", () => send({ type: "ui.dismissDownloads" }));

addressInput.addEventListener("focus", () => {
  addressEditing = true;
  addressInput.select();
  if (currentState?.popupOpen) {
    send({ type: "ui.closePopup" });
  }
});

addressInput.addEventListener("blur", () => {
  addressEditing = false;
  if (currentState) {
    addressInput.value = displayAddress(currentState.url);
  }
});

addressInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    const input = addressInput.value;
    addressEditing = false;
    addressInput.blur();
    send({ type: "ui.navigate", input });
  } else if (event.key === "Escape") {
    event.preventDefault();
    addressEditing = false;
    if (currentState) {
      addressInput.value = displayAddress(currentState.url);
    }
    addressInput.blur();
  }
});

window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && currentState?.popupOpen) {
    send({ type: "ui.closePopup" });
  }
});

function render(state: ChromeState): void {
  currentState = state;

  // Tabs
  tabStrip.innerHTML = "";
  for (const tab of state.tabs) {
    const el = document.createElement("div");
    el.className = `tab${tab.active ? " active" : ""}`;
    el.title = tab.url && tab.url !== "about:blank" ? `${displayTabTitle(tab)}\n${tab.url}` : "New Tab";

    const iconWrap = document.createElement("span");
    iconWrap.className = "tab-icon";
    if (tab.status === "loading") {
      const spinner = document.createElement("span");
      spinner.className = "tab-spinner";
      iconWrap.appendChild(spinner);
    } else if (tab.favIconUrl) {
      const img = document.createElement("img");
      img.src = tab.favIconUrl;
      img.alt = "";
      img.onerror = () => {
        iconWrap.innerHTML = ICONS.globe;
      };
      iconWrap.appendChild(img);
    } else {
      iconWrap.innerHTML = ICONS.globe;
    }
    el.appendChild(iconWrap);

    const titleEl = document.createElement("span");
    titleEl.className = "tab-title";
    titleEl.textContent = displayTabTitle(tab);
    el.appendChild(titleEl);

    if (tab.indicator?.dot) {
      const dot = document.createElement("span");
      dot.className = "tab-dot";
      dot.style.background = tab.indicator.dot;
      el.appendChild(dot);
    }

    const closeBtn = document.createElement("button");
    closeBtn.className = "tab-close";
    closeBtn.title = "Close Tab";
    closeBtn.innerHTML = ICONS.close;
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      send({ type: "ui.closeTab", tabId: tab.tabId });
    });
    el.appendChild(closeBtn);

    el.addEventListener("click", () => send({ type: "ui.selectTab", tabId: tab.tabId }));
    el.addEventListener("auxclick", (e) => {
      if (e.button === 1) {
        e.preventDefault();
        send({ type: "ui.closeTab", tabId: tab.tabId });
      }
    });
    tabStrip.appendChild(el);
  }

  const newTabBtn = document.createElement("button");
  newTabBtn.className = "new-tab-btn";
  newTabBtn.title = "New Tab";
  newTabBtn.innerHTML = ICONS.plus;
  newTabBtn.addEventListener("click", () => send({ type: "ui.newTab" }));
  tabStrip.appendChild(newTabBtn);

  // Navigation buttons
  btnBack.disabled = !state.canGoBack;
  btnForward.disabled = !state.canGoForward;
  btnReload.innerHTML = state.isLoading ? ICONS.stop : ICONS.reload;
  btnReload.title = state.isLoading ? "Stop" : "Reload";

  // Address bar
  const isHttps = state.url.startsWith("https://");
  addressIcon.innerHTML = isHttps ? ICONS.lock : ICONS.globe;
  if (!addressEditing) {
    addressInput.value = displayAddress(state.url);
  }

  // Downloads pill
  const latestDl = state.downloads[state.downloads.length - 1];
  if (latestDl) {
    downloadsPill.hidden = false;
    const prefix = latestDl.status === "complete" ? "✓" : latestDl.status === "failed" ? "!" : "↓";
    downloadsPill.textContent = `${prefix} ${latestDl.filename}`;
    downloadsPill.title = latestDl.path ? `Saved to ${latestDl.path} (click to dismiss)` : latestDl.filename;
  } else {
    downloadsPill.hidden = true;
  }

  // Loopin toolbar button & indicator
  btnLoopin.classList.toggle("open", state.popupOpen);
  btnLoopin.title = state.indicator?.title || "Loopin";
  if (state.indicator?.dot) {
    loopinDot.hidden = false;
    loopinDot.style.background = state.indicator.dot;
    loopinDot.classList.toggle("pulse", state.indicator.pulsePhase % 2 !== 0);
  } else {
    loopinDot.hidden = true;
  }
  if (state.indicator?.badgeText) {
    loopinBadge.hidden = false;
    loopinBadge.textContent = state.indicator.badgeText;
    loopinBadge.style.background = state.indicator.badgeColor || "#2563eb";
  } else {
    loopinBadge.hidden = true;
  }
}

window.__loopinChrome = {
  setState: render,
  focusAddressBar() {
    addressInput.focus();
    addressInput.select();
  },
};

send({ type: "chrome.ready" });
