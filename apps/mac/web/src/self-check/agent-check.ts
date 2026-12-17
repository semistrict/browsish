/**
 * The agent page's part of the app's `--self-check`: drives the real agent core, booted on the
 * real Mac platform, against real tabs.
 *
 * 1. Boot: the core is ready and the page logged no errors.
 * 2. Signed out: `get_state`, and a Bouncer device login whose verification page opens in a new
 *    tab, then is cancelled (completing it needs a human).
 * 3. Signed in against a fake backend: the page's `WebSocket` is replaced by `FakeBackend` and a
 *    stand-in device session is stored. Every tab is shared without being switched on, and
 *    nothing can stop sharing one. Every `TabCommand` type runs through the core's real WebSocket
 *    dispatch (`command:dispatch` → `command:response`) on real tabs: the self-check fixture page,
 *    example.com and github.com (strict CSP).
 *    A second, background tab (a web view that is not on screen and renders no frames) gets a
 *    click, whose ghost-cursor glide must still end, and `browser_done`, whose summary the
 *    overlay must show, with no Stop button.
 *
 * The app runs a self-check with throwaway storage, so none of this touches the user's state.
 */
import { AGENT_VERSION, type Agent, type AgentRequest, type AgentStateSnapshot } from "@loopin/browser-agent";
import type { CommandError, ExtensionToServerMessage, TabCommand, AgentCommandResult } from "@loopin/protocol";
import type { DiagnosticEntry } from "../diagnostics";
import type { HostBridge, HostEvents, JSONValue, TabInfo } from "../host-bridge";
import { assert, Checks, measureImage, nextMatch } from "./checks";
import { FakeBackend } from "./fake-backend";

export interface AgentSelfCheckContext {
  agent: Agent;
  bridge: HostBridge;
  diagnostics: readonly DiagnosticEntry[];
  options: { [key: string]: JSONValue };
}

const BROWSER_PREFIX = "k";

/** A device session as Bouncer would issue it, valid long enough that the core never refreshes it. */
function standInDeviceSession() {
  return {
    kind: "device",
    user: {
      sub: "self-check",
      role: "member",
      roles: ["member"],
      permissions: [],
      appRole: "member",
      isAdmin: false,
      waitlisted: false,
      act: null,
    },
    accessToken: "self-check-access-token",
    refreshToken: "self-check-refresh-token",
    expiresAt: Date.now() + 6 * 3_600_000,
    // Shaped like Bouncer's `bouncer-device-cert+jwt`; the fake backend never verifies it.
    deviceCert: "eyJhbGciOiJNTC1EU0EtNjUifQ.eyJzdWIiOiJzZWxmLWNoZWNrIn0.c2VsZi1jaGVjay1zaWduYXR1cmU",
    deviceId: "dev_self_check",
    deviceCertExp: Math.floor(Date.now() / 1000) + 86_400,
    fingerprint: "5e1f-c4ec-0000-0000-0000",
  };
}

/**
 * Installed in a tab's page world before loopin's runtime arrives: keeps the overlay's closed
 * shadow root reachable so this check can read what the overlay's top bar shows.
 */
const OVERLAY_PROBE = `
  if (!window.__loopinSelfCheckOverlay) {
    const roots = new WeakMap();
    const attachShadow = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init) {
      const root = attachShadow.call(this, init);
      roots.set(this, root);
      return root;
    };
    window.__loopinSelfCheckOverlay = () => {
      const host = document.documentElement.querySelector(":scope > [data-loopin-overlay]");
      const root = host && roots.get(host);
      if (!root) return null;
      return {
        status: root.querySelector(".bar-status")?.textContent ?? null,
        stopButton: Boolean(root.querySelector(".bar-stop")),
      };
    };
  }
  return true;
`;

/** The `[ref=eN]` or `[ref=fMeN]` of the first snapshot line that mentions `role "name"`. */
function refFor(yaml: string, role: string, name: string): string {
  const line = yaml.split("\n").find((l) => l.includes(`${role} "${name}"`));
  const ref = line && /\[ref=((?:f\d+)?e\d+)\]/.exec(line)?.[1];
  if (!ref) throw new Error(`no ref for ${role} "${name}" in snapshot:\n${yaml.slice(0, 2000)}`);
  return ref;
}

type Outcome = { ok: true; result: AgentCommandResult } | { ok: false; error: CommandError };

export async function runAgentSelfCheck({ agent, bridge, diagnostics, options }: AgentSelfCheckContext): Promise<JSONValue> {
  const checks = new Checks();
  const artifacts: Record<string, string> = {};
  const fixtureUrl = typeof options.fixtureUrl === "string" ? options.fixtureUrl : null;

  /** Every `tabs.updated` since the check started, so no load can complete unseen. */
  const updates: Array<HostEvents["tabs.updated"]> = [];
  const updateListeners = new Set<(event: HostEvents["tabs.updated"]) => void>();
  bridge.on("tabs.updated", (event) => {
    updates.push(event);
    for (const listener of [...updateListeners]) listener(event);
  });
  const onUpdate = (listener: (event: HostEvents["tabs.updated"]) => void) => {
    updateListeners.add(listener);
    return () => updateListeners.delete(listener);
  };

  /** Resolves with the tab once a load of it, matching `urlTest`, completes. */
  const loaded = (tabId: number | ((tab: TabInfo) => boolean), what: string) => {
    const matches = (event: HostEvents["tabs.updated"]) =>
      event.changeInfo.status === "complete" &&
      event.tab.url !== "about:blank" &&
      (typeof tabId === "number" ? event.tabId === tabId : tabId(event.tab));
    const seen = updates.find(matches);
    if (seen) return Promise.resolve(seen.tab);
    return nextMatch(onUpdate, (event) => (matches(event) ? event.tab : undefined), what);
  };

  const request = async (req: AgentRequest): Promise<AgentStateSnapshot> => {
    const response = await agent.handleRequest(req);
    if (!response.ok) throw new Error(`${req.type} failed: ${response.error}`);
    return response.data;
  };

  // ---------------------------------------------------------------------------
  // 1. Boot
  // ---------------------------------------------------------------------------
  await checks.run("boot.ready", async () => {
    await agent.ready;
    return { href: location.href, secureContext: window.isSecureContext };
  });
  await checks.run("boot.noErrors", () => {
    assert(diagnostics.length === 0, `agent page logged: ${JSON.stringify(diagnostics)}`);
    return "no errors, unhandled rejections or console.error calls";
  });

  // ---------------------------------------------------------------------------
  // 2. Signed out
  // ---------------------------------------------------------------------------
  const initial = await checks.run("state.signedOut", async () => {
    const state = await request({ type: "get_state" });
    assert(state.e2eeOnly, "fresh storage defaults to encrypted CLI only");
    assert(state.session === null, "fresh storage has no session");
    assert(state.browserName === "Loopin", `browserName ${state.browserName}`);
    assert(state.tabAccess === "permanent", `tabAccess ${state.tabAccess}`);
    assert(state.tabSharing === "everyTab", `tabSharing ${state.tabSharing}`);
    assert(state.attachedTabs.length === 0, "no shared tabs while signed out");
    return {
      browserName: state.browserName,
      tabAccess: state.tabAccess,
      tabSharing: state.tabSharing,
      backendUrl: state.backendUrl,
      bouncerIssuer: state.bouncerIssuer,
      wsStatus: state.wsStatus,
    };
  });

  await checks.run("signIn.deviceLoginOpensVerificationTab", async () => {
    const issuer = initial?.bouncerIssuer ?? "https://bouncer.semistrict.com";
    const opened = loaded((tab) => tab.url.startsWith(issuer), "Bouncer verification tab load");
    const state = await request({ type: "auth_start_device" });
    const pending = state.pendingDeviceLogin;
    assert(pending, "pending device login");
    const tab = await opened;
    const cancelled = await request({ type: "auth_cancel_device" });
    assert(cancelled.pendingDeviceLogin === null, "cancelled");
    return {
      verificationUriComplete: pending.verificationUriComplete,
      userCodeShown: Boolean(pending.userCode),
      openedTab: { tabId: tab.tabId, url: tab.url, title: tab.title, active: tab.active },
      cancelled: true,
    };
  });

  // ---------------------------------------------------------------------------
  // 3. Signed in against the fake backend
  // ---------------------------------------------------------------------------
  const backend = new FakeBackend(BROWSER_PREFIX);
  const connected = await checks.run("fakeBackend.connect", async () => {
    backend.install(window);
    const announced = nextMatch(
      (l: (message: ExtensionToServerMessage) => void) => backend.onMessage(l),
      (m) => (m.type === "peer:announce" ? m : undefined),
      "peer:announce",
    );
    // The server's `connected` message carries the share-ID prefix, which the agent stores.
    const prefixSaved = nextMatch(
      (l: (event: HostEvents["storage.changed"]) => void) => bridge.on("storage.changed", l),
      ({ keys }) => (keys.includes("loopin_browser_prefix") ? true : undefined),
      "browser prefix saved",
    );
    await bridge.call("storage.set", { items: { loopin_bouncer_session: standInDeviceSession() } });
    await request({ type: "get_state" });
    await announced.catch((error: Error) => {
      throw new Error(`${error.message}; agent sent ${backend.invalid.length} invalid message(s): ${backend.invalid.join(" | ")}`);
    });
    await prefixSaved;
    const state = await request({ type: "get_state" });
    assert(state.browserPrefix === BROWSER_PREFIX, `browserPrefix ${state.browserPrefix}`);
    assert(state.wsStatus === "connected", `wsStatus ${state.wsStatus}`);
    // The backend's version ratchet and capability checks (e.g. browser_done) read `v`.
    const reported = new URL(backend.urls[0] ?? "wss://invalid/").searchParams.get("v");
    assert(reported === AGENT_VERSION, `reported v=${reported}, expected ${AGENT_VERSION}`);
    return { wsUrl: backend.urls[0]?.replace(/access_token=[^&]+/, "access_token=…"), wsStatus: state.wsStatus };
  });
  if (!connected || !fixtureUrl) {
    if (!fixtureUrl) checks.results["commands"] = { ok: false, error: "no fixtureUrl option: run via scripts/self-check.mjs" };
    return finish();
  }

  await checks.run("fakeBackend.hostedOptIn", async () => {
    const answer = await backend.dispatch({ type: "browser:command", command: { type: "browser_inventory" } });
    assert(answer.type === "command:error" && answer.error.code === "E2EE_REQUIRED", "hosted inventory blocked");
    assert(!backend.received.some((m) => m.type === "tab:attached" || m.type === "browser:announce"), "no hosted announcements");
    const state = await request({ type: "set_e2ee_only", enabled: false });
    assert(!state.e2eeOnly, "enabled hosted commands for the fake backend");
    return "hosted MCP explicitly enabled";
  });

  /** Resolves once the agent has told the backend that `tabId` is shared. */
  const announced = (tabId: number) => {
    const match = (m: ExtensionToServerMessage) => (m.type === "tab:attached" && m.tab.tabId === tabId ? m.tab : undefined);
    const seen = backend.received.map(match).find(Boolean);
    if (seen) return Promise.resolve(seen);
    return nextMatch((l: (message: ExtensionToServerMessage) => void) => backend.onMessage(l), match, `tab:attached for tab ${tabId}`);
  };

  const open = async (url: string, active: boolean): Promise<TabInfo> => {
    const created = await bridge.call("tabs.create", { url, active });
    return loaded(created.tabId, `load of ${url}`);
  };

  /** Dispatches `command` as the backend would and returns the agent's answer. */
  const dispatch = async (tabId: number, command: TabCommand): Promise<Outcome> => {
    const answer = await backend.dispatch({ type: "command:dispatch", tabId, command });
    return answer.type === "command:response" ? { ok: true, result: answer.result } : { ok: false, error: answer.error };
  };

  const snapshotOf = (outcome: Outcome, what: string) => {
    if (!outcome.ok) throw new Error(`${what}: ${outcome.error.code}: ${outcome.error.message}`);
    if (outcome.result.type !== "snapshot") throw new Error(`${what}: expected a snapshot, got ${JSON.stringify(outcome.result).slice(0, 300)}`);
    return outcome.result;
  };

  /**
   * Runs a command expected to answer with a snapshot containing `expectText`. The command is built
   * inside the check, so a missing ref fails just this check.
   */
  const expectSnapshot = async (
    name: string,
    tabId: number,
    command: () => TabCommand,
    expectText?: string,
    expectUrl?: string,
  ) =>
    checks.run(name, async () => {
      const snap = snapshotOf(await dispatch(tabId, command()), name);
      if (expectText) assert(snap.yaml.includes(expectText), `snapshot contains "${expectText}":\n${snap.yaml.slice(0, 1500)}`);
      if (expectUrl) assert(snap.url.startsWith(expectUrl), `url ${snap.url} starts with ${expectUrl}`);
      return { url: snap.url, title: snap.title, yamlExcerpt: snap.yaml.slice(0, 400) };
    });

  const tabA = await checks.run("tabs.openFixture", async () => {
    const url = new URL("index.html", fixtureUrl).href;
    const answer = await backend.dispatch({ type: "browser:command", command: { type: "browser_open_tab", url } });
    if (answer.type === "command:error") throw new Error(answer.error.message);
    assert(answer.result.type === "tab_opened" && answer.result.activeTabGranted, "new tab is ready");
    return loaded(answer.result.tabId, `load of ${url}`);
  });
  if (!tabA) return finish();
  await checks.run("share.everyTab", async () => {
    // Nobody switches the tab on: it is shared because it is open.
    const attached = await announced(tabA.tabId);
    assert(attached.browserName === "Loopin", `tab:attached names ${attached.browserName}`);
    const state = await request({ type: "get_state" });
    const open = await bridge.call("tabs.list");
    const shared = state.attachedTabs.map((t) => t.tabId);
    assert(open.every((t) => shared.includes(t.tabId)), `open ${open.map((t) => t.tabId)} all in shared ${shared}`);
    return { openTabs: open.map((t) => t.tabId), attachedTabs: shared, announced: attached };
  });
  await checks.run("share.nothingToStop", async () => {
    const detach = await agent.handleRequest({ type: "tab_detach", tabId: tabA.tabId });
    const detachAll = await agent.handleRequest({ type: "tab_detach_all" });
    assert(!detach.ok && !detachAll.ok, `detach requests refused: ${JSON.stringify([detach, detachAll])}`);
    const state = await request({ type: "get_state" });
    assert(state.attachedTabs.some((t) => t.tabId === tabA.tabId), "the tab stays shared");
    return { refused: detach.error };
  });

  // --- Interaction commands on the fixture page ---------------------------------------------
  const first = await checks.run("command.snapshot", async () => {
    const snap = snapshotOf(await dispatch(tabA.tabId, { type: "browser_snapshot" }), "snapshot");
    assert(snap.yaml.includes('button "Press me"'), "fixture content");
    return { url: snap.url, title: snap.title, yaml: snap.yaml };
  });
  const yaml = first?.yaml ?? "";
  const ref = (role: string, name: string) => refFor(yaml, role, name);

  await expectSnapshot("command.click", tabA.tabId, () => ({ type: "browser_click", element: "Press me", ref: ref("button", "Press me") }), "Button was pressed");
  await expectSnapshot("command.hover", tabA.tabId, () => ({ type: "browser_hover", element: "Hover target", ref: ref("button", "Hover target") }), "Target was hovered");
  await expectSnapshot(
    "command.selectOption",
    tabA.tabId,
    () => ({ type: "browser_select_option", element: "Fruit", ref: ref("combobox", "Fruit"), values: ["banana"] }),
    "Chose banana",
  );
  await expectSnapshot("command.type", tabA.tabId, () => ({ type: "browser_type", element: "Notes", ref: ref("textbox", "Notes"), text: "hello from loopin" }), "hello from loopin");
  await expectSnapshot("command.pressKey", tabA.tabId, () => ({ type: "browser_press_key", key: "Enter" }), "Enter key reached the notes field");
  await expectSnapshot(
    "command.drag",
    tabA.tabId,
    () => ({
      type: "browser_drag",
      startElement: "Drag source",
      startRef: ref("button", "Drag source"),
      endElement: "Drop zone",
      endRef: ref("region", "Drop zone"),
    }),
    "Dropped source on the zone",
  );
  await expectSnapshot("command.clickReveal", tabA.tabId, () => ({ type: "browser_click", element: "Reveal later", ref: ref("button", "Reveal later") }));
  await expectSnapshot("command.waitForText", tabA.tabId, () => ({ type: "browser_wait_for", text: "Revealed after a delay" }), "Revealed after a delay");
  await checks.run("command.evaluate", async () => {
    const page = await dispatch(tabA.tabId, { type: "browser_evaluate", function: "() => document.title" });
    const element = await dispatch(tabA.tabId, {
      type: "browser_evaluate",
      function: "(el) => el.textContent",
      element: "Press me",
      ref: ref("button", "Press me"),
    });
    assert(page.ok && page.result.type === "evaluate" && page.result.valueJson === '"loopin self-check"', JSON.stringify(page));
    assert(element.ok && element.result.type === "evaluate" && element.result.valueJson === '"Press me"', JSON.stringify(element));
    return { title: page.result.valueJson, elementText: element.result.valueJson };
  });
  await expectSnapshot(
    "command.typeSubmit",
    tabA.tabId,
    () => ({ type: "browser_type", element: "Search", ref: ref("textbox", "Search"), text: "loopin", submit: true }),
    "Results for loopin",
    new URL("result.html?q=loopin", fixtureUrl).href,
  );

  // --- Navigation ---------------------------------------------------------------------------
  await checks.run("command.navigateCrossOrigin", async () => {
    const outcome = await dispatch(tabA.tabId, { type: "browser_navigate", url: "https://example.com/" });
    const snap = snapshotOf(outcome, "navigate");
    assert(snap.url.startsWith("https://example.com/"), snap.url);
    assert(snap.title === "Example Domain" && snap.yaml.includes("documentation examples"), "example.com content");
    const state = await request({ type: "get_state" });
    const entry = state.attachedTabs.find((t) => t.tabId === tabA.tabId);
    assert(entry?.activeTabGranted === true, "access stays granted");
    assert(!backend.received.some((m) => m.type === "tab:grant_revoked"), "no tab:grant_revoked sent");
    return { resultType: snap.type, url: snap.url, storedUrl: entry.url, grantRevokedSent: false };
  });
  await expectSnapshot("command.navigateBack", tabA.tabId, () => ({ type: "browser_navigate_back" }), "Results for loopin", new URL("result.html", fixtureUrl).href);
  await expectSnapshot("command.navigateForward", tabA.tabId, () => ({ type: "browser_navigate_forward" }), "documentation examples", "https://example.com/");
  await expectSnapshot("command.navigateGitHub", tabA.tabId, () => ({ type: "browser_navigate", url: "https://github.com/" }), undefined, "https://github.com/");
  await checks.run("command.evaluateUnderStrictCSP", async () => {
    const title = await dispatch(tabA.tabId, { type: "browser_evaluate", function: "() => document.title" });
    const links = await dispatch(tabA.tabId, {
      type: "browser_evaluate",
      function: "() => Array.from(document.querySelectorAll('a[href]')).length",
    });
    assert(title.ok && title.result.type === "evaluate" && title.result.valueJson.includes("GitHub"), JSON.stringify(title));
    assert(links.ok && links.result.type === "evaluate" && Number(links.result.valueJson) > 0, JSON.stringify(links));
    return { title: title.result.valueJson, linkCount: Number(links.result.valueJson) };
  });

  // --- Screenshots: the selected tab, then a background tab -------------------------------------
  await checks.run("command.screenshotSelected", async () => {
    const outcome = await dispatch(tabA.tabId, { type: "browser_take_screenshot" });
    assert(outcome.ok && outcome.result.type === "screenshot", JSON.stringify(outcome).slice(0, 300));
    const { mimeType, base64 } = outcome.result;
    artifacts["screenshot-selected.jpg"] = base64;
    const measured = await measureImage(base64, mimeType);
    assert(measured.width > 100 && measured.distinctColors > 3, `non-blank: ${JSON.stringify(measured)}`);
    return { mimeType, ...measured };
  });

  const tabB = await checks.run("tabs.openBackground", async () => {
    const tab = await open(new URL("second.html", fixtureUrl).href, false);
    assert(!tab.active, "opened in the background");
    await bridge.call("tabs.evaluate", { tabId: tab.tabId, body: OVERLAY_PROBE, args: {} });
    await announced(tab.tabId);
    return tab;
  });
  if (tabB) {
    await checks.run("command.screenshotBackground", async () => {
      const outcome = await dispatch(tabB.tabId, { type: "browser_take_screenshot", raw: true });
      assert(outcome.ok && outcome.result.type === "screenshot", JSON.stringify(outcome).slice(0, 300));
      const active = await bridge.call("tabs.active");
      assert(active?.tabId === tabA.tabId, `selection unchanged (active ${active?.tabId})`);
      const { mimeType, base64 } = outcome.result;
      artifacts["screenshot-background.png"] = base64;
      const measured = await measureImage(base64, mimeType);
      assert(measured.width > 100 && measured.distinctColors > 3, `non-blank: ${JSON.stringify(measured)}`);
      return { mimeType, selectedTabUnchanged: true, ...measured };
    });
    const backgroundYaml = await checks.run("command.snapshotBackground", async () => {
      return snapshotOf(await dispatch(tabB.tabId, { type: "browser_snapshot" }), "background snapshot").yaml;
    });
    await checks.run("command.screenshotElementBackground", async () => {
      const outcome = await dispatch(tabB.tabId, {
        type: "browser_take_screenshot",
        element: "Background button",
        ref: refFor(backgroundYaml ?? "", "button", "Background button"),
        raw: true,
      });
      assert(outcome.ok && outcome.result.type === "screenshot", JSON.stringify(outcome).slice(0, 300));
      const button = await bridge.call("tabs.evaluate", {
        tabId: tabB.tabId,
        body: "const r = document.querySelector('button').getBoundingClientRect(); return { width: r.width, height: r.height };",
        args: {},
      });
      assert(button !== null && typeof button === "object" && !Array.isArray(button), `button rect ${JSON.stringify(button)}`);
      const css = { width: Number(button.width), height: Number(button.height) };
      const { mimeType, base64 } = outcome.result;
      artifacts["screenshot-element.png"] = base64;
      const measured = await measureImage(base64, mimeType);
      // The crop is the button at the snapshot's pixel density: its shape, at least its CSS size.
      const aspect = { image: measured.width / measured.height, button: css.width / css.height };
      assert(Math.abs(aspect.image - aspect.button) < 0.15, `aspect ${JSON.stringify(aspect)}`);
      assert(measured.width >= css.width && measured.distinctColors > 1, `crop ${JSON.stringify(measured)}`);
      return { mimeType, button: css, ...measured };
    });
    await expectSnapshot(
      "command.clickInBackgroundTab",
      tabB.tabId,
      () => ({
        type: "browser_click",
        element: "Background button",
        ref: refFor(backgroundYaml ?? "", "button", "Background button"),
      }),
      "Clicked in the background",
    );
    await checks.run("command.done", async () => {
      const outcome = await dispatch(tabB.tabId, { type: "browser_done", message: "Self-check finished" });
      assert(outcome.ok && outcome.result.type === "done", JSON.stringify(outcome));
      const overlay = await bridge.call("tabs.evaluate", {
        tabId: tabB.tabId,
        body: "return window.__loopinSelfCheckOverlay?.() ?? null;",
        args: {},
      });
      assert(
        overlay !== null && typeof overlay === "object" && !Array.isArray(overlay) && overlay.status === "✓ Self-check finished",
        `overlay shows ${JSON.stringify(overlay)}`,
      );
      assert(overlay.stopButton === false, "the overlay has no Stop button");
      return { overlay };
    });
    await expectSnapshot("command.snapshotShowsOverlay", tabB.tabId, () => ({ type: "browser_snapshot" }), "Second tab");
  }

  // --- Nested cross-origin iframes (2-level cross-origin WKWebView subframes) ---------------
  const iframeTab = await checks.run("tabs.openNestedIframes", () =>
    open(new URL("nested-iframes.html", fixtureUrl).href, true),
  );
  if (iframeTab) {
    await checks.run("command.nestedCrossOriginIframes", async () => {
      await announced(iframeTab.tabId);
      const snap = snapshotOf(await dispatch(iframeTab.tabId, { type: "browser_snapshot" }), "iframe snapshot");
      assert(snap.yaml.includes('heading "Embedded Support Portal"'), `mid cross-origin frame in snapshot:\n${snap.yaml}`);
      const clusterRef = refFor(snap.yaml, "textbox", "Cluster");
      const submitRef = refFor(snap.yaml, "button", "Create Case");
      assert(/^f\d+e\d+$/.test(clusterRef) && /^f\d+e\d+$/.test(submitRef), `subframe refs: ${clusterRef}, ${submitRef}`);

      const typed = await dispatch(iframeTab.tabId, {
        type: "browser_type",
        element: "Cluster",
        ref: clusterRef,
        text: "gke-prod",
      });
      assert(typed.ok, JSON.stringify(typed));

      const clicked = await dispatch(iframeTab.tabId, {
        type: "browser_click",
        element: "Create Case",
        ref: submitRef,
      });
      const afterClick = snapshotOf(clicked, "iframe click");
      assert(afterClick.yaml.includes("Submitted gke-prod"), `updated status in nested iframe:\n${afterClick.yaml}`);

      const evalRes = await dispatch(iframeTab.tabId, {
        type: "browser_evaluate",
        element: "Cluster",
        ref: clusterRef,
        function: "(el) => ({ value: el.value, origin: location.origin })",
      });
      assert(
        evalRes.ok &&
          evalRes.result.type === "evaluate" &&
          evalRes.result.valueJson.includes('"gke-prod"') &&
          !evalRes.result.valueJson.includes(new URL(fixtureUrl).origin),
        `nested evaluate in cross-origin frame: ${JSON.stringify(evalRes)}`,
      );
      return { clusterRef, submitRef, evalJson: evalRes.result.valueJson };
    });
  }

  // --- Errors as the agent reports them ----------------------------------------------------------
  await checks.run("command.unknownTab", async () => {
    const outcome = await dispatch(987_654, { type: "browser_snapshot" });
    assert(!outcome.ok && outcome.error.code === "TAB_NOT_FOUND", JSON.stringify(outcome));
    return outcome.error;
  });
  await checks.run("command.evaluateThrows", async () => {
    const outcome = await dispatch(tabA.tabId, { type: "browser_evaluate", function: "() => { throw new Error('boom'); }" });
    assert(!outcome.ok && outcome.error.code === "EVAL_ERROR" && outcome.error.message.includes("boom"), JSON.stringify(outcome));
    return outcome.error;
  });

  await checks.run("fakeBackend.restoreEncryption", async () => {
    const state = await request({ type: "set_e2ee_only", enabled: true });
    assert(state.e2eeOnly, "restored encrypted CLI only");
    return "hosted MCP disabled";
  });

  await checks.run("fakeBackend.protocol", () => {
    assert(backend.invalid.length === 0, `invalid messages: ${backend.invalid.join(" | ")}`);
    const counts: Record<string, number> = {};
    for (const m of backend.received) counts[m.type] = (counts[m.type] ?? 0) + 1;
    return counts;
  });

  return finish();

  async function finish(): Promise<JSONValue> {
    await checks.run("diagnostics.noErrors", () => {
      assert(diagnostics.length === 0, JSON.stringify(diagnostics));
      return "none";
    });
    const state = await request({ type: "get_state" }).catch(() => null);
    return {
      summary: checks.summary(),
      checks: checks.results,
      diagnostics: diagnostics as unknown as JSONValue,
      sharedTabs: state?.attachedTabs.map((t) => ({ tabId: t.tabId, url: t.url ?? null })) ?? [],
      artifacts,
    } as JSONValue;
  }
}
