import assert from "node:assert/strict";
import test from "node:test";
import { Runner, runnerCheck, runnerConfig, selected } from "./src/runner.ts";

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
    if (op === "start") {
      const { env } = await new Response(init.body).json();
      assert.equal(env.BROWSISH_MICROVM, "1");
    }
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

const fleet = { ...config, backend: "hotbed", image: "browsish-boot" };

test("Hotbed viewer requests stay under the normalized guest port path", async t => {
  const id = "a".repeat(32);
  const runner = new Runner(fleet, images, id, () => {});
  const port = runner.getTcpPort(4747);
  const call = t.mock.method(globalThis, "fetch", async url => {
    assert.equal(url.pathname, `/v1/sandboxes/${id}/ports/4747/stop`);
    return new Response(null, { status: 204 });
  });
  await port.fetch("http://container/folder/../stop", { method: "POST" });
  assert.equal((await port.fetch("data:text/plain,invalid")).status, 400);
  const invalid = new Runner(fleet, images, "bad-id", () => {});
  await assert.rejects(invalid.getTcpPort(4747).fetch("http://container/"), /Invalid Hotbed sandbox ID/);
  assert.equal(call.mock.callCount(), 1);
});

test("Hotbed requires an explicit operator image and a known backend", () => {
  assert.deepEqual(runnerConfig(JSON.stringify(fleet)), fleet);
  for (const invalid of [
    { ...config, backend: "hotbed" },
    { ...fleet, image: " " },
    { ...fleet, backend: "direct" },
    { ...fleet, backend: "typo" },
  ]) assert.throws(() => runnerConfig(JSON.stringify(invalid)), /Invalid BROWSISH_RUNNER/);
});

test("Hotbed schedules one VM, restores its lease and routes only the declared ports", async t => {
  let boot = null;
  const create = () => new Runner(fleet, images, boot, id => { boot = id; });
  const env = { BROWSISH_RUNTIME_CELL: "3/abc", CLADEFSD_TOKEN: "42" };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.match(boot, /^[0-9a-f]{32}$/);
    const prefix = `/v1/sandboxes/${boot}/`;
    assert.equal(url.origin, config.origin);
    assert.ok(url.pathname.startsWith(prefix));
    assert.equal(init.headers.get("x-sandbox-key"), config.token);
    for (const name of ["host", "x-runner-key", "x-runner-id", "x-runner-op"]) {
      assert.equal(init.headers.has(name), false);
    }
    assert.equal(init.redirect, "manual");
    const op = url.pathname.slice(prefix.length);
    calls.push(op);
    if (op.startsWith("ports/")) {
      assert.equal(url.search, "?a=1&a=2");
      assert.equal(init.headers.get("upgrade"), "websocket");
      assert.equal(init.headers.get("x-browsish-readonly"), "1");
      return new Response("upstream", { status: 410 });
    }
    assert.equal(init.method, "POST");
    if (op === "stop") {
      assert.equal(init.body, null);
      return new Response(null, { status: 204 });
    }
    assert.equal(init.headers.get("content-type"), "application/json");
    const body = await new Response(init.body).json();
    if (op === "exec") {
      assert.deepEqual(body, { args: ["cmd"], env: { TEST: "1" }, stdin: "in" });
      return Response.json({ stdout: "out", stderr: "err", exitCode: 3 });
    }
    if (op === "create") {
      assert.deepEqual(body, {
        image: fleet.image, vcpus: 2, memoryMiB: 4096, network: "public",
        ports: [4747, 4748, 4749], leaseSeconds: 300, env: { ...env, BROWSISH_MICROVM: "1" }, maintenance: false,
      });
    } else {
      assert.equal(op, "renew");
      assert.deepEqual(body, { leaseSeconds: 300 });
    }
    return Response.json({ id: boot, state: "running", expiresAt: Date.now() + 300000 });
  });
  await create().start({ image: "tiny", env });
  const restored = create();
  assert.equal(restored.backend, "hotbed");
  await restored.setInactivityTimeout();
  assert.deepEqual(await restored.run(["cmd"], { TEST: "1" }, "in"), {
    stdout: "out", stderr: "err", exitCode: 3,
  });
  assert.throws(() => restored.getTcpPort(80));
  for (const port of [4747, 4748, 4749]) {
    await restored.getTcpPort(port).fetch("http://container//example.org/ws?a=1&a=2", {
      headers: {
        "x-sandbox-key": "forged", "x-runner-key": "forged", "x-runner-op": "stop",
        "x-runner-id": "forged", "x-browsish-readonly": "1", upgrade: "websocket",
      },
    });
    assert.ok(restored.running);
  }
  await restored.destroy();
  assert.equal(boot, null);
  assert.deepEqual(calls, ["create", "renew", "exec", "ports/4747//example.org/ws",
    "ports/4748//example.org/ws", "ports/4749//example.org/ws", "stop"]);
});

test("Hotbed refuses stale lease acknowledgements and keeps failed placements addressable", async t => {
  let boot = null;
  const runner = new Runner(fleet, images, null, id => { boot = id; });
  const call = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal((await new Response(init.body).json()).maintenance, true);
    return new Response(null, { status: 503 });
  });
  await assert.rejects(runner.start({ image: "tiny", entrypoint: ["sleep", "infinity"] }), /503/);
  assert.ok(boot);
  const original = boot;
  for (const reply of [{ id: "wrong", expiresAt: Date.now() + 300000 }, { id: boot, expiresAt: 1 }]) {
    call.mock.mockImplementation(async () => Response.json(reply));
    await assert.rejects(runner.setInactivityTimeout(), /invalid sandbox lease/);
    assert.equal(boot, original);
  }
  call.mock.mockImplementation(async () => new Response(null, {
    status: 410, headers: { "x-sandbox-state": "gone" },
  }));
  await runner.setInactivityTimeout();
  assert.equal(boot, null);
});

test("a delayed loss response cannot retire a replacement VM", async t => {
  const first = "a".repeat(32);
  let boot = first;
  const runner = new Runner(fleet, images, boot, id => { boot = id; });
  const old = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async url => {
    if (url.pathname.endsWith("/stop")) return new Response(null, { status: 204 });
    if (url.pathname.endsWith("/create")) {
      return Response.json({ id: boot, state: "running", expiresAt: Date.now() + 300000 });
    }
    return old.promise;
  });

  const pending = runner.getTcpPort(4747).fetch("http://container/api/activity");
  await runner.destroy();
  await runner.start({ image: "tiny" });
  const second = boot;
  assert.notEqual(second, first);
  old.resolve(new Response(null, { status: 410, headers: { "x-sandbox-state": "gone" } }));
  await pending;
  assert.equal(boot, second);
  assert.ok(runner.running);
});

test("runner checks only mint normal links to an explicitly selected disposable profile", async () => {
  const instanceId = "check-" + "a".repeat(24);
  const key = "b".repeat(64);
  const { createHash } = await import("node:crypto");
  const sha256 = createHash("sha256").update(key).digest("hex");
  const parse = (id, instances, automation) => runnerConfig(JSON.stringify({
    ...fleet, instances, check: { instanceId: id, automation },
  }));
  const calls = [];
  const mint = async id => { calls.push(id); return "https://example.com/i/short/"; };
  const run = (c, admin, method = "GET", token = "") => runnerCheck(
    new Request("https://example.com/admin/runner?instanceId=somebody", {
      method, headers: { Authorization: "Bearer " + token },
    }), c, admin, mint,
  );
  for (const id of ["u-0123456789-browser", "~runtime", "check-", null])
    assert.throws(() => parse(id, "*"), /Invalid/);
  assert.throws(() => parse(instanceId, []), /Invalid/);
  assert.throws(() => parse(instanceId, "*", { sha256 }), /Invalid/);
  const check = parse(instanceId, [instanceId], { sha256, expiresAt: Date.now() + 60000 });
  assert.equal((await run(fleet, true)).status, 404);
  assert.equal((await run(check, false, "GET", key)).status, 403);
  assert.equal((await run(check, true, "POST", fleet.token)).status, 403);
  assert.equal((await run(parse(instanceId, "*"), false, "POST", key)).status, 403);
  const expired = parse(instanceId, "*", { sha256, expiresAt: Date.now() - 1 });
  assert.equal((await run(expired, false, "POST", key)).status, 403);
  assert.deepEqual(calls, []);
  const admin = await run(check, true);
  assert.equal(admin.status, 302);
  assert.equal(admin.headers.get("cache-control"), "no-store");
  const operator = await run(check, false, "POST", key);
  assert.equal((await operator.json()).url, admin.headers.get("location"));
  assert.deepEqual(calls, [instanceId, instanceId]);
});

for (const backend of [config, fleet]) {
  test(`${backend.backend ?? "direct"} recovers a lost start acknowledgement without a second VM`, async t => {
    let boot = null;
    const restore = () => new Runner(backend, images, boot, id => { boot = id; });
    const live = new Set();
    let offline = true;
    let starts = 0;
    t.mock.method(globalThis, "fetch", async (url, init) => {
      const id = init.headers.get("x-runner-id") ?? url.pathname.split("/")[3];
      const op = init.headers.get("x-runner-op") ?? url.pathname.split("/")[4];
      assert.equal(id, boot);
      if (op === "start" || op === "create") {
        assert.equal(live.size, 0);
        live.add(id);
        starts++;
      } else {
        assert.ok(live.has(id));
        if (op === "stop") {
          live.delete(id);
          return new Response(null, { status: 204 });
        }
        assert.equal(op, "renew");
      }
      if (offline) return new Response(null, { status: 503 });
      return backend === fleet
        ? Response.json({ id, state: "running", expiresAt: Date.now() + 300000 })
        : new Response(null, { status: 204 });
    });

    const options = { image: images.boot };
    await assert.rejects(restore().start(options), /503/);
    const first = boot;
    await assert.rejects(restore().setInactivityTimeout(), /503/);
    await assert.rejects(restore().start(options), /already has a VM/);
    offline = false;
    await restore().setInactivityTimeout();
    assert.equal(boot, first);
    assert.equal(starts, 1);
    await restore().destroy();
    assert.equal(boot, null);
    await restore().start(options);
    assert.notEqual(boot, first);
    assert.equal(starts, 2);
    await restore().destroy();
    assert.equal(live.size, 0);
    assert.equal(boot, null);
  });
}
