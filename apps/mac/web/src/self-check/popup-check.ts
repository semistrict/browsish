/**
 * The popover's part of the app's `--self-check`, run once signed out (before the agent check) and
 * once signed in (after it). It asks the agent for its state over the popup's own path (popup →
 * Swift `core.request` → agent page), checks what the shared popup rendered for a browser with
 * loopin built in, and tells the app where a `target="_blank"` link is so it can click it like a
 * user. Both that click and Copy close the popover, so the app reopens it for a "copy" phase that
 * reports where the Copy button is.
 */
import type { AgentResponse } from "@loopin/browser-agent/popup";
import type { DiagnosticEntry } from "../diagnostics";
import type { HostBridge, JSONValue } from "../host-bridge";
import { assert, Checks, nextMatch } from "./checks";

export interface PopupSelfCheckContext {
  bridge: HostBridge;
  diagnostics: readonly DiagnosticEntry[];
  options: { [key: string]: JSONValue };
}

/** Wording that only makes sense for the Chrome extension. */
const EXTENSION_WORDING = /extension|chrome|click the loopin icon/i;

const element = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`#${id} missing`);
  return node as T;
};

const isShown = (id: string): boolean => !element(id).classList.contains("hidden");

const centerOf = (node: HTMLElement) => {
  const r = node.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
};

/** Resolves once the popup's DOM satisfies `ready` (it renders after its first `get_state`). */
function rendered(ready: () => boolean, what: string): Promise<void> {
  if (ready()) return Promise.resolve();
  return nextMatch<null, true>(
    (listener) => {
      const observer = new MutationObserver(() => listener(null));
      observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
      return () => observer.disconnect();
    },
    () => (ready() ? true : undefined),
    what,
  ).then(() => undefined);
}

export async function runPopupSelfCheck({ bridge, diagnostics, options }: PopupSelfCheckContext): Promise<JSONValue> {
  const checks = new Checks();
  const phase = options.phase === "signedIn" || options.phase === "copy" ? options.phase : "signedOut";
  const result: Record<string, JSONValue> = { phase };

  const state = await checks.run("popup.getStateViaSwift", async () => {
    const response = (await bridge.call("core.request", { request: { type: "get_state" } })) as unknown as AgentResponse;
    assert(response.ok, `get_state: ${JSON.stringify(response)}`);
    const s = response.data;
    assert(
      s.browserName === "Loopin" && s.tabAccess === "permanent" && s.tabSharing === "everyTab",
      `${s.browserName} ${s.tabAccess} ${s.tabSharing}`,
    );
    return {
      signedIn: s.session !== null,
      e2eeOnly: s.e2eeOnly,
      browserName: s.browserName,
      tabAccess: s.tabAccess,
      tabSharing: s.tabSharing,
      wsStatus: s.wsStatus,
      browserPrefix: s.browserPrefix,
      attachedTabs: s.attachedTabs.map((t) => ({ tabId: t.tabId, url: t.url ?? null, activeTabGranted: t.activeTabGranted })),
      lastError: s.lastError,
    };
  });

  if (phase === "signedOut") {
    await checks.run("popup.rendersSignedOut", async () => {
      assert(state && !state.signedIn, "agent reports signed out");
      await rendered(() => isShown("view-signed-out"), "signed-out view");
      assert(isShown("welcome-state") && !isShown("view-signed-in"), "welcome shown");
      return { heading: document.querySelector(".intro-title")?.textContent ?? null };
    });
  } else if (phase === "copy") {
    await checks.run("popup.copyTarget", async () => {
      await rendered(
        () => isShown("share-row") && element("share-url").textContent !== "Connecting…",
        "a share link to copy",
      );
      const copy = element<HTMLButtonElement>("copy-btn");
      assert(!copy.disabled, "Copy enabled");
      result.copyButton = centerOf(copy);
      result.expectedCopy = element("share-url").textContent;
      return { copyButton: result.copyButton, expectedCopy: result.expectedCopy };
    });
  } else {
    await checks.run("popup.rendersSignedIn", async () => {
      assert(state?.signedIn && state.wsStatus === "connected", JSON.stringify(state));
      await rendered(
        () => isShown("view-signed-in") && isShown("share-row") && element("share-url").textContent !== "Connecting…",
        "signed-in view with a share link",
      );
      const hint = element("current-hint").textContent ?? "";
      assert(
        hint === "Every Loopin tab is shared with your agent, end-to-end encrypted via CLI. Paste the link to point your agent at this one.",
        `hint: ${hint}`,
      );
      assert(state.e2eeOnly, "encrypted CLI only");
      assert(/\/tab\/[a-z0-9]+$/.test(element("share-url").textContent ?? ""), "short tab link");
      assert(element("browser-label").textContent === "Loopin", "footer names Loopin");
      // Every tab is shared: there is no switch to turn this one off, nor a Stop all.
      assert(!isShown("current-switch"), "no switch for this tab");
      assert(!isShown("stop-all-btn"), "no Stop all");
      return {
        currentTitle: element("current-title").textContent,
        currentSub: element("current-sub").textContent,
        shareUrl: element("share-url").textContent,
        hint,
        othersLabel: isShown("others") ? element("others-label").textContent : null,
        connection: element("conn-label").textContent,
      };
    });
    await checks.run("popup.collapsibleSections", async () => {
      const e2ee = element<HTMLDetailsElement>("e2ee-section");
      assert(!e2ee.open, "the encryption section starts collapsed");
      element("e2ee-summary").click();
      await rendered(() => e2ee.open, "the encryption section expanded");
      assert(element("manage-devices-link").getClientRects().length > 0, "its contents show once expanded");
      return { e2eeTag: element("e2ee-summary-tag").textContent };
    });
    await checks.run("popup.clickTargets", () => {
      const link = element<HTMLAnchorElement>("manage-devices-link");
      assert(link.target === "_blank" && link.href.startsWith("https://"), `link ${link.target} ${link.href}`);
      result.blankLink = { ...centerOf(link), href: link.href };
      return { blankLink: result.blankLink };
    });
  }

  await checks.run("popup.noExtensionWording", () => {
    const text = document.body.innerText;
    const match = EXTENSION_WORDING.exec(text);
    assert(!match, `popup says "${match?.[0]}" in: ${text}`);
    return "none";
  });
  await checks.run("popup.noErrors", () => {
    assert(diagnostics.length === 0, JSON.stringify(diagnostics));
    return "none";
  });

  result.contentHeight = Math.ceil(document.body.getBoundingClientRect().height);
  return { ...result, summary: checks.summary(), checks: checks.results, diagnostics: diagnostics as unknown as JSONValue };
}
