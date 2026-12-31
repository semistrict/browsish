import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ISP_EGRESS_MODE_AUTO,
  ISP_EGRESS_MODE_DIRECT,
  deriveWireGuardPublicKey,
  generateWireGuardKeypair,
  parseIspEgressPool,
  parseWireGuardConf,
  parseWireGuardCtlStatus,
  provisionIspHubLease,
  releaseIspHubLease,
  resolveIspPeerForContainer,
  selectIspPeerForUser,
  serializePeerForContainer,
  toPublicIspPeer,
  validateIspEgressMode,
  x25519,
} from "@browsish/control-plane/isp_egress";

const PRIV_A = "cGFzc3dvcmQta2V5LTAxMjM0NTY3ODlhYmNkZWZnaGk=";
const PUB_A = "cHVibGljLWtleS0wMTIzNDU2Nzg5YWJjZGVmZ2hpams=";
const PSK_A = "cHJlc2hhcmVkLWtleS0wMTIzNDU2Nzg5YWJjZGVmZ2g=";
const PRIV_B = "cGFzc3dvcmQta2V5LTk4NzY1NDMyMWFiY2RlZmdoaWo=";
const PUB_B = "cHVibGljLWtleS05ODc2NTQzMjFhYmNkZWZnaGlqa2w=";

// 1. Parsing JSON arrays, wrapper objects, single objects, and raw WireGuard .conf
{
  assert.deepEqual(parseIspEgressPool(""), { peers: [], defaultId: null });
  assert.deepEqual(parseIspEgressPool("not json"), { peers: [], defaultId: null });

  const pool = parseIspEgressPool(
    JSON.stringify({
      defaultId: "us-east",
      peers: [
        {
          id: "us-east",
          label: "US East (Verizon ISP)",
          region: "New York, US",
          publicIp: "203.0.113.10",
          privateKey: PRIV_A,
          address: "10.66.0.2/32",
          peerPublicKey: PUB_A,
          presharedKey: PSK_A,
          endpoint: "203.0.113.10:51820",
        },
        {
          id: "eu-west",
          label: "EU West (ISP)",
          region: "Frankfurt, DE",
          publicIp: "198.51.100.20",
          privateKey: PRIV_B,
          addresses: ["10.66.0.3/32", "fd00:66::3/128"],
          peerPublicKey: PUB_B,
          endpoint: "wg-eu.example.net:51820",
          mtu: 1380,
          persistentKeepalive: 20,
        },
        // Duplicate ID is ignored; invalid key is ignored
        {
          id: "us-east",
          privateKey: PRIV_B,
          address: "10.66.0.9/32",
          peerPublicKey: PUB_B,
          endpoint: "198.51.100.9:51820",
        },
        {
          id: "bad-peer",
          privateKey: "too-short",
          address: "10.66.0.10/32",
          peerPublicKey: PUB_B,
          endpoint: "198.51.100.10:51820",
        },
      ],
    }),
  );

  assert.equal(pool.peers.length, 2);
  assert.equal(pool.defaultId, "us-east");
  assert.deepEqual(pool.peers[0].addresses, ["10.66.0.2/32"]);
  assert.equal(pool.peers[0].presharedKey, PSK_A);
  assert.equal(pool.peers[0].mtu, 1280);
  assert.equal(pool.peers[0].persistentKeepalive, 25);
  assert.deepEqual(pool.peers[1].addresses, ["10.66.0.3/32", "fd00:66::3/128"]);
  assert.equal(pool.peers[1].mtu, 1380);
  assert.equal(pool.peers[1].persistentKeepalive, 20);

  // Public view never leaks private or preshared keys.
  const pub = toPublicIspPeer(pool.peers[0]);
  assert.deepEqual(pub, {
    id: "us-east",
    label: "US East (Verizon ISP)",
    region: "New York, US",
    publicIp: "203.0.113.10",
  });
  assert.equal("privateKey" in pub, false);
  assert.equal("presharedKey" in pub, false);

  // Sticky user selection is deterministic, honors explicit peer IDs and "direct" opt-out.
  const first = selectIspPeerForUser(pool, "user-sub-abc", ISP_EGRESS_MODE_AUTO);
  const second = selectIspPeerForUser(pool, "user-sub-abc", ISP_EGRESS_MODE_AUTO);
  assert.ok(first);
  assert.equal(first.id, second?.id);
  assert.equal(selectIspPeerForUser(pool, "user-sub-abc", "eu-west")?.id, "eu-west");
  assert.equal(selectIspPeerForUser(pool, "user-sub-abc", ISP_EGRESS_MODE_DIRECT), null);
}

// 2. Raw WireGuard .conf parsing
{
  const conf = `
# ISP gateway client config
[Interface]
PrivateKey = ${PRIV_A}
Address = 10.66.0.2/32, fd00:66::2/128
MTU = 1360

[Peer]
PublicKey = ${PUB_A}
PresharedKey = ${PSK_A}
Endpoint = 203.0.113.44:51820
AllowedIPs = 0.0.0.0/0, ::/0
PersistentKeepalive = 25
`;
  const peer = parseWireGuardConf(conf);
  assert.ok(peer);
  assert.equal(peer.privateKey, PRIV_A);
  assert.equal(peer.peerPublicKey, PUB_A);
  assert.equal(peer.presharedKey, PSK_A);
  assert.deepEqual(peer.addresses, ["10.66.0.2/32", "fd00:66::2/128"]);
  assert.equal(peer.endpoint, "203.0.113.44:51820");
  assert.equal(peer.mtu, 1360);

  const poolFromConf = parseIspEgressPool(conf);
  assert.equal(poolFromConf.peers.length, 1);
  assert.equal(poolFromConf.peers[0].endpoint, "203.0.113.44:51820");
}

// 3. Mode validation
{
  assert.deepEqual(validateIspEgressMode(undefined), { ok: true, value: "auto" });
  assert.deepEqual(validateIspEgressMode("auto"), { ok: true, value: "auto" });
  assert.deepEqual(validateIspEgressMode("direct"), { ok: true, value: "direct" });
  assert.deepEqual(validateIspEgressMode("us-east-1"), { ok: true, value: "us-east-1" });
  assert.equal(validateIspEgressMode("bad; id").ok, false);
  assert.equal(validateIspEgressMode("-bad").ok, false);
}

// 4. End-to-end browsish-ctl wg-up / wg-status / wg-down tests with mocked ip/wg/wireguard-go
{
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const ctlPath = path.join(__dirname, "container", "browsish-ctl");
  const currentUser = os.userInfo().username;

  function makeWgHarness({ kernelSupported, handshakeTs }) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "browsish-wg-test-"));
    const wgRunDir = path.join(tmp, "run-wg");
    const tsDir = path.join(tmp, "data-ts");
    const tsRunDir = path.join(tmp, "run-ts");
    const binDir = path.join(tmp, "bin");
    fs.mkdirSync(wgRunDir, { recursive: true });
    fs.mkdirSync(tsDir, { recursive: true });
    fs.mkdirSync(tsRunDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const ipStateFile = path.join(tmp, "ip-state.json");
    const wgStateFile = path.join(tmp, "wg-state.json");
    fs.writeFileSync(
      ipStateFile,
      JSON.stringify({ rules: {}, links: {}, routes: [] }),
    );
    fs.writeFileSync(
      wgStateFile,
      JSON.stringify({ kernelSupported, handshakeTs, confSeen: null }),
    );

    const mockIp = path.join(binDir, "ip");
    fs.writeFileSync(
      mockIp,
      `#!${process.execPath}
const fs = require("node:fs");
const ipStateFile = ${JSON.stringify(ipStateFile)};
const wgStateFile = ${JSON.stringify(wgStateFile)};
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(ipStateFile, "utf8"));
const wgState = JSON.parse(fs.readFileSync(wgStateFile, "utf8"));
const fam = args[0] === "-4" || args[0] === "-6" ? args.shift() : "-4";

if (args[0] === "link") {
  const op = args[1];
  const devIdx = args.indexOf("dev");
  const dev = devIdx >= 0 ? args[devIdx + 1] : args[2];
  if (op === "add" && args.includes("wireguard")) {
    if (!wgState.kernelSupported) {
      process.stderr.write("RTNETLINK answers: Operation not supported\\n");
      process.exit(2);
    }
    state.links[dev] = { up: false, type: "wireguard" };
    fs.writeFileSync(ipStateFile, JSON.stringify(state));
    process.exit(0);
  }
  if (op === "del") {
    delete state.links[dev];
    fs.writeFileSync(ipStateFile, JSON.stringify(state));
    process.exit(0);
  }
  if (op === "show") {
    if (state.links[dev]) {
      process.stdout.write("5: " + dev + ": <POINTOPOINT,NOARP,UP>\\n");
      process.exit(0);
    }
    process.exit(1);
  }
  if (op === "set") {
    state.links[dev] ||= { up: false };
    if (args.includes("up")) state.links[dev].up = true;
    fs.writeFileSync(ipStateFile, JSON.stringify(state));
    process.exit(0);
  }
  process.exit(0);
}

if (args[0] === "addr") {
  process.exit(0);
}

if (args[0] === "route") {
  if (args[1] === "replace") {
    state.routes.push(fam + " " + args.slice(1).join(" "));
    fs.writeFileSync(ipStateFile, JSON.stringify(state));
  } else if (args[1] === "flush" && args[2] === "table") {
    const tbl = args[3];
    state.routes = state.routes.filter((r) => !r.includes("table " + tbl));
    fs.writeFileSync(ipStateFile, JSON.stringify(state));
  }
  process.exit(0);
}

if (args[0] === "rule") {
  const op = args[1];
  state.rules[fam] ||= {};
  if (op === "add") {
    const prefIdx = args.indexOf("pref");
    const pref = args[prefIdx + 1];
    state.rules[fam][pref] = args.slice(prefIdx + 2).join(" ");
    fs.writeFileSync(ipStateFile, JSON.stringify(state));
    process.exit(0);
  }
  if (op === "del") {
    const prefIdx = args.indexOf("pref");
    const pref = args[prefIdx + 1];
    if (state.rules[fam][pref]) {
      delete state.rules[fam][pref];
      fs.writeFileSync(ipStateFile, JSON.stringify(state));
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
}
`,
      { mode: 0o755 },
    );

    const mockWgGo = path.join(binDir, "wireguard-go");
    fs.writeFileSync(
      mockWgGo,
      `#!${process.execPath}
const fs = require("node:fs");
const ipStateFile = ${JSON.stringify(ipStateFile)};
const args = process.argv.slice(2).filter((a) => a !== "-f");
const dev = args[0] || "wg0";
const state = JSON.parse(fs.readFileSync(ipStateFile, "utf8"));
state.links[dev] = { up: false, type: "tun" };
fs.writeFileSync(ipStateFile, JSON.stringify(state));
setInterval(() => {}, 1000);
process.on("SIGTERM", () => process.exit(0));
`,
      { mode: 0o755 },
    );

    const mockWg = path.join(binDir, "wg");
    fs.writeFileSync(
      mockWg,
      `#!${process.execPath}
const fs = require("node:fs");
const wgStateFile = ${JSON.stringify(wgStateFile)};
const args = process.argv.slice(2);
const wgState = JSON.parse(fs.readFileSync(wgStateFile, "utf8"));
if (args[0] === "setconf") {
  const confPath = args[2];
  wgState.confSeen = fs.readFileSync(confPath, "utf8");
  fs.writeFileSync(wgStateFile, JSON.stringify(wgState));
  process.exit(0);
}
if (args[0] === "show" && args[2] === "latest-handshakes") {
  process.stdout.write(${JSON.stringify(PUB_A)} + "\\t" + String(wgState.handshakeTs) + "\\n");
  process.exit(0);
}
if (args[0] === "show" && args[2] === "dump") {
  process.stdout.write("priv\\tpub\\t51820\\toff\\n");
  process.stdout.write(${JSON.stringify(PUB_A)} + "\\t(none)\\t203.0.113.10:51820\\t0.0.0.0/0\\t" + String(wgState.handshakeTs) + "\\t1234\\t5678\\t25\\n");
  process.exit(0);
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    const env = {
      ...process.env,
      BROWSISH_WG_RUN_DIR: wgRunDir,
      BROWSISH_TAILSCALE_DIR: tsDir,
      BROWSISH_TAILSCALE_RUN_DIR: tsRunDir,
      BROWSISH_TAILSCALED_BIN: path.join(binDir, "missing-tailscaled"),
      BROWSISH_WG_BIN: mockWg,
      BROWSISH_WG_GO_BIN: mockWgGo,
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
      run(["wg-down"]);
      fs.rmSync(tmp, { recursive: true, force: true });
    };

    return { tmp, wgRunDir, ipStateFile, wgStateFile, run, cleanup };
  }

  const peerPayload = serializePeerForContainer({
    kind: "static",
    id: "us-east",
    label: "US East (ISP)",
    region: "New York, US",
    publicIp: "203.0.113.10",
    privateKey: PRIV_A,
    addresses: ["10.66.0.2/32"],
    peerPublicKey: PUB_A,
    presharedKey: PSK_A,
    endpoint: "203.0.113.10:51820",
    allowedIps: ["0.0.0.0/0", "::/0"],
    mtu: 1280,
    persistentKeepalive: 25,
  });

  // 4a. Native kernel WireGuard path
  {
    const h = makeWgHarness({ kernelSupported: true, handshakeTs: 1797563900 });
    try {
      const up = h.run(["wg-up"], `${peerPayload}\n`);
      assert.equal(up.status, 0, `expected kernel wg-up to succeed, stderr=${up.stderr}`);
      const st = parseWireGuardCtlStatus(up.stdout);
      assert.equal(st.installed, true);
      assert.equal(st.running, true);
      assert.equal(st.backend, "kernel");
      assert.equal(st.chromeRouted, true);
      assert.equal(st.peerId, "us-east");
      assert.equal(st.label, "US East (ISP)");
      assert.equal(st.latestHandshake, 1797563900);
      assert.equal(st.rxBytes, 1234);
      assert.equal(st.txBytes, 5678);

      // Temp config containing PrivateKey must be deleted immediately after wg setconf.
      assert.equal(fs.existsSync(path.join(h.wgRunDir, "wg0.conf")), false);
      const wgState = JSON.parse(fs.readFileSync(h.wgStateFile, "utf8"));
      assert.match(wgState.confSeen, /FwMark = 0xca6c/);
      assert.match(wgState.confSeen, /PersistentKeepalive = 25/);

      const ipState = JSON.parse(fs.readFileSync(h.ipStateFile, "utf8"));
      assert.ok(ipState.rules["-4"]["4989"], "fwmark rule 4989 must be installed for kernel wg");
      assert.ok(ipState.rules["-4"]["4990"], "base non-Chrome rule 4990 must be installed");
      assert.ok(ipState.rules["-4"]["5300"], "Chrome ISP route pref 5300 must be installed");
      assert.ok(
        ipState.routes.some((r) => r.includes("-6 replace unreachable default table 54")),
        "IPv4-only ISP tunnel must block IPv6 leaks in table 54",
      );

      const down = h.run(["wg-down"]);
      assert.equal(down.status, 0);
      const downSt = parseWireGuardCtlStatus(down.stdout);
      assert.equal(downSt.running, false);
      assert.equal(downSt.chromeRouted, false);
    } finally {
      h.cleanup();
    }
  }

  // 4b. Userspace wireguard-go fallback when kernel lacks wireguard module
  {
    const h = makeWgHarness({ kernelSupported: false, handshakeTs: 1797563950 });
    try {
      const up = h.run(["wg-up"], `${peerPayload}\n`);
      assert.equal(up.status, 0, `expected wireguard-go fallback to succeed, stderr=${up.stderr}`);
      const st = parseWireGuardCtlStatus(up.stdout);
      assert.equal(st.running, true);
      assert.equal(st.backend, "userspace");
      assert.equal(st.chromeRouted, true);
      assert.equal(st.peerId, "us-east");

      const wgState = JSON.parse(fs.readFileSync(h.wgStateFile, "utf8"));
      assert.doesNotMatch(wgState.confSeen, /FwMark =/);

      const down = h.run(["wg-down"]);
      assert.equal(down.status, 0);
      assert.equal(parseWireGuardCtlStatus(down.stdout).running, false);
    } finally {
      h.cleanup();
    }
  }

  // 4c. Handshake timeout fails safely without blackholing Chrome
  {
    const h = makeWgHarness({ kernelSupported: false, handshakeTs: 0 });
    try {
      const up = h.run(["wg-up"], `${peerPayload}\n`);
      assert.notEqual(up.status, 0, "handshake timeout must exit non-zero");
      assert.match(up.stderr, /handshake timed out.*keeping direct egress/i);
      const st = parseWireGuardCtlStatus(up.stdout);
      assert.equal(st.running, false);
      assert.equal(st.chromeRouted, false);

      const ipState = JSON.parse(fs.readFileSync(h.ipStateFile, "utf8"));
      assert.equal(ipState.rules["-4"]["5300"], undefined, "pref 5300 must not be left behind on timeout");
    } finally {
      h.cleanup();
    }
  }
}

// 5. RFC 7748 X25519 key derivation verification (official test vector + OpenSSL cross-check)
{
  // RFC 7748 Section 6.1 Alice private key -> Alice public key
  const alicePriv = Buffer.from(
    "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a",
    "hex",
  );
  const expectedAlicePub = Buffer.from(
    "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a",
    "hex",
  );
  const derivedAlicePub = Buffer.from(deriveWireGuardPublicKey(alicePriv.toString("base64")), "base64");
  assert.deepEqual(derivedAlicePub, expectedAlicePub, "RFC 7748 Alice public key vector must match");

  // RFC 7748 Section 5.2 scalar mult vector
  const scalar = Buffer.from(
    "a546e36bf0527c9d3b16154b82465edd62144c0ac1fc5a18506a2244ba449ac4",
    "hex",
  );
  const uCoord = Buffer.from(
    "e6db6867583030db3594c1a424b15f7c726624ec26b3353b10a903a6d0ab1c4c",
    "hex",
  );
  const expectedOut = Buffer.from(
    "c3da55379de9c6908e94ea4df28d084f32eccf03491c71f754b4075577a28552",
    "hex",
  );
  assert.deepEqual(Buffer.from(x25519(scalar, uCoord)), expectedOut);

  // Cross-check generateWireGuardKeypair against Node/OpenSSL X25519 across 5 random keys.
  const pkcs8Prefix = Buffer.from("302e020100300506032b656e04220420", "hex");
  for (let i = 0; i < 5; i++) {
    const kp = generateWireGuardKeypair();
    const rawPriv = Buffer.from(kp.privateKey, "base64");
    const nodePriv = crypto.createPrivateKey({
      key: Buffer.concat([pkcs8Prefix, rawPriv]),
      format: "der",
      type: "pkcs8",
    });
    const spkiPub = crypto.createPublicKey(nodePriv).export({ format: "der", type: "spki" });
    const expectedPubB64 = spkiPub.subarray(spkiPub.length - 32).toString("base64");
    assert.equal(kp.publicKey, expectedPubB64, "generated public key must match OpenSSL X25519");
    assert.equal(deriveWireGuardPublicKey(kp.privateKey), expectedPubB64);
  }
}

// 6. Dynamic WireGuard Hub parsing + live integration against deploy/wg-hub/browsish-wg-hub.py
async function findFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

async function waitForHealthz(url) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/healthz`);
      if (res.ok) return await res.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Hub did not become healthy at ${url}`);
}

{
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const hubScript = path.resolve(__dirname, "..", "wg-hub", "browsish-wg-hub.py");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "browsish-wg-hub-test-"));
  const stateFile = path.join(tmp, "peers.json");
  const wgLogFile = path.join(tmp, "wg-calls.log");
  const mockWgBin = path.join(tmp, "mock-wg");
  fs.writeFileSync(
    mockWgBin,
    `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(wgLogFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.argv[2] === "show") {
  process.stdout.write("");
}
process.exit(0);
`,
    { mode: 0o755 },
  );

  const serverKeys = generateWireGuardKeypair();
  const hubToken = "test-hub-secret-token-987654321";
  const port = await findFreePort();
  const hubUrl = `http://127.0.0.1:${port}`;

  const startHub = () =>
    spawn("python3", [hubScript], {
      env: {
        ...process.env,
        HUB_BIND_HOST: "127.0.0.1",
        HUB_BIND_PORT: String(port),
        HUB_API_TOKEN: hubToken,
        HUB_SERVER_PUBKEY: serverKeys.publicKey,
        HUB_ENDPOINT: "198.51.100.42:51820",
        HUB_PUBLIC_IP: "203.0.113.77",
        HUB_SUBNET: "10.99.0.0/16",
        HUB_WG_BIN: mockWgBin,
        HUB_WG_IFACE: "wg0",
        HUB_STATE_FILE: stateFile,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

  let proc = startHub();
  try {
    const health = await waitForHealthz(hubUrl);
    assert.equal(health.ok, true);
    assert.equal(health.peers, 0);

    // Parse hub entry from ISP_EGRESS_POOL and confirm hubToken never leaks to public view.
    const pool = parseIspEgressPool(
      JSON.stringify([
        {
          id: "us-ny-isp",
          label: "US East · New York (ISP)",
          region: "New York, US",
          publicIp: "203.0.113.77",
          hubUrl,
          hubToken,
          endpoint: "198.51.100.42:51820",
          peerPublicKey: serverKeys.publicKey,
        },
      ]),
    );
    assert.equal(pool.peers.length, 1);
    assert.equal(pool.peers[0].kind, "hub");
    const pubSummary = toPublicIspPeer(pool.peers[0]);
    assert.equal("hubToken" in pubSummary, false);
    assert.equal("hubUrl" in pubSummary, false);

    // Provision two concurrent containers with independent locally generated X25519 keypairs.
    const kp1 = generateWireGuardKeypair();
    const kp2 = generateWireGuardKeypair();
    const peer1 = await resolveIspPeerForContainer(pool.peers[0], {
      clientId: "browser-1",
      getOrCreateKeypair: () => kp1,
    });
    const peer2 = await resolveIspPeerForContainer(pool.peers[0], {
      clientId: "browser-2",
      getOrCreateKeypair: () => kp2,
    });

    assert.equal(peer1.kind, "static");
    assert.equal(peer2.kind, "static");
    assert.equal(peer1.privateKey, kp1.privateKey);
    assert.equal(peer2.privateKey, kp2.privateKey);
    assert.notEqual(peer1.addresses[0], peer2.addresses[0], "concurrent browsers must get distinct /32 IPs");
    assert.equal(peer1.addresses[0], "10.99.0.2/32");
    assert.equal(peer2.addresses[0], "10.99.0.3/32");
    assert.equal(peer1.peerPublicKey, serverKeys.publicKey);
    assert.equal(peer1.endpoint, "198.51.100.42:51820");

    // Re-provisioning browser-1 is idempotent and preserves its /32 IP.
    const peer1Again = await resolveIspPeerForContainer(pool.peers[0], {
      clientId: "browser-1",
      getOrCreateKeypair: () => kp1,
    });
    assert.equal(peer1Again.addresses[0], "10.99.0.2/32");

    // Verify client private keys NEVER appear in hub persisted state.
    const persisted = fs.readFileSync(stateFile, "utf8");
    assert.equal(persisted.includes(kp1.privateKey), false, "privateKey must never reach hub state");
    assert.equal(persisted.includes(kp2.privateKey), false, "privateKey must never reach hub state");
    assert.equal(persisted.includes(kp1.publicKey), true);
    assert.equal(persisted.includes(kp2.publicKey), true);

    // Pinned server key mismatch must reject (MITM guard).
    const badPinnedHub = { ...pool.peers[0], peerPublicKey: PUB_B };
    await assert.rejects(
      provisionIspHubLease(badPinnedHub, {
        clientId: "browser-1",
        privateKey: kp1.privateKey,
        publicKey: kp1.publicKey,
      }),
      /server public key mismatch/i,
    );

    // Bad bearer token gets HTTP 401.
    const badTokenHub = { ...pool.peers[0], hubToken: "wrong-token" };
    await assert.rejects(
      provisionIspHubLease(badTokenHub, {
        clientId: "browser-1",
        privateKey: kp1.privateKey,
        publicKey: kp1.publicKey,
      }),
      /HTTP 401/,
    );

    // Release browser-1 lease; browser-2 stays active.
    await releaseIspHubLease(pool.peers[0], "browser-1");
    const listRes = await fetch(`${hubUrl}/v1/peers`, {
      headers: { Authorization: `Bearer ${hubToken}` },
    });
    assert.equal(listRes.status, 200);
    const listed = await listRes.json();
    assert.equal(listed.peers.length, 1);
    assert.equal(listed.peers[0].clientId, "browser-2");

    // Restart hub and verify browser-2 is automatically reconciled back into wg0 on boot.
    proc.kill("SIGTERM");
    await new Promise((r) => proc.once("exit", r));
    fs.writeFileSync(wgLogFile, "");
    proc = startHub();
    const restartedHealth = await waitForHealthz(hubUrl);
    assert.equal(restartedHealth.peers, 1);
    const wgCallsAfterRestart = fs.readFileSync(wgLogFile, "utf8");
    assert.equal(wgCallsAfterRestart.includes(kp2.publicKey), true, "hub must restore persisted peer to wg0 on startup");
  } finally {
    proc.kill("SIGTERM");
    await new Promise((r) => proc.once("exit", r)).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log("ALL ISP WireGuard egress & Hub tests passed!");
