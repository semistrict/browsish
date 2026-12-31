import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isTailscaleSessionHealthy,
  needsTailscaleAccountSync,
  parseTailscaleCtlStatus,
  sanitizeTailscaleHostname,
  validateExitNodeTarget,
  validateTailscaleAuthKey,
} from "@browsish/control-plane/tailscale";

// 1. Hostname sanitization
{
  assert.equal(
    sanitizeTailscaleHostname("u-a1b2c3d4e5-browser-1-f0e1d2"),
    "browsish-browser-1",
  );
  assert.equal(sanitizeTailscaleHostname("My_Work.Browser"), "browsish-my-work-browser");
  assert.equal(sanitizeTailscaleHostname("!!!"), "browsish");
}

// 2. Exit node validation
{
  assert.deepEqual(validateExitNodeTarget(""), { ok: true, value: "" });
  assert.deepEqual(validateExitNodeTarget(null), { ok: true, value: "" });
  assert.deepEqual(validateExitNodeTarget("100.64.0.12"), { ok: true, value: "100.64.0.12" });
  assert.deepEqual(validateExitNodeTarget("home-appletv.tail123.ts.net."), {
    ok: true,
    value: "home-appletv.tail123.ts.net",
  });
  assert.equal(validateExitNodeTarget("bad; rm -rf /").ok, false);
  assert.equal(validateExitNodeTarget("-leading-dash").ok, false);
}

// 3. Auth key validation
{
  assert.deepEqual(validateTailscaleAuthKey(""), { ok: true, value: "" });
  assert.deepEqual(validateTailscaleAuthKey("tskey-auth-k123456-abcdef"), {
    ok: true,
    value: "tskey-auth-k123456-abcdef",
  });
  assert.equal(validateTailscaleAuthKey("not-a-tskey").ok, false);
  assert.equal(validateTailscaleAuthKey("tskey-auth-bad\nline").ok, false);
}

// 4. Status parsing (NeedsLogin with AuthURL)
{
  const loginStatus = parseTailscaleCtlStatus(
    JSON.stringify({
      installed: true,
      daemonRunning: true,
      proxyEnabled: false,
      chromeProxied: false,
      status: {
        BackendState: "NeedsLogin",
        AuthURL: "https://login.tailscale.com/a/abc123def456",
      },
    }),
  );
  assert.equal(loginStatus.installed, true);
  assert.equal(loginStatus.backendState, "NeedsLogin");
  assert.equal(loginStatus.authUrl, "https://login.tailscale.com/a/abc123def456");
  assert.deepEqual(loginStatus.exitNodes, []);
}

// 5. Status parsing (Running with exit nodes sorted active -> online -> offline)
{
  const running = parseTailscaleCtlStatus(
    JSON.stringify({
      installed: true,
      daemonRunning: true,
      proxyEnabled: true,
      chromeProxied: true,
      status: {
        BackendState: "Running",
        CurrentTailnet: { Name: "ramon.ts.net" },
        Self: {
          HostName: "browsish-browser-1",
          DNSName: "browsish-browser-1.ramon.ts.net.",
          TailscaleIPs: ["100.80.1.5", "fd7a:115c:a1e0::5"],
        },
        ExitNodeStatus: {
          ID: "node_home",
          Online: true,
        },
        Peer: {
          k1: {
            ID: "node_offline",
            HostName: "office-nas",
            DNSName: "office-nas.ramon.ts.net.",
            TailscaleIPs: ["100.80.1.9"],
            Online: false,
            OS: "linux",
            ExitNodeOption: true,
          },
          k2: {
            ID: "node_regular",
            HostName: "laptop",
            DNSName: "laptop.ramon.ts.net.",
            TailscaleIPs: ["100.80.1.10"],
            Online: true,
            ExitNodeOption: false,
          },
          k3: {
            ID: "node_online",
            HostName: "apple-tv",
            DNSName: "apple-tv.ramon.ts.net.",
            TailscaleIPs: ["100.80.1.20"],
            Online: true,
            OS: "tvOS",
            ExitNodeOption: true,
            Location: { City: "New York", Country: "United States" },
          },
          k4: {
            ID: "node_home",
            HostName: "home-mac",
            DNSName: "home-mac.ramon.ts.net.",
            TailscaleIPs: ["100.80.1.30"],
            Online: true,
            OS: "macOS",
            ExitNode: true,
            ExitNodeOption: true,
          },
        },
      },
    }),
  );

  assert.equal(running.backendState, "Running");
  assert.equal(running.tailnetName, "ramon.ts.net");
  assert.equal(running.self?.hostName, "browsish-browser-1");
  assert.equal(running.activeExitNode?.hostName, "home-mac");
  assert.equal(running.exitNodes.length, 3);
  assert.deepEqual(
    running.exitNodes.map((n) => n.hostName),
    ["home-mac", "apple-tv", "office-nas"],
  );
  assert.equal(running.exitNodes[1].location, "New York, United States");
  assert.equal(running.activeExitNodeOnline, true);
  assert.equal(isTailscaleSessionHealthy(running), true);
  assert.equal(needsTailscaleAccountSync(running, "home-mac"), false);
  assert.equal(needsTailscaleAccountSync(running, ""), true);
}

// 6. Zombie ephemeral node state (BackendState=Running but AuthURL set & no peers)
{
  const zombie = parseTailscaleCtlStatus(
    JSON.stringify({
      installed: true,
      daemonRunning: true,
      proxyEnabled: true,
      chromeProxied: true,
      status: {
        BackendState: "Running",
        AuthURL: "https://login.tailscale.com/a/g27b3e7e2450c1106",
        CurrentTailnet: { Name: "echophase.com" },
        Self: {
          HostName: "browsish-browser-1",
          DNSName: "browsish-browser-1.tail2353d.ts.net.",
          TailscaleIPs: ["100.117.175.118"],
          Online: false,
        },
        ExitNodeStatus: null,
        Peer: null,
      },
    }),
  );
  assert.equal(zombie.self?.online, false);
  assert.equal(isTailscaleSessionHealthy(zombie), false);
  assert.equal(needsTailscaleAccountSync(zombie, "ubu1"), true);
  assert.equal(needsTailscaleAccountSync(zombie, ""), true);
}

// 7. Offline active exit node is unhealthy and triggers resync
{
  const offlineExit = parseTailscaleCtlStatus(
    JSON.stringify({
      installed: true,
      daemonRunning: true,
      proxyEnabled: true,
      chromeProxied: true,
      status: {
        BackendState: "Running",
        Self: {
          HostName: "browsish-browser-1",
          DNSName: "browsish-browser-1.tail2353d.ts.net.",
          TailscaleIPs: ["100.117.175.118"],
          Online: true,
        },
        ExitNodeStatus: {
          ID: "nULd2Dn4J211CNTRL",
          Online: false,
        },
        Peer: {
          k1: {
            ID: "nULd2Dn4J211CNTRL",
            HostName: "ubu1",
            DNSName: "ubu1.tail2353d.ts.net.",
            TailscaleIPs: ["100.73.156.10"],
            Online: false,
            ExitNode: true,
            ExitNodeOption: true,
          },
        },
      },
    }),
  );
  assert.equal(offlineExit.activeExitNodeOnline, false);
  assert.equal(isTailscaleSessionHealthy(offlineExit), false);
  assert.equal(needsTailscaleAccountSync(offlineExit, "ubu1"), true);
}

// 8. End-to-end browsish-ctl tests with mocked tailscaled/tailscale/ip binaries
{
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const ctlPath = path.join(__dirname, "container", "browsish-ctl");
  const currentUser = os.userInfo().username;

  function makeHarness(scenario) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "browsish-ts-test-"));
    const tsDir = path.join(tmp, "data-ts");
    const runDir = path.join(tmp, "run-ts");
    const binDir = path.join(tmp, "bin");
    fs.mkdirSync(tsDir, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const ipStateFile = path.join(tmp, "ip-rules.json");
    const ipLogFile = path.join(tmp, "ip-calls.log");
    const tsCallsFile = path.join(tmp, "ts-calls.log");
    const modeFile = path.join(tmp, "ts-mode.json");
    fs.writeFileSync(ipStateFile, JSON.stringify({ rules: {} }));
    fs.writeFileSync(modeFile, JSON.stringify(scenario));

    // Mock `ip` command that tracks policy rules by pref and logs every operation.
    const mockIp = path.join(binDir, "ip");
    fs.writeFileSync(
      mockIp,
      `#!${process.execPath}
const fs = require("node:fs");
const stateFile = ${JSON.stringify(ipStateFile)};
const logFile = ${JSON.stringify(ipLogFile)};
const args = process.argv.slice(2);
fs.appendFileSync(logFile, args.join(" ") + "\\n");
if (args[0] === "route") process.exit(0);
const fam = args[0] === "-4" || args[0] === "-6" ? args.shift() : "-4";
if (args[0] !== "rule") process.exit(0);
const op = args[1];
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
state.rules[fam] ||= {};
if (op === "add") {
  const prefIdx = args.indexOf("pref");
  const pref = args[prefIdx + 1];
  state.rules[fam][pref] = args.slice(prefIdx + 2).join(" ");
  fs.writeFileSync(stateFile, JSON.stringify(state));
  process.exit(0);
}
if (op === "del") {
  const prefIdx = args.indexOf("pref");
  const pref = args[prefIdx + 1];
  if (state.rules[fam][pref]) {
    delete state.rules[fam][pref];
    fs.writeFileSync(stateFile, JSON.stringify(state));
    process.exit(0);
  }
  process.exit(2);
}
if (op === "show") {
  const prefIdx = args.indexOf("pref");
  const pref = args[prefIdx + 1];
  if (state.rules[fam][pref]) {
    process.stdout.write(pref + ":\\t" + state.rules[fam][pref] + "\\n");
  }
  process.exit(0);
}
`,
      { mode: 0o755 },
    );

    // Mock `tailscaled` that stays alive until SIGTERM and creates the state file if missing.
    const mockTsd = path.join(binDir, "tailscaled");
    fs.writeFileSync(
      mockTsd,
      `#!${process.execPath}
const fs = require("node:fs");
const modeFile = ${JSON.stringify(modeFile)};
let statePath = "";
for (const a of process.argv.slice(2)) {
  if (a.startsWith("--state=")) statePath = a.slice("--state=".length);
}
if (statePath && !fs.existsSync(statePath)) {
  fs.writeFileSync(statePath, "fresh");
  const m = JSON.parse(fs.readFileSync(modeFile, "utf8"));
  m.phase = "fresh_needs_login";
  fs.writeFileSync(modeFile, JSON.stringify(m));
}
setInterval(() => {}, 1000);
process.on("SIGTERM", () => process.exit(0));
`,
      { mode: 0o755 },
    );

    // Mock `tailscale` CLI implementing status/up/set/logout against modeFile.
    const mockTs = path.join(binDir, "tailscale");
    fs.writeFileSync(
      mockTs,
      `#!${process.execPath}
const fs = require("node:fs");
const modeFile = ${JSON.stringify(modeFile)};
const callsFile = ${JSON.stringify(tsCallsFile)};
const args = process.argv.slice(2).filter((a) => !a.startsWith("--socket="));
fs.appendFileSync(callsFile, args.join(" ") + "\\n");
const m = JSON.parse(fs.readFileSync(modeFile, "utf8"));
const cmd = args[0];

if (cmd === "status") {
  if (m.phase === "stale_zombie") {
    process.stdout.write(JSON.stringify({
      BackendState: "Running",
      AuthURL: "https://login.tailscale.com/a/stale123",
      CurrentTailnet: { Name: "echophase.com" },
      Self: { HostName: "browsish-browser-1", DNSName: "browsish-browser-1.tail2353d.ts.net.", TailscaleIPs: ["100.117.175.118"], Online: false },
      ExitNodeStatus: null,
      Peer: null,
    }));
    process.exit(0);
  }
  if (m.phase === "fresh_needs_login") {
    process.stdout.write(JSON.stringify({
      BackendState: "NeedsLogin",
      AuthURL: "",
      Self: null,
      ExitNodeStatus: null,
      Peer: null,
    }));
    process.exit(0);
  }
  const peerOnline = m.peerOnline !== false;
  const active = Boolean(m.activeExit);
  process.stdout.write(JSON.stringify({
    BackendState: "Running",
    AuthURL: "",
    CurrentTailnet: { Name: "echophase.com" },
    Self: { HostName: "browsish-browser-1", DNSName: "browsish-browser-1.tail2353d.ts.net.", TailscaleIPs: ["100.117.175.200"], Online: true },
    ExitNodeStatus: active ? { ID: "nULd2Dn4J211CNTRL", Online: peerOnline } : null,
    Peer: {
      k1: {
        ID: "nULd2Dn4J211CNTRL",
        HostName: "ubu1",
        DNSName: "ubu1.tail2353d.ts.net.",
        TailscaleIPs: ["100.73.156.10"],
        Online: peerOnline,
        OS: "linux",
        ExitNode: active,
        ExitNodeOption: true,
      },
    },
  }));
  process.exit(0);
}

if (cmd === "up") {
  const hasKey = args.some((a) => a.startsWith("--authkey=tskey-"));
  if (!hasKey) {
    process.stderr.write("missing auth key\\n");
    process.exit(1);
  }
  m.phase = "healthy";
  m.activeExit = "";
  fs.writeFileSync(modeFile, JSON.stringify(m));
  process.exit(0);
}

if (cmd === "set") {
  const exitArg = args.find((a) => a.startsWith("--exit-node="));
  if (exitArg !== undefined) {
    const val = exitArg.slice("--exit-node=".length);
    if (m.phase === "stale_zombie" && val && !/^\\d+\\./.test(val)) {
      process.stderr.write("cannot resolve exit node by hostname while Tailscale is starting up; please use its Tailscale IP address instead\\n");
      process.exit(1);
    }
    m.activeExit = val;
    fs.writeFileSync(modeFile, JSON.stringify(m));
  }
  process.exit(0);
}

if (cmd === "logout") {
  m.phase = "fresh_needs_login";
  m.activeExit = "";
  fs.writeFileSync(modeFile, JSON.stringify(m));
  process.exit(0);
}
`,
      { mode: 0o755 },
    );

    const env = {
      ...process.env,
      BROWSISH_TAILSCALE_DIR: tsDir,
      BROWSISH_TAILSCALE_RUN_DIR: runDir,
      BROWSISH_TAILSCALE_BIN: mockTs,
      BROWSISH_TAILSCALED_BIN: mockTsd,
      BROWSISH_IP_BIN: mockIp,
      BROWSISH_NODE_BIN: process.execPath,
      BROWSISH_CHROME_USER: currentUser,
    };

    const run = (ctlArgs, input) =>
      spawnSync(ctlPath, ctlArgs, {
        env,
        input,
        encoding: "utf8",
        // Each mocked ip command launches Node. Busy build hosts can need longer.
        timeout: Number(process.env.BROWSISH_CTL_TEST_TIMEOUT_MS ?? 15_000),
      });

    const cleanup = () => {
      run(["ts-stop-daemon"]);
      fs.rmSync(tmp, { recursive: true, force: true });
    };

    return { tmp, tsDir, ipStateFile, tsCallsFile, modeFile, run, cleanup };
  }

  // 8a. Stale zombie ephemeral state automatically resets, re-auths, resolves ubu1 -> IP, and routes Chrome
  {
    const h = makeHarness({ phase: "stale_zombie", peerOnline: true, activeExit: "" });
    try {
      fs.writeFileSync(path.join(h.tsDir, "tailscaled.state"), "stale-ephemeral");
      fs.writeFileSync(path.join(h.tsDir, "proxy_enabled"), "");
      const res = h.run(["ts-apply", "browsish-browser-1", "ubu1"], "tskey-auth-reusable\n");
      assert.equal(res.status, 0, `expected ts-apply to recover stale state, stderr=${res.stderr}`);
      const parsed = parseTailscaleCtlStatus(res.stdout);
      assert.equal(parsed.chromeProxied, true);
      assert.equal(parsed.activeExitNode?.hostName, "ubu1");
      assert.equal(isTailscaleSessionHealthy(parsed), true);

      const tsCalls = fs.readFileSync(h.tsCallsFile, "utf8");
      assert.match(tsCalls, /up --authkey=tskey-auth-reusable/);
      assert.match(tsCalls, /set --exit-node=100\.73\.156\.10/);

      const ipState = JSON.parse(fs.readFileSync(h.ipStateFile, "utf8"));
      assert.ok(ipState.rules["-4"]["4990"], "base non-Chrome rule 4990 must be installed");
      assert.equal(ipState.rules["-4"]["5150"], undefined, "bypass rule 5150 must be removed once healthy");
    } finally {
      h.cleanup();
    }
  }

  // 8b. Offline exit node fails safely: clears exit node and keeps Chrome bypassed (never blackholed)
  {
    const h = makeHarness({ phase: "healthy", peerOnline: false, activeExit: "" });
    try {
      fs.writeFileSync(path.join(h.tsDir, "tailscaled.state"), "existing");
      const res = h.run(["ts-apply", "browsish-browser-1", "ubu1"], "tskey-auth-reusable\n");
      assert.notEqual(res.status, 0, "offline exit node must return non-zero");
      assert.match(res.stderr, /offline; keeping direct egress/i);
      const parsed = parseTailscaleCtlStatus(res.stdout);
      assert.equal(parsed.chromeProxied, false);
      assert.equal(parsed.activeExitNode, null);

      const ipState = JSON.parse(fs.readFileSync(h.ipStateFile, "utf8"));
      assert.ok(ipState.rules["-4"]["4990"], "base rule 4990 must remain installed");
      assert.ok(ipState.rules["-4"]["5150"], "bypass rule 5150 must remain active to prevent blackhole");
    } finally {
      h.cleanup();
    }
  }

  // 8c. ts-sync-proxy immediately re-enables bypass if a previously routed session becomes a zombie
  {
    const h = makeHarness({ phase: "healthy", peerOnline: true, activeExit: "" });
    try {
      fs.writeFileSync(path.join(h.tsDir, "tailscaled.state"), "existing");
      const okRes = h.run(["ts-apply", "browsish-browser-1", "ubu1"], "tskey-auth-reusable\n");
      assert.equal(okRes.status, 0);
      assert.equal(parseTailscaleCtlStatus(okRes.stdout).chromeProxied, true);

      // Simulate ephemeral session expiring mid-run.
      fs.writeFileSync(
        h.modeFile,
        JSON.stringify({ phase: "stale_zombie", peerOnline: true, activeExit: "" }),
      );
      const syncRes = h.run(["ts-sync-proxy"]);
      assert.equal(syncRes.status, 0);
      assert.equal(parseTailscaleCtlStatus(syncRes.stdout).chromeProxied, false);
      const ipState = JSON.parse(fs.readFileSync(h.ipStateFile, "utf8"));
      assert.ok(ipState.rules["-4"]["5150"], "ts-sync-proxy must bypass Chrome on zombie session");
    } finally {
      h.cleanup();
    }
  }
}

console.log("ALL Tailscale helper tests passed!");
