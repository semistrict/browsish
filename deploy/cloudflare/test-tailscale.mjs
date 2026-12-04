import assert from "node:assert/strict";
import {
  parseTailscaleCtlStatus,
  sanitizeTailscaleHostname,
  validateExitNodeTarget,
  validateTailscaleAuthKey,
} from "./src/tailscale.ts";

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
}

console.log("ALL Tailscale helper tests passed!");
