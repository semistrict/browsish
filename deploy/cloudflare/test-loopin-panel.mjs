// `/api/loopin` (packages/control-plane/src/loopin_panel.ts): who may use it, and how the
// built-in Loopin gets its session from the request's Browsish sign-in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BouncerError } from "@bouncer/client";
import { serveLoopinPanel } from "@browsish/control-plane/loopin_panel";

const ORIGIN = "https://browsish.example";
const LOOPIN = "https://loopin.example";
const HOUR_MS = 3_600_000;

/** A browser whose Loopin is `enabled`, with a session running out in `sessionLeftMs`. */
function setup({ enabled = false, sessionLeftMs = null, running = true, exchange, ...deps } = {}) {
  let session = sessionLeftMs === null ? null : { expiresAt: Date.now() + sessionLeftMs };
  const changes = [];
  const exchanges = [];
  return {
    changes,
    exchanges,
    call: (init = {}) =>
      serveLoopinPanel(new Request(`${ORIGIN}/api/loopin`, init), {
        loopinOrigin: LOOPIN,
        isOwner: true,
        origin: ORIGIN,
        bouncer: {
          async exchangeSessionForApp(request, params) {
            exchanges.push(params);
            if (exchange) throw exchange;
            return { accessToken: "delegated", expiresIn: 3600 };
          },
        },
        async callBrowser(change) {
          if (!running) return null;
          if (change) changes.push(change);
          enabled = change?.enabled ?? enabled;
          if (change?.session) session = { expiresAt: change.session.expiresAt };
          return { enabled, state: { session }, tabs: [] };
        },
        ...deps,
      }),
  };
}

const post = (body, origin = ORIGIN) => ({ method: "POST", headers: { origin }, body: JSON.stringify(body) });

test("only the owner may use it, and only where Loopin is delegated to", async () => {
  assert.equal((await setup({ isOwner: false }).call()).status, 404);
  assert.equal((await setup({ loopinOrigin: null }).call()).status, 404);
});

test("another site cannot turn it on", async () => {
  const browser = setup();
  assert.equal((await browser.call(post({ enabled: true }, "https://evil.example"))).status, 403);
  assert.equal((await browser.call({ method: "POST", body: '{"enabled":true}' })).status, 403);
  assert.deepEqual(browser.changes, []);
});

test("a client cannot hand it a session", async () => {
  const browser = setup();
  assert.equal((await browser.call(post({ session: { accessToken: "x", expiresAt: 1 } }))).status, 400);
  await browser.call(post({ enabled: false, session: { accessToken: "x", expiresAt: 1 } }));
  assert.deepEqual(browser.changes, [{ enabled: false }]);
});

test("while off it never exchanges the sign-in", async () => {
  const browser = setup();
  assert.deepEqual(await (await browser.call()).json(), {
    enabled: false,
    state: { session: null },
    tabs: [],
    problem: null,
  });
  assert.deepEqual(browser.exchanges, []);
});

test("turning it on signs it in with the request's own session", async () => {
  const browser = setup();
  const reply = await (await browser.call(post({ enabled: true }))).json();
  assert.equal(reply.enabled, true);
  assert.ok(reply.state.session.expiresAt > Date.now() + 0.9 * HOUR_MS);
  assert.deepEqual(browser.exchanges, [{ resource: LOOPIN }]);
  assert.ok(!JSON.stringify(reply).includes("delegated"));
});

test("a session is renewed only as it runs out", async () => {
  const fresh = setup({ enabled: true, sessionLeftMs: HOUR_MS });
  await fresh.call();
  assert.equal(fresh.exchanges.length, 0);
  const ending = setup({ enabled: true, sessionLeftMs: 5 * 60_000 });
  await ending.call();
  assert.equal(ending.exchanges.length, 1);
});

test("a refused exchange is reported, and leaves Loopin as it was", async () => {
  for (const [err, problem] of [
    [new BouncerError("invalid_target", "not approved", 400), "sign_in_again"],
    [new BouncerError("session_ended", "ended", 401), "sign_in_again"],
    [new BouncerError("impersonating", "acting", 409), "impersonating"],
    [new BouncerError("server_error", "down", 503), "unavailable"],
    [new TypeError("network"), "unavailable"],
  ]) {
    const browser = setup({ enabled: true, exchange: err });
    const res = await browser.call();
    assert.equal(res.status, 200);
    assert.equal((await res.json()).problem, problem);
    assert.deepEqual(browser.changes, []);
  }
});

test("a sleeping browser is left asleep", async () => {
  assert.equal((await setup({ running: false }).call()).status, 409);
});
