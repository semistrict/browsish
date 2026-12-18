// Built-in WireGuard ISP egress pool parsing, validation, sticky per-user peer selection,
// RFC 7748 X25519 key generation, and dynamic WireGuard Hub lease provisioning.
//
// Operators configure the pool via the optional Worker secret `ISP_EGRESS_POOL` (never committed
// to the repo). Accepted formats:
//   1. JSON array of static peers and/or dynamic hubs:
//      - Static peer: `{ id, label, region?, publicIp?, privateKey, address, peerPublicKey, endpoint, ... }`
//      - Dynamic hub: `{ id, label, region?, publicIp?, hubUrl, hubToken, endpoint?, peerPublicKey?, ... }`
//   2. JSON object: `{ peers: [...], defaultId?: "..." }` or a single peer/hub object
//   3. Standard WireGuard `.conf` file (e.g. exported from an ISP VPS or residential WireGuard provider)

export interface IspEgressStaticPeer {
  kind: "static";
  id: string;
  label: string;
  region: string | null;
  publicIp: string | null;
  privateKey: string;
  addresses: string[];
  peerPublicKey: string;
  presharedKey: string | null;
  endpoint: string;
  allowedIps: string[];
  mtu: number;
  persistentKeepalive: number;
}

export interface IspEgressHubPeer {
  kind: "hub";
  id: string;
  label: string;
  region: string | null;
  publicIp: string | null;
  hubUrl: string;
  hubToken: string;
  endpoint: string | null;
  peerPublicKey: string | null;
  allowedIps: string[];
  mtu: number;
  persistentKeepalive: number;
}

export type IspEgressPeer = IspEgressStaticPeer | IspEgressHubPeer;

export interface IspEgressPeerPublic {
  id: string;
  label: string;
  region: string | null;
  publicIp: string | null;
}

export interface ParsedIspEgressPool {
  peers: IspEgressPeer[];
  defaultId: string | null;
}

export interface WireGuardKeypair {
  privateKey: string;
  publicKey: string;
}

export interface WireGuardCtlStatus {
  installed: boolean;
  running: boolean;
  backend: "kernel" | "userspace" | null;
  chromeRouted: boolean;
  peerId: string | null;
  label: string | null;
  region: string | null;
  latestHandshake: number | null;
  rxBytes: number;
  txBytes: number;
}

const WG_KEY_RE = /^[A-Za-z0-9+/]{42,44}=*$/;
const PEER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const CIDR_RE = /^[0-9a-fA-F:.]{2,45}\/\d{1,3}$/;
const ENDPOINT_RE = /^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]{1,253}):\d{1,5}$/;

export const ISP_EGRESS_MODE_AUTO = "auto";
export const ISP_EGRESS_MODE_DIRECT = "direct";

const X25519_P = (1n << 255n) - 19n;
const X25519_A24 = 121665n;

function modP(a: bigint): bigint {
  const r = a % X25519_P;
  return r >= 0n ? r : r + X25519_P;
}

function modPowP(base: bigint, exp: bigint): bigint {
  let result = 1n;
  let b = modP(base);
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) result = (result * b) % X25519_P;
    b = (b * b) % X25519_P;
    e >>= 1n;
  }
  return result;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array | null {
  try {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function decodeLittleEndian32(bytes: Uint8Array): bigint {
  let acc = 0n;
  for (let i = 31; i >= 0; i--) {
    acc = (acc << 8n) | BigInt(bytes[i]);
  }
  return acc;
}

function encodeLittleEndian32(v: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let cur = modP(v);
  for (let i = 0; i < 32; i++) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return out;
}

/**
 * RFC 7748 Section 5 X25519 scalar multiplication on raw 32-byte inputs.
 */
export function x25519(scalarBytes: Uint8Array, uBytes: Uint8Array): Uint8Array {
  if (scalarBytes.length !== 32 || uBytes.length !== 32) {
    throw new Error("X25519 inputs must be 32 bytes");
  }
  const kBytes = new Uint8Array(scalarBytes);
  kBytes[0] &= 248;
  kBytes[31] &= 127;
  kBytes[31] |= 64;

  const uCopy = new Uint8Array(uBytes);
  uCopy[31] &= 127;

  const k = decodeLittleEndian32(kBytes);
  const x1 = modP(decodeLittleEndian32(uCopy));
  let x2 = 1n;
  let z2 = 0n;
  let x3 = x1;
  let z3 = 1n;
  let swap = 0n;

  for (let t = 254n; t >= 0n; t--) {
    const kt = (k >> t) & 1n;
    swap ^= kt;
    if (swap === 1n) {
      [x2, x3] = [x3, x2];
      [z2, z3] = [z3, z2];
    }
    swap = kt;

    const A = modP(x2 + z2);
    const AA = modP(A * A);
    const B = modP(x2 - z2);
    const BB = modP(B * B);
    const E = modP(AA - BB);
    const C = modP(x3 + z3);
    const D = modP(x3 - z3);
    const DA = modP(D * A);
    const CB = modP(C * B);
    x3 = modP((DA + CB) * (DA + CB));
    z3 = modP(x1 * modP((DA - CB) * (DA - CB)));
    x2 = modP(AA * BB);
    z2 = modP(E * modP(AA + X25519_A24 * E));
  }

  if (swap === 1n) {
    [x2, x3] = [x3, x2];
    [z2, z3] = [z3, z2];
  }

  return encodeLittleEndian32(modP(x2 * modPowP(z2, X25519_P - 2n)));
}

const X25519_BASEPOINT = (() => {
  const b = new Uint8Array(32);
  b[0] = 9;
  return b;
})();

/**
 * Derive a WireGuard base64 public key from a base64 private key (matches `wg pubkey`).
 */
export function deriveWireGuardPublicKey(privateKeyBase64: string): string {
  const priv = base64ToBytes(privateKeyBase64.trim());
  if (!priv || priv.length !== 32) {
    throw new Error("Invalid WireGuard private key");
  }
  return bytesToBase64(x25519(priv, X25519_BASEPOINT));
}

/**
 * Generate a fresh WireGuard X25519 keypair locally without ever transmitting the private key.
 */
export function generateWireGuardKeypair(): WireGuardKeypair {
  const priv = new Uint8Array(32);
  crypto.getRandomValues(priv);
  priv[0] &= 248;
  priv[31] &= 127;
  priv[31] |= 64;
  const privateKey = bytesToBase64(priv);
  const publicKey = bytesToBase64(x25519(priv, X25519_BASEPOINT));
  return { privateKey, publicKey };
}

function asTrimmedString(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function asStringList(v: unknown): string[] {
  if (typeof v === "string") {
    return v
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (Array.isArray(v)) {
    return v
      .filter((x): x is string => typeof x === "string")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

export function isValidWgKey(v: string): boolean {
  return v.length === 44 && WG_KEY_RE.test(v);
}

function isValidEndpoint(v: string): boolean {
  if (!ENDPOINT_RE.test(v)) return false;
  const colonIdx = v.lastIndexOf(":");
  const port = Number(v.slice(colonIdx + 1));
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function normalizeHubUrl(raw: string): string | null {
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }
  return parsed.toString().replace(/\/+$/, "");
}

function normalizeCommonFields(raw: Record<string, unknown>, index: number) {
  const rawId = asTrimmedString(raw.id);
  const id = rawId && PEER_ID_RE.test(rawId) ? rawId : `isp-${index + 1}`;
  const region = asTrimmedString(raw.region) || null;
  const label = asTrimmedString(raw.label) || region || id;
  const rawPublicIp = asTrimmedString(raw.publicIp ?? raw.public_ip);
  const publicIp = rawPublicIp && /^[0-9a-fA-F:.]{3,64}$/.test(rawPublicIp) ? rawPublicIp : null;

  const allowedRaw = asStringList(raw.allowedIps ?? raw.allowed_ips);
  const allowedIps =
    allowedRaw.length > 0 && allowedRaw.every((c) => CIDR_RE.test(c))
      ? allowedRaw
      : ["0.0.0.0/0", "::/0"];

  const rawMtu = Number(raw.mtu);
  const mtu = Number.isInteger(rawMtu) && rawMtu >= 576 && rawMtu <= 1500 ? rawMtu : 1280;

  const rawKeepalive = Number(raw.persistentKeepalive ?? raw.persistent_keepalive);
  const persistentKeepalive =
    Number.isInteger(rawKeepalive) && rawKeepalive >= 5 && rawKeepalive <= 300
      ? rawKeepalive
      : 25;

  return { id, label, region, publicIp, allowedIps, mtu, persistentKeepalive };
}

function normalizePeer(raw: Record<string, unknown>, index: number): IspEgressPeer | null {
  const hubUrlRaw = asTrimmedString(raw.hubUrl ?? raw.hub_url);
  const hubToken = asTrimmedString(raw.hubToken ?? raw.hub_token);
  if (hubUrlRaw || hubToken) {
    const hubUrl = normalizeHubUrl(hubUrlRaw);
    if (!hubUrl || !hubToken) {
      return null;
    }
    const rawEndpoint = asTrimmedString(raw.endpoint);
    if (rawEndpoint && !isValidEndpoint(rawEndpoint)) {
      return null;
    }
    const rawPeerPub = asTrimmedString(raw.peerPublicKey ?? raw.peer_public_key ?? raw.publicKey ?? raw.public_key);
    if (rawPeerPub && !isValidWgKey(rawPeerPub)) {
      return null;
    }
    const common = normalizeCommonFields(raw, index);
    return {
      kind: "hub",
      ...common,
      hubUrl,
      hubToken,
      endpoint: rawEndpoint || null,
      peerPublicKey: rawPeerPub || null,
    };
  }

  const privateKey = asTrimmedString(raw.privateKey ?? raw.private_key);
  const peerPublicKey = asTrimmedString(raw.peerPublicKey ?? raw.peer_public_key ?? raw.publicKey ?? raw.public_key);
  const endpoint = asTrimmedString(raw.endpoint);
  const addresses = asStringList(raw.addresses ?? raw.address);

  if (!isValidWgKey(privateKey) || !isValidWgKey(peerPublicKey) || !isValidEndpoint(endpoint)) {
    return null;
  }
  if (addresses.length === 0 || !addresses.every((a) => CIDR_RE.test(a))) {
    return null;
  }

  const rawPsk = asTrimmedString(raw.presharedKey ?? raw.preshared_key);
  if (rawPsk && !isValidWgKey(rawPsk)) {
    return null;
  }

  const common = normalizeCommonFields(raw, index);
  return {
    kind: "static",
    ...common,
    privateKey,
    addresses,
    peerPublicKey,
    presharedKey: rawPsk || null,
    endpoint,
  };
}

/**
 * Parse a standard WireGuard INI `.conf` string into a single static `IspEgressStaticPeer`.
 */
export function parseWireGuardConf(
  confText: string,
  defaults?: { id?: string; label?: string },
): IspEgressStaticPeer | null {
  let section = "";
  const iface: Record<string, string> = {};
  const peer: Record<string, string> = {};

  for (const rawLine of confText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const secMatch = /^\[([A-Za-z]+)\]$/.exec(line);
    if (secMatch) {
      section = secMatch[1].toLowerCase();
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim().toLowerCase();
    const val = line.slice(eqIdx + 1).trim();
    if (!val) continue;
    if (section === "interface") {
      iface[key] = iface[key] ? `${iface[key]},${val}` : val;
    } else if (section === "peer") {
      peer[key] = peer[key] ? `${peer[key]},${val}` : val;
    }
  }

  if (!iface.privatekey || !peer.publickey || !peer.endpoint || !iface.address) {
    return null;
  }

  const normalized = normalizePeer(
    {
      id: defaults?.id ?? "isp-default",
      label: defaults?.label ?? "Built-in ISP",
      privateKey: iface.privatekey,
      addresses: iface.address,
      mtu: iface.mtu ? Number(iface.mtu) : undefined,
      peerPublicKey: peer.publickey,
      presharedKey: peer.presharedkey,
      endpoint: peer.endpoint,
      allowedIps: peer.allowedips,
      persistentKeepalive: peer.persistentkeepalive ? Number(peer.persistentkeepalive) : undefined,
    },
    0,
  );
  return normalized && normalized.kind === "static" ? normalized : null;
}

/**
 * Parse `env.ISP_EGRESS_POOL` from JSON (array, `{ peers, defaultId }`, or single peer/hub object)
 * or raw WireGuard `.conf` INI format. Invalid or empty input returns an empty pool.
 */
export function parseIspEgressPool(raw: string | undefined | null): ParsedIspEgressPool {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) {
    return { peers: [], defaultId: null };
  }

  if (/^\[Interface\]/im.test(text)) {
    const single = parseWireGuardConf(text);
    return single ? { peers: [single], defaultId: single.id } : { peers: [], defaultId: null };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { peers: [], defaultId: null };
  }

  let rawList: unknown[] = [];
  let defaultId: string | null = null;
  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.peers)) {
      rawList = obj.peers;
      const d = asTrimmedString(obj.defaultId ?? obj.default_id);
      defaultId = d || null;
    } else {
      rawList = [obj];
    }
  }

  const seen = new Set<string>();
  const peers: IspEgressPeer[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const normalized = normalizePeer(item as Record<string, unknown>, i);
    if (!normalized || seen.has(normalized.id)) continue;
    seen.add(normalized.id);
    peers.push(normalized);
  }

  if (defaultId && !peers.some((p) => p.id === defaultId)) {
    defaultId = null;
  }

  return { peers, defaultId };
}

export function toPublicIspPeer(peer: IspEgressPeer): IspEgressPeerPublic {
  return {
    id: peer.id,
    label: peer.label,
    region: peer.region,
    publicIp: peer.publicIp,
  };
}

/**
 * Validate a user's ISP egress mode selection (`"auto"`, `"direct"`, or a peer ID).
 */
export function validateIspEgressMode(
  raw: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  if (raw === null || raw === undefined) {
    return { ok: true, value: ISP_EGRESS_MODE_AUTO };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "ISP egress mode must be a string" };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === ISP_EGRESS_MODE_AUTO) {
    return { ok: true, value: ISP_EGRESS_MODE_AUTO };
  }
  if (trimmed === ISP_EGRESS_MODE_DIRECT) {
    return { ok: true, value: ISP_EGRESS_MODE_DIRECT };
  }
  if (!PEER_ID_RE.test(trimmed)) {
    return { ok: false, error: "Invalid ISP egress peer identifier" };
  }
  return { ok: true, value: trimmed };
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Deterministically assign a sticky ISP peer/hub to `userKey` (typically Bouncer `sub`, falling
 * back to `instanceId`). Returns `null` when the pool is empty or the user explicitly chose `"direct"`.
 */
export function selectIspPeerForUser(
  pool: ParsedIspEgressPool,
  userKey: string,
  mode?: string | null,
): IspEgressPeer | null {
  if (pool.peers.length === 0) return null;
  const normalizedMode = (mode ?? ISP_EGRESS_MODE_AUTO).trim();
  if (normalizedMode === ISP_EGRESS_MODE_DIRECT) {
    return null;
  }
  if (normalizedMode && normalizedMode !== ISP_EGRESS_MODE_AUTO) {
    const exact = pool.peers.find((p) => p.id === normalizedMode);
    if (exact) return exact;
  }
  if (pool.peers.length === 1) {
    return pool.peers[0];
  }
  const key = userKey.trim();
  if (!key && pool.defaultId) {
    return pool.peers.find((p) => p.id === pool.defaultId) ?? pool.peers[0];
  }
  const idx = fnv1a32(key || "default") % pool.peers.length;
  return pool.peers[idx];
}

/**
 * Provision (or idempotently renew) a unique per-container WireGuard peer on a `browsish-wg-hub`
 * server. Only the client's public key is sent to the hub; the private key stays in the Worker/DO.
 */
export async function provisionIspHubLease(
  hub: IspEgressHubPeer,
  opts: {
    clientId: string;
    privateKey: string;
    publicKey: string;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<IspEgressStaticPeer> {
  const fetchImpl = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 6_000;
  const res = await fetchImpl(`${hub.hubUrl}/v1/peers`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${hub.hubToken}`,
    },
    body: JSON.stringify({
      clientId: opts.clientId,
      publicKey: opts.publicKey,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).trim().slice(0, 200);
    throw new Error(`ISP WireGuard hub '${hub.id}' returned HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
  }
  const body = (await res.json()) as Record<string, unknown>;
  const addresses = asStringList(body.addresses ?? body.address);
  const endpoint = hub.endpoint || asTrimmedString(body.endpoint);
  const returnedPub = asTrimmedString(body.peerPublicKey ?? body.peer_public_key ?? body.publicKey ?? body.public_key);
  if (hub.peerPublicKey && returnedPub && returnedPub !== hub.peerPublicKey) {
    throw new Error(`ISP WireGuard hub '${hub.id}' server public key mismatch`);
  }
  const peerPublicKey = hub.peerPublicKey || returnedPub;
  const rawPsk = asTrimmedString(body.presharedKey ?? body.preshared_key);

  if (!isValidWgKey(opts.privateKey) || !isValidWgKey(peerPublicKey) || !isValidEndpoint(endpoint)) {
    throw new Error(`ISP WireGuard hub '${hub.id}' returned invalid endpoint or server key`);
  }
  if (addresses.length === 0 || !addresses.every((a) => CIDR_RE.test(a))) {
    throw new Error(`ISP WireGuard hub '${hub.id}' returned invalid tunnel address`);
  }
  if (rawPsk && !isValidWgKey(rawPsk)) {
    throw new Error(`ISP WireGuard hub '${hub.id}' returned invalid preshared key`);
  }

  const allowedRaw = asStringList(body.allowedIps ?? body.allowed_ips);
  const allowedIps =
    allowedRaw.length > 0 && allowedRaw.every((c) => CIDR_RE.test(c))
      ? allowedRaw
      : hub.allowedIps;
  const rawMtu = Number(body.mtu);
  const mtu = Number.isInteger(rawMtu) && rawMtu >= 576 && rawMtu <= 1500 ? rawMtu : hub.mtu;
  const rawKeepalive = Number(body.persistentKeepalive ?? body.persistent_keepalive);
  const persistentKeepalive =
    Number.isInteger(rawKeepalive) && rawKeepalive >= 5 && rawKeepalive <= 300
      ? rawKeepalive
      : hub.persistentKeepalive;
  const rawPublicIp = asTrimmedString(body.publicIp ?? body.public_ip);
  const publicIp =
    hub.publicIp || (rawPublicIp && /^[0-9a-fA-F:.]{3,64}$/.test(rawPublicIp) ? rawPublicIp : null);

  return {
    kind: "static",
    id: hub.id,
    label: hub.label,
    region: hub.region,
    publicIp,
    privateKey: opts.privateKey,
    addresses,
    peerPublicKey,
    presharedKey: rawPsk || null,
    endpoint,
    allowedIps,
    mtu,
    persistentKeepalive,
  };
}

/**
 * Best-effort release of a container's lease on a `browsish-wg-hub` server.
 */
export async function releaseIspHubLease(
  hub: IspEgressHubPeer,
  clientId: string,
  opts?: { fetchFn?: typeof fetch; timeoutMs?: number },
): Promise<void> {
  const fetchImpl = opts?.fetchFn ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? 3_000;
  await fetchImpl(`${hub.hubUrl}/v1/peers/${encodeURIComponent(clientId)}`, {
    method: "DELETE",
    headers: {
      Authorization: `Bearer ${hub.hubToken}`,
    },
    signal: AbortSignal.timeout(timeoutMs),
  })
    .then((r) => r.body?.cancel())
    .catch(() => {});
}

/**
 * Resolve either a static peer or a dynamic hub into concrete WireGuard config for a container.
 */
export async function resolveIspPeerForContainer(
  peer: IspEgressPeer,
  opts: {
    clientId: string;
    getOrCreateKeypair: () => WireGuardKeypair;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<IspEgressStaticPeer> {
  if (peer.kind === "static") {
    return peer;
  }
  const kp = opts.getOrCreateKeypair();
  return await provisionIspHubLease(peer, {
    clientId: opts.clientId,
    privateKey: kp.privateKey,
    publicKey: kp.publicKey,
    fetchFn: opts.fetchFn,
    timeoutMs: opts.timeoutMs,
  });
}

/**
 * Serialize a concrete peer into the exact JSON payload consumed by `browsish-ctl wg-up` and `BROWSISH_WG_CONFIG`.
 */
export function serializePeerForContainer(peer: IspEgressStaticPeer): string {
  return JSON.stringify({
    id: peer.id,
    label: peer.label,
    region: peer.region,
    privateKey: peer.privateKey,
    addresses: peer.addresses,
    peerPublicKey: peer.peerPublicKey,
    presharedKey: peer.presharedKey,
    endpoint: peer.endpoint,
    allowedIps: peer.allowedIps,
    mtu: peer.mtu,
    persistentKeepalive: peer.persistentKeepalive,
  });
}

export function parseWireGuardCtlStatus(rawText: string): WireGuardCtlStatus {
  const empty: WireGuardCtlStatus = {
    installed: false,
    running: false,
    backend: null,
    chromeRouted: false,
    peerId: null,
    label: null,
    region: null,
    latestHandshake: null,
    rxBytes: 0,
    txBytes: 0,
  };
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    return empty;
  }
  const backendRaw = asTrimmedString(parsed.backend);
  const backend = backendRaw === "kernel" || backendRaw === "userspace" ? backendRaw : null;
  const latest = Number(parsed.latestHandshake);
  const rx = Number(parsed.rxBytes);
  const tx = Number(parsed.txBytes);
  return {
    installed: Boolean(parsed.installed),
    running: Boolean(parsed.running),
    backend,
    chromeRouted: Boolean(parsed.chromeRouted),
    peerId: asTrimmedString(parsed.peerId) || null,
    label: asTrimmedString(parsed.label) || null,
    region: asTrimmedString(parsed.region) || null,
    latestHandshake: Number.isFinite(latest) && latest > 0 ? latest : null,
    rxBytes: Number.isFinite(rx) && rx >= 0 ? rx : 0,
    txBytes: Number.isFinite(tx) && tx >= 0 ? tx : 0,
  };
}
