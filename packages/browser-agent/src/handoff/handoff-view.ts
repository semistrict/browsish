import type { BrowsishHandoffCapturedCounts, BrowsishHandoffProgress, BrowsishHandoffStage } from "../agent-api";
import { formatHost, monogramFor } from "../popup/tab-display";
import type { HandoffPageHost } from "./handoff-host";
import markup from "./handoff-markup.html?raw";
import "./handoff.css";

const ORDERED_STEPS: readonly Exclude<BrowsishHandoffStage, "done" | "error" | "cancelled">[] = [
  "capturing",
  "connecting",
  "uploading",
  "opening",
];

const STAGE_PROGRESS_PCT: Record<BrowsishHandoffStage, number> = {
  capturing: 22,
  connecting: 50,
  uploading: 78,
  opening: 95,
  done: 100,
  error: 100,
  cancelled: 100,
};

const COLD_START_HINT_MS = 3_000;
const SEEDING_HINT_MS = 5_000;
const FALLBACK_POLL_MS = 3_000;
const FALLBACK_NAVIGATE_DELAY_MS = 1_200;

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1_000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function formatCapturedSummary(captured: BrowsishHandoffCapturedCounts): string {
  const parts: string[] = [];
  if (captured.cookies > 0) {
    parts.push(`${captured.cookies} ${captured.cookies === 1 ? "cookie" : "cookies"}`);
  }
  const webStorage = captured.localStorage + captured.sessionStorage;
  if (webStorage > 0) {
    parts.push(`${webStorage} storage`);
  }
  if (captured.indexedDbDatabases > 0) {
    parts.push(
      `${captured.indexedDbDatabases} ${captured.indexedDbDatabases === 1 ? "database" : "databases"}`,
    );
  }
  return parts.length > 0 ? parts.join(" · ") : "Session captured";
}

function isLoadableIconUrl(url: string): boolean {
  return /^(https?|data):/.test(url);
}

function titleForStage(stage: BrowsishHandoffStage, host: string): string {
  const suffix = host ? `${host} · Browsish` : "Browsish";
  switch (stage) {
    case "capturing":
      return `Capturing session · ${suffix}`;
    case "connecting":
      return `Starting Browsish… · ${suffix}`;
    case "uploading":
      return `Transferring session · ${suffix}`;
    case "opening":
    case "done":
      return `Opening in Browsish…`;
    case "error":
      return `Handoff failed · ${suffix}`;
    case "cancelled":
      return `Handoff cancelled · Browsish`;
  }
}

/** Mounts the dedicated Browsish handoff progress page into `document.body`. */
export function mountHandoffPage(host: HandoffPageHost): { unmount(): void } {
  function el<T extends HTMLElement>(id: string): T {
    const node = document.getElementById(id);
    if (!node) throw new Error(`Missing element #${id}`);
    return node as T;
  }

  document.body.innerHTML = markup;
  el<HTMLImageElement>("brand-icon").src = host.brandIconUrl;

  const progressFill = el<HTMLDivElement>("progress-fill");
  const elapsedEl = el<HTMLSpanElement>("elapsed");
  const siteIcon = el<HTMLSpanElement>("site-icon");
  const siteTitle = el<HTMLDivElement>("site-title");
  const siteHost = el<HTMLDivElement>("site-host");
  const slowNote = el<HTMLParagraphElement>("slow-note");
  const errorPanel = el<HTMLDivElement>("error-panel");
  const errorTitle = el<HTMLDivElement>("error-title");
  const errorMessage = el<HTMLParagraphElement>("error-message");
  const retryBtn = el<HTMLButtonElement>("retry-btn");
  const connectBtn = el<HTMLButtonElement>("connect-btn");
  const closeErrorBtn = el<HTMLButtonElement>("close-error-btn");
  const donePanel = el<HTMLDivElement>("done-panel");
  const openLink = el<HTMLAnchorElement>("open-link");
  const footNote = el<HTMLSpanElement>("foot-note");
  const cancelBtn = el<HTMLButtonElement>("cancel-btn");

  const stepEls = new Map<
    (typeof ORDERED_STEPS)[number],
    { li: HTMLLIElement; sub: HTMLDivElement }
  >();
  for (const name of ORDERED_STEPS) {
    const li = document.querySelector<HTMLLIElement>(`.step[data-step="${name}"]`);
    const sub = li?.querySelector<HTMLDivElement>(".step-sub");
    if (!li || !sub) throw new Error(`Missing step "${name}"`);
    stepEls.set(name, { li, sub });
  }

  let latest: BrowsishHandoffProgress | null = null;
  let lastActiveStep: (typeof ORDERED_STEPS)[number] = "capturing";
  let iconRenderedFor: string | null = null;
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let fallbackNavTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const stopTimers = () => {
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const renderSiteIcon = (url?: string, favIconUrl?: string) => {
    const cacheKey = `${url ?? ""}|${favIconUrl ?? ""}`;
    if (iconRenderedFor === cacheKey) return;
    iconRenderedFor = cacheKey;

    const showMonogram = () => {
      const { letter, hue } = monogramFor(url);
      siteIcon.replaceChildren(letter);
      siteIcon.classList.add("monogram");
      siteIcon.style.setProperty("--hue", String(hue));
    };

    siteIcon.classList.remove("monogram");
    siteIcon.style.removeProperty("--hue");
    if (!favIconUrl || !isLoadableIconUrl(favIconUrl)) {
      showMonogram();
      return;
    }
    const img = document.createElement("img");
    img.alt = "";
    img.src = favIconUrl;
    img.addEventListener("error", showMonogram, { once: true });
    siteIcon.replaceChildren(img);
  };

  const renderElapsedAndHints = () => {
    if (!latest) return;
    const now = Date.now();
    const isActive =
      latest.stage === "capturing" ||
      latest.stage === "connecting" ||
      latest.stage === "uploading" ||
      latest.stage === "opening";
    const totalMs = isActive ? now - latest.startedAt : latest.updatedAt - latest.startedAt;
    elapsedEl.textContent = formatElapsed(totalMs);

    const stageMs = now - latest.stageStartedAt;
    if (latest.stage === "connecting" && stageMs >= COLD_START_HINT_MS) {
      slowNote.textContent =
        "Starting your remote Browsish browser — cold starts usually take 15–30 seconds.";
      slowNote.classList.remove("hidden");
    } else if (latest.stage === "uploading" && stageMs >= SEEDING_HINT_MS) {
      slowNote.textContent =
        "Seeding cookies, storage, and loading the page inside Browsish…";
      slowNote.classList.remove("hidden");
    } else {
      slowNote.classList.add("hidden");
    }
  };

  const renderMissingSession = (message: string) => {
    stopTimers();
    progressFill.style.width = "100%";
    progressFill.dataset.state = "error";
    elapsedEl.textContent = "";
    siteTitle.textContent = "Browsish handoff";
    siteHost.textContent = "";
    renderSiteIcon(undefined, undefined);
    for (const { li } of stepEls.values()) {
      li.dataset.status = "pending";
    }
    slowNote.classList.add("hidden");
    donePanel.classList.add("hidden");
    errorPanel.classList.remove("hidden");
    errorTitle.textContent = "Handoff unavailable";
    errorMessage.textContent = message;
    retryBtn.classList.add("hidden");
    connectBtn.classList.add("hidden");
    cancelBtn.classList.add("hidden");
    document.title = "Handoff unavailable · Browsish";
  };

  const render = (progress: BrowsishHandoffProgress) => {
    latest = progress;
    if (
      progress.stage === "capturing" ||
      progress.stage === "connecting" ||
      progress.stage === "uploading" ||
      progress.stage === "opening"
    ) {
      lastActiveStep = progress.stage;
    }

    const hostLabel = formatHost(progress.sourceTab.url) || progress.sourceTab.url || "";
    document.title = titleForStage(progress.stage, hostLabel);
    siteTitle.textContent = progress.sourceTab.title || hostLabel || "Current tab";
    siteHost.textContent = hostLabel;
    renderSiteIcon(progress.sourceTab.url, progress.sourceTab.favIconUrl);

    const isActive =
      progress.stage === "capturing" ||
      progress.stage === "connecting" ||
      progress.stage === "uploading" ||
      progress.stage === "opening";

    progressFill.style.width = `${STAGE_PROGRESS_PCT[progress.stage]}%`;
    progressFill.dataset.state = isActive ? "active" : progress.stage;

    const currentIdx =
      progress.stage === "done"
        ? ORDERED_STEPS.length
        : progress.stage === "error" || progress.stage === "cancelled"
          ? ORDERED_STEPS.indexOf(lastActiveStep)
          : ORDERED_STEPS.indexOf(progress.stage);

    for (let i = 0; i < ORDERED_STEPS.length; i++) {
      const name = ORDERED_STEPS[i]!;
      const { li, sub } = stepEls.get(name)!;
      if (progress.stage === "error" && i === currentIdx) {
        li.dataset.status = "error";
      } else if (progress.stage === "cancelled" && i >= currentIdx) {
        li.dataset.status = "pending";
      } else if (i < currentIdx) {
        li.dataset.status = "done";
      } else if (i === currentIdx && isActive) {
        li.dataset.status = "active";
      } else {
        li.dataset.status = "pending";
      }

      if (name === "capturing") {
        sub.textContent = progress.captured
          ? formatCapturedSummary(progress.captured)
          : li.dataset.status === "active"
            ? "Reading cookies, storage & IndexedDB…"
            : "Cookies, storage & IndexedDB";
      } else if (name === "connecting") {
        sub.textContent =
          li.dataset.status === "done"
            ? "Connected · E2EE key verified"
            : li.dataset.status === "active"
              ? "Waking remote browser & fetching key…"
              : "Waking remote browser & verifying key";
      } else if (name === "uploading") {
        sub.textContent =
          li.dataset.status === "done"
            ? progress.seeded
              ? formatCapturedSummary(progress.seeded)
              : "Session transferred"
            : li.dataset.status === "active"
              ? "Encrypting & loading page in Browsish…"
              : "Sealing session end-to-end";
      } else if (name === "opening") {
        sub.textContent =
          progress.stage === "done" || li.dataset.status === "active"
            ? "Redirecting into your Browsish session…"
            : "Launching your remote tab";
      }
    }

    renderElapsedAndHints();

    const showError = progress.stage === "error" || progress.stage === "cancelled";
    errorPanel.classList.toggle("hidden", !showError);
    if (progress.stage === "error") {
      errorTitle.textContent = progress.needsAuth
        ? "Browsish sign-in required"
        : "Couldn’t open in Browsish";
      errorMessage.textContent = progress.error ?? "An unexpected error occurred.";
      retryBtn.classList.toggle("hidden", Boolean(progress.needsAuth));
      connectBtn.classList.toggle("hidden", !progress.needsAuth);
    } else if (progress.stage === "cancelled") {
      errorTitle.textContent = "Handoff cancelled";
      errorMessage.textContent = "No session data was opened in Browsish.";
      retryBtn.classList.remove("hidden");
      connectBtn.classList.add("hidden");
    }

    const showDoneLink = (progress.stage === "done" || progress.stage === "opening") && Boolean(progress.openUrl);
    donePanel.classList.toggle("hidden", !showDoneLink);
    if (progress.openUrl) {
      openLink.href = progress.openUrl;
    }

    cancelBtn.classList.toggle("hidden", !isActive);
    footNote.textContent = isActive
      ? "Encrypted for your Browsish container"
      : progress.stage === "done"
        ? "Session transferred to Browsish"
        : "Encrypted end-to-end · ECDH P-256 + AES-256-GCM";

    if (isActive) {
      if (tickTimer === null) {
        tickTimer = setInterval(renderElapsedAndHints, 1_000);
      }
      if (pollTimer === null && host.handoffId) {
        pollTimer = setInterval(() => void fetchStatus(), FALLBACK_POLL_MS);
      }
    } else {
      stopTimers();
    }

    if (progress.stage === "done" && progress.openUrl && fallbackNavTimer === null) {
      const targetUrl = progress.openUrl;
      fallbackNavTimer = setTimeout(() => {
        fallbackNavTimer = null;
        if (!disposed) host.navigate(targetUrl);
      }, FALLBACK_NAVIGATE_DELAY_MS);
    }
  };

  const fetchStatus = async () => {
    if (!host.handoffId) {
      renderMissingSession("Missing handoff ID. Close this tab and open it from the loopin popup.");
      return;
    }
    try {
      const res = await host.request({
        type: "browsish_handoff_status",
        handoffId: host.handoffId,
      });
      if (disposed) return;
      if (!res.ok) {
        renderMissingSession(res.error);
        return;
      }
      const progress = res.data.browsishHandoff ?? null;
      if (!progress) {
        renderMissingSession(
          "This handoff session was interrupted or expired. Close this tab and click Open in Browsish from the loopin popup.",
        );
        return;
      }
      render(progress);
    } catch (err) {
      if (disposed) return;
      renderMissingSession(err instanceof Error ? err.message : String(err));
    }
  };

  cancelBtn.addEventListener("click", () => {
    if (!host.handoffId) {
      host.close();
      return;
    }
    void host
      .request({ type: "browsish_handoff_cancel", handoffId: host.handoffId })
      .finally(() => host.close());
  });

  closeErrorBtn.addEventListener("click", () => host.close());

  retryBtn.addEventListener("click", () => {
    if (!host.handoffId) return;
    if (fallbackNavTimer !== null) {
      clearTimeout(fallbackNavTimer);
      fallbackNavTimer = null;
    }
    void host
      .request({ type: "browsish_handoff_retry", handoffId: host.handoffId })
      .then((res) => {
        if (disposed) return;
        if (!res.ok) {
          renderMissingSession(res.error);
          return;
        }
        if (res.data.browsishHandoff) render(res.data.browsishHandoff);
      })
      .catch((err: unknown) => {
        if (!disposed) renderMissingSession(err instanceof Error ? err.message : String(err));
      });
  });

  connectBtn.addEventListener("click", () => {
    void host.request({ type: "browsish_auth_start" });
  });

  const unsubscribe = host.onProgress((progress) => {
    if (disposed || !host.handoffId || progress.handoffId !== host.handoffId) return;
    render(progress);
  });

  void fetchStatus();

  return {
    unmount() {
      disposed = true;
      stopTimers();
      if (fallbackNavTimer !== null) {
        clearTimeout(fallbackNavTimer);
        fallbackNavTimer = null;
      }
      unsubscribe();
    },
  };
}
