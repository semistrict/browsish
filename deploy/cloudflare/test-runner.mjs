import assert from "node:assert/strict";
import test from "node:test";
import { Runner, runnerConfig, selected } from "./src/runner.ts";

const config = { origin: "https://node.example.com", token: "a".repeat(64), instances: ["a"] };
const images = { boot: "tiny", browsish: "full" };

test("placement is opt-in, exact, and never moves the runtime importer", () => {
  assert.equal(selected(runnerConfig(undefined), "a"), false);
  const c = runnerConfig(JSON.stringify(config));
  assert.equal(selected(c, "a"), true);
  assert.equal(selected(c, "ab"), false);
  assert.equal(selected({ ...c, instances: "*" }, "~runtime-importer"), false);
  assert.equal(selected({ ...c, instances: "*" }, "ab"), true);
  for (const origin of ["http://node", "https://user@node", "https://node/path"]) {
    assert.throws(() => runnerConfig(JSON.stringify({ ...config, origin })), /Invalid BROWSISH_RUNNER/);
  }
});

test("boot, recovery, stdin, proxy credentials, sleep and stale replies", async t => {
  let boot = null;
  const create = () => new Runner(config, images, boot, id => { boot = id; });
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url.origin, config.origin);
    assert.equal(init.headers.get("x-runner-key"), config.token);
    assert.equal(init.headers.get("x-runner-id"), boot);
    assert.equal(init.redirect, "manual");
    const op = init.headers.get("x-runner-op");
    sent.push(op);
    if (op === "exec") {
      assert.equal((await new Response(init.body).json()).stdin, "input");
      return Response.json({ exitCode: 1, stdout: "ok", stderr: "" });
    }
    if (op === "4747") {
      assert.equal(url.pathname + url.search, "//other.example/ws?t=x");
      assert.equal(init.headers.get("upgrade"), "websocket");
      assert.equal(init.headers.get("x-browsish-readonly"), "1");
      return new Response(null, {status: 410});
    }
    return new Response(null, { status: 204 });
  });
  const machine = create();
  await assert.rejects(machine.start({ image: "full" }), /published/);
  await machine.start({ image: "tiny" });
  assert.match(boot, /^[0-9a-f]{32}$/);
  const resumed = create();
  await resumed.setInactivityTimeout();
  assert.equal((await resumed.run(["test"], {}, "input")).stdout, "ok");
  await resumed.getTcpPort(4747).fetch("http://container//other.example/ws?t=x", {
    headers: { "x-runner-key": "forged", "x-runner-op": "exec", upgrade: "websocket", "x-browsish-readonly": "1" },
  });
  assert.equal(resumed.running, true);
  await resumed.destroy();
  assert.equal(boot, null);
  assert.deepEqual(sent, ["start", "renew", "exec", "4747", "stop"]);
});

test("an outage preserves placement, confirmed loss frees it", async t => {
  let boot = "a".repeat(32);
  const runner = new Runner(config, images, boot, id => { boot = id; });
  const call = t.mock.method(globalThis, "fetch", async () => new Response(null, {status: 503}));
  await assert.rejects(runner.setInactivityTimeout(), /503/);
  assert.ok(boot);
  call.mock.mockImplementation(async () => new Response(null, {status: 410, headers: {"x-runner-state": "gone"}}));
  await runner.setInactivityTimeout();
  assert.equal(boot, null);
});
