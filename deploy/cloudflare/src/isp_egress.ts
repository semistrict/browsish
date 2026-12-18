// Built-in WireGuard ISP egress pool parsing, validation, and sticky per-user peer selection.
//
// Operators configure the pool via the optional Worker secret `ISP_EGRESS_POOL` (never committed
// to the repo). Accepted formats:
//   1. JSON array of peers: `[{ id, label, region?, publicIp?, privateKey, address, peerPublicKey, endpoint, ... }]`
//   2. JSON object: `{ peers: [...], defaultId?: "..." }` or a single peer object `{ id?, privateKey, ... }`
//   3. Standard WireGuard `.conf` file (e.g. exported from an ISP VPS or residential WireGuard provider)

export interface IspEgressPeer {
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

function isValidWgKey(v: string): boolean {
  return v.length === 44 && WG_KEY_RE.test(v);
}

function isValidEndpoint(v: string): boolean {
  if (!ENDPOINT_RE.test(v)) return false;
  const colonIdx = v.lastIndexOf(":");
  const port = Number(v.slice(colonIdx + 1));
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function normalizePeer(raw: Record<string, unknown>, index: number): IspEgressPeer | null {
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

  return {
    id,
    label,
    region,
    publicIp,
    privateKey,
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
 * Parse a standard WireGuard INI `.conf` string into a single `IspEgressPeer`.
 */
export function parseWireGuardConf(confText: string, defaults?: { id?: string; label?: string }): IspEgressPeer | null {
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

  return normalizePeer(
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
}

/**
 * Parse `env.ISP_EGRESS_POOL` from JSON (array, `{ peers, defaultId }`, or single peer object)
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
 * Deterministically assign a sticky ISP peer to `userKey` (typically Bouncer `sub`, falling back
 * to `instanceId`). Returns `null` when the pool is empty or the user explicitly chose `"direct"`.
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
 * Serialize a peer into the exact JSON payload consumed by `browsish-ctl wg-up` and `BROWSISH_WG_CONFIG`.
 */
export function serializePeerForContainer(peer: IspEgressPeer): string {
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
