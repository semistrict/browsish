// Tailscale status parsing and strict input validation for Browsish Cloudflare Containers.

export interface TailscaleExitNode {
  id: string;
  hostName: string;
  dnsName: string;
  ip: string;
  online: boolean;
  active: boolean;
  os: string | null;
  location: string | null;
}

export interface TailscaleSummary {
  installed: boolean;
  daemonRunning: boolean;
  proxyEnabled: boolean;
  chromeProxied: boolean;
  backendState: string;
  authUrl: string | null;
  tailnetName: string | null;
  self: {
    hostName: string;
    dnsName: string;
    tailscaleIps: string[];
    online: boolean;
  } | null;
  activeExitNodeId: string | null;
  activeExitNodeOnline: boolean | null;
  activeExitNode: TailscaleExitNode | null;
  exitNodes: TailscaleExitNode[];
}

interface RawTailscalePeer {
  ID?: unknown;
  HostName?: unknown;
  DNSName?: unknown;
  TailscaleIPs?: unknown;
  Online?: unknown;
  OS?: unknown;
  ExitNode?: unknown;
  ExitNodeOption?: unknown;
  Location?: {
    City?: unknown;
    Country?: unknown;
    CountryCode?: unknown;
  } | null;
}

interface RawTailscaleStatus {
  BackendState?: unknown;
  AuthURL?: unknown;
  ExitNodeStatus?: {
    ID?: unknown;
    Online?: unknown;
    TailscaleIPs?: unknown;
  } | null;
  CurrentTailnet?: {
    Name?: unknown;
    MagicDNSSuffix?: unknown;
  } | null;
  Self?: {
    HostName?: unknown;
    DNSName?: unknown;
    TailscaleIPs?: unknown;
    Online?: unknown;
  } | null;
  Peer?: Record<string, RawTailscalePeer> | null;
}

interface RawCtlStatus {
  installed?: unknown;
  daemonRunning?: unknown;
  proxyEnabled?: unknown;
  chromeProxied?: unknown;
  status?: RawTailscaleStatus | null;
}

const EXIT_NODE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

export function sanitizeTailscaleHostname(instanceId: string): string {
  const scopedMatch = /^u-[0-9a-f]{10}-(.+)-[0-9a-f]{6}$/.exec(instanceId);
  const raw = scopedMatch ? scopedMatch[1] : instanceId;
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned ? `browsish-${cleaned}` : "browsish";
}

export function validateExitNodeTarget(
  raw: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  if (raw === null || raw === undefined) {
    return { ok: true, value: "" };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "Exit node must be a string" };
  }
  const trimmed = raw.trim().replace(/\.$/, "");
  if (!trimmed) {
    return { ok: true, value: "" };
  }
  if (!EXIT_NODE_RE.test(trimmed)) {
    return {
      ok: false,
      error: "Invalid exit node identifier (use Tailscale IP, MagicDNS name, or node ID)",
    };
  }
  return { ok: true, value: trimmed };
}

export function validateTailscaleAuthKey(
  raw: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  if (raw === null || raw === undefined) {
    return { ok: true, value: "" };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "Auth key must be a string" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: "" };
  }
  if (trimmed.length > 256 || /[\r\n\0\s]/.test(trimmed)) {
    return { ok: false, error: "Invalid Tailscale auth key format" };
  }
  if (!trimmed.startsWith("tskey-")) {
    return { ok: false, error: "Tailscale auth key must start with tskey-" };
  }
  return { ok: true, value: trimmed };
}

function asString(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function asStringArray(v: unknown): string[] {
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string" && x.length > 0)
    : [];
}

function formatLocation(loc: RawTailscalePeer["Location"]): string | null {
  if (!loc || typeof loc !== "object") return null;
  const city = asString(loc.City).trim();
  const country = asString(loc.Country).trim() || asString(loc.CountryCode).trim();
  if (city && country) return `${city}, ${country}`;
  return city || country || null;
}

export function parseTailscaleCtlStatus(rawText: string): TailscaleSummary {
  const empty: TailscaleSummary = {
    installed: false,
    daemonRunning: false,
    proxyEnabled: false,
    chromeProxied: false,
    backendState: "Disconnected",
    authUrl: null,
    tailnetName: null,
    self: null,
    activeExitNodeId: null,
    activeExitNodeOnline: null,
    activeExitNode: null,
    exitNodes: [],
  };

  let parsed: RawCtlStatus;
  try {
    parsed = JSON.parse(rawText) as RawCtlStatus;
  } catch {
    return empty;
  }

  const installed = Boolean(parsed.installed);
  const daemonRunning = Boolean(parsed.daemonRunning);
  const proxyEnabled = Boolean(parsed.proxyEnabled);
  const chromeProxied = Boolean(parsed.chromeProxied);
  const st = parsed.status && typeof parsed.status === "object" ? parsed.status : null;

  if (!st) {
    return {
      ...empty,
      installed,
      daemonRunning,
      proxyEnabled,
      chromeProxied,
      backendState: daemonRunning ? "Starting" : "Disconnected",
    };
  }

  const backendState = asString(st.BackendState) || (daemonRunning ? "NoState" : "Disconnected");
  const rawAuthUrl = asString(st.AuthURL).trim();
  const authUrl = rawAuthUrl.startsWith("https://") ? rawAuthUrl : null;
  const tailnetName =
    asString(st.CurrentTailnet?.Name).trim() ||
    asString(st.CurrentTailnet?.MagicDNSSuffix).trim() ||
    null;

  const self =
    st.Self && typeof st.Self === "object"
      ? {
          hostName: asString(st.Self.HostName),
          dnsName: asString(st.Self.DNSName).replace(/\.$/, ""),
          tailscaleIps: asStringArray(st.Self.TailscaleIPs),
          online: st.Self.Online === undefined ? true : Boolean(st.Self.Online),
        }
      : null;

  const activeExitNodeId = asString(st.ExitNodeStatus?.ID).trim() || null;
  const rawExitNodeOnline =
    typeof st.ExitNodeStatus?.Online === "boolean" ? st.ExitNodeStatus.Online : null;

  const exitNodes: TailscaleExitNode[] = [];
  if (st.Peer && typeof st.Peer === "object") {
    for (const peer of Object.values(st.Peer)) {
      if (!peer || typeof peer !== "object") continue;
      const isOption = Boolean(peer.ExitNodeOption);
      const isActive =
        Boolean(peer.ExitNode) ||
        (activeExitNodeId !== null && asString(peer.ID) === activeExitNodeId);
      if (!isOption && !isActive) continue;
      const ips = asStringArray(peer.TailscaleIPs);
      const ip = ips.find((x) => !x.includes(":")) ?? ips[0] ?? "";
      const dnsName = asString(peer.DNSName).replace(/\.$/, "");
      const hostName = asString(peer.HostName) || dnsName.split(".")[0] || ip || "exit-node";
      exitNodes.push({
        id: asString(peer.ID) || ip || hostName,
        hostName,
        dnsName,
        ip,
        online: Boolean(peer.Online),
        active: isActive,
        os: asString(peer.OS) || null,
        location: formatLocation(peer.Location),
      });
    }
  }

  exitNodes.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.hostName.localeCompare(b.hostName);
  });

  const activeExitNode = exitNodes.find((n) => n.active) ?? null;
  const activeExitNodeOnline =
    rawExitNodeOnline !== null ? rawExitNodeOnline : (activeExitNode?.online ?? null);

  return {
    installed,
    daemonRunning,
    proxyEnabled,
    chromeProxied,
    backendState,
    authUrl,
    tailnetName,
    self,
    activeExitNodeId: activeExitNode?.id ?? activeExitNodeId,
    activeExitNodeOnline,
    activeExitNode,
    exitNodes,
  };
}

/**
 * True when tailscaled is genuinely authenticated, online, and not pointing at an offline exit node.
 * A deleted ephemeral node restarted from persisted state can still report BackendState === "Running"
 * while carrying an AuthURL and zero peers; this catches that zombie state.
 */
export function isTailscaleSessionHealthy(summary: TailscaleSummary): boolean {
  if (summary.backendState !== "Running") return false;
  if (summary.authUrl !== null) return false;
  if (summary.self && summary.self.online === false) return false;
  if (summary.activeExitNodeId !== null && summary.activeExitNodeOnline === false) return false;
  return true;
}

/**
 * True when an account-configured browser container needs a forced `ts-apply` resync to match
 * the user's configured Tailscale auth key and desired exit node.
 */
export function needsTailscaleAccountSync(
  summary: TailscaleSummary,
  desiredExitNode: string,
): boolean {
  if (!isTailscaleSessionHealthy(summary)) return true;
  if (!summary.chromeProxied) return true;
  if (desiredExitNode !== "") {
    if (!summary.activeExitNode || !summary.activeExitNode.online) return true;
  } else if (summary.activeExitNodeId !== null) {
    return true;
  }
  return false;
}
