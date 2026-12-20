import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createVmAgentHandler } from "../vm/browsish-vm-agent.mjs";

async function startAgentServer(opts) {
  const handler = createVmAgentHandler(opts);
  const server = http.createServer((req, res) => void handler(req, res));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("browsish-vm-agent enforces Bearer token auth and manages assign/exec/stop lifecycle", async () => {
  const calls = [];
  let running = false;

  const agent = await startAgentServer({
    token: "super-secret-agent-token",
    defaultImage: "us-central1-docker.pkg.dev/demo/browsish/browsish-chrome:v1",
    runCommand: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === "docker" && args[0] === "inspect") {
        return { exitCode: running ? 0 : 1, stdout: running ? "true\n" : "", stderr: "" };
      }
      if (cmd === "docker" && args[0] === "image" && args[1] === "inspect") {
        return { exitCode: 0, stdout: "[]", stderr: "" };
      }
      if (cmd === "docker" && args[0] === "run") {
        running = true;
        return { exitCode: 0, stdout: "cid-12345\n", stderr: "" };
      }
      if (cmd === "docker" && args[0] === "exec") {
        if (args.includes("detach")) {
          return { exitCode: 0, stdout: "4194304\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "ok-exec\n", stderr: "" };
      }
      if (cmd === "docker" && (args[0] === "stop" || args[0] === "rm")) {
        running = false;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });

  try {
    // Rejects missing/wrong token
    const unauth = await fetch(`${agent.baseUrl}/agent/health`);
    assert.equal(unauth.status, 401);

    const authHeaders = {
      Authorization: "Bearer super-secret-agent-token",
      "Content-Type": "application/json",
    };

    // Initial idle health
    const h1 = await (await fetch(`${agent.baseUrl}/agent/health`, { headers: authHeaders })).json();
    assert.equal(h1.ok, true);
    assert.equal(h1.state, "idle");
    assert.equal(h1.instanceId, null);

    // Assign to an instance
    const assignRes = await fetch(`${agent.baseUrl}/agent/assign`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        instanceId: "u-deadbeef00-browser",
        env: { BROWSISH_VOLUME: "cladefs", CLADEFSD_TOKEN: "3" },
      }),
    });
    assert.equal(assignRes.status, 200);
    const assignBody = await assignRes.json();
    assert.equal(assignBody.ok, true);
    assert.equal(assignBody.containerId, "cid-12345");
    const runCall = calls.find((c) => c[0] === "docker" && c[1] === "run");
    assert.ok(runCall, "expected docker run invocation");
    assert.ok(runCall.includes("--dns=8.8.8.8"), "container must use public DNS so iptables metadata block does not break Chrome DNS");
    assert.ok(runCall.includes("--dns=1.1.1.1"));
    assert.ok(runCall.includes("--dns-search=."));

    // Rejects conflicting assignment to another instance
    const conflictRes = await fetch(`${agent.baseUrl}/agent/assign`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ instanceId: "u-other00000-browser" }),
    });
    assert.equal(conflictRes.status, 409);

    // Exec inside container
    const execRes = await fetch(`${agent.baseUrl}/agent/exec`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ cmd: ["/usr/local/bin/browsish-ctl", "ts-status"], env: { FOO: "bar" } }),
    });
    assert.equal(execRes.status, 200);
    const execBody = await execRes.json();
    assert.equal(execBody.exitCode, 0);
    assert.equal(execBody.stdout, "ok-exec\n");

    // Stop quiesces, detaches cladefs volume, parses usedBytes, and resets state to idle
    const stopRes = await fetch(`${agent.baseUrl}/agent/stop`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ quiesce: true, detachVolume: true }),
    });
    assert.equal(stopRes.status, 200);
    const stopBody = await stopRes.json();
    assert.equal(stopBody.ok, true);
    assert.equal(stopBody.usedBytes, 4194304);

    const h2 = await (await fetch(`${agent.baseUrl}/agent/health`, { headers: authHeaders })).json();
    assert.equal(h2.state, "idle");
    assert.equal(h2.instanceId, null);

    // Verify privileged + host network flags were passed to docker run
    const dockerRun = calls.find((c) => c[0] === "docker" && c[1] === "run");
    assert.ok(dockerRun);
    assert.ok(dockerRun.includes("--privileged"));
    assert.ok(dockerRun.includes("--network=host"));
  } finally {
    await agent.close();
  }
});
