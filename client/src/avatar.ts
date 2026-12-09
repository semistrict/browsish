import {
  parseAvatarSpec,
  renderAvatarSvg,
  type AvatarShape,
  type BouncerAvatar,
} from "@bouncer/client/avatar";

export type { BouncerAvatar };

const svgCache = new Map<string, string>();
const MAX_CACHE_ENTRIES = 256;

function fnv1a32(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Fallback procedural SVG avatar for anonymous guests or agents who do not carry a
 * Bouncer `user.avatar` claim.
 */
export function renderFallbackAvatarSvg(
  seed: string,
  accentHex = "#38bdf8",
  size = 32,
): string {
  const h = fnv1a32(seed || "peer");
  const bgPalettes = [
    ["#0ea5e9", "#2563eb"],
    ["#f43f5e", "#db2777"],
    ["#f59e0b", "#ea580c"],
    ["#10b981", "#0d9488"],
    ["#8b5cf6", "#6366f1"],
    ["#ec4899", "#8b5cf6"],
  ];
  const [c1, c2] = bgPalettes[h % bgPalettes.length];
  const faceTint = "#fff7ed";
  const eyeStyle = (h >>> 4) % 3;
  const mouthStyle = (h >>> 7) % 3;
  const earStyle = (h >>> 10) % 3;
  const hasGlasses = ((h >>> 13) & 3) === 0;
  const gradId = `av${(h & 0xffffff).toString(16)}`;
  const safeAccent = /^#[0-9a-f]{6}$/i.test(accentHex) ? accentHex : c1;

  const ears =
    earStyle === 0
      ? `<circle cx="9.5" cy="10.5" r="4.2" fill="${faceTint}"/><circle cx="9.5" cy="10.5" r="2.1" fill="${safeAccent}" opacity="0.45"/><circle cx="22.5" cy="10.5" r="4.2" fill="${faceTint}"/><circle cx="22.5" cy="10.5" r="2.1" fill="${safeAccent}" opacity="0.45"/>`
      : earStyle === 1
        ? `<polygon points="7,14 9,6 15,10" fill="${faceTint}"/><polygon points="25,14 23,6 17,10" fill="${faceTint}"/>`
        : `<path d="M16 9 Q16 5 19.5 5.2" stroke="${faceTint}" stroke-width="1.8" stroke-linecap="round" fill="none"/><circle cx="20" cy="5.5" r="2" fill="${faceTint}"/>`;

  const eyes =
    eyeStyle === 0
      ? `<circle cx="12.5" cy="16.2" r="1.7" fill="#1e293b"/><circle cx="19.5" cy="16.2" r="1.7" fill="#1e293b"/><circle cx="13" cy="15.6" r="0.55" fill="#fff"/><circle cx="20" cy="15.6" r="0.55" fill="#fff"/>`
      : eyeStyle === 1
        ? `<path d="M10.7 16.5 Q12.5 14.4 14.3 16.5" stroke="#1e293b" stroke-width="1.6" stroke-linecap="round" fill="none"/><path d="M17.7 16.5 Q19.5 14.4 21.3 16.5" stroke="#1e293b" stroke-width="1.6" stroke-linecap="round" fill="none"/>`
        : `<circle cx="12.5" cy="16.2" r="1.7" fill="#1e293b"/><circle cx="13" cy="15.6" r="0.55" fill="#fff"/><path d="M17.8 16.3 Q19.5 14.7 21.2 16.3" stroke="#1e293b" stroke-width="1.6" stroke-linecap="round" fill="none"/>`;

  const mouth =
    mouthStyle === 0
      ? `<path d="M13.5 20.2 Q16 22.6 18.5 20.2" stroke="#1e293b" stroke-width="1.5" stroke-linecap="round" fill="none"/>`
      : mouthStyle === 1
        ? `<path d="M13 20 Q14.5 21.8 16 20.3 Q17.5 21.8 19 20" stroke="#1e293b" stroke-width="1.4" stroke-linecap="round" fill="none"/>`
        : `<path d="M13.6 19.8 Q16 23.2 18.4 19.8 Z" fill="#fb7185" stroke="#1e293b" stroke-width="1.1" stroke-linejoin="round"/>`;

  const glasses = hasGlasses
    ? `<rect x="9.6" y="13.8" width="5.6" height="4.6" rx="2" fill="none" stroke="#1e293b" stroke-width="1.15"/><rect x="16.8" y="13.8" width="5.6" height="4.6" rx="2" fill="none" stroke="#1e293b" stroke-width="1.15"/><line x1="15.2" y1="16" x2="16.8" y2="16" stroke="#1e293b" stroke-width="1.15"/>`
    : "";

  const px = Math.max(12, Math.round(size));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="${px}" height="${px}" aria-hidden="true"><defs><linearGradient id="${gradId}" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/></linearGradient></defs><rect width="32" height="32" rx="16" fill="url(#${gradId})"/>${ears}<circle cx="16" cy="17.5" r="9.2" fill="${faceTint}"/><circle cx="10.4" cy="19.2" r="1.7" fill="#fda4af" opacity="0.55"/><circle cx="21.6" cy="19.2" r="1.7" fill="#fda4af" opacity="0.55"/>${eyes}${glasses}${mouth}</svg>`;
}

/**
 * Renders a peer's Bouncer procedural avatar synchronously via `@bouncer/client/avatar`
 * when present, falling back cleanly to the local deterministic avatar for guests/agents.
 */
export function renderPeerAvatarSvg(
  avatar: unknown,
  fallbackSeed: string,
  fallbackAccentHex = "#38bdf8",
  size = 32,
  options?: { title?: string; shapeOverride?: AvatarShape },
): string {
  const spec = parseAvatarSpec(avatar);
  if (!spec) {
    return renderFallbackAvatarSvg(fallbackSeed, fallbackAccentHex, size);
  }
  const effectiveSpec = options?.shapeOverride
    ? { ...spec, shape: options.shapeOverride }
    : spec;
  const px = Math.max(12, Math.round(size));
  const title = options?.title?.trim() || undefined;
  const cacheKey = `${effectiveSpec.style}|${effectiveSpec.shape}|${effectiveSpec.palette.join(",")}|${effectiveSpec.seed}|${px}|${title ?? ""}`;
  const cached = svgCache.get(cacheKey);
  if (cached) return cached;

  const svg = renderAvatarSvg(effectiveSpec, { size: px, ...(title ? { title } : {}) });
  if (svgCache.size >= MAX_CACHE_ENTRIES) {
    svgCache.clear();
  }
  svgCache.set(cacheKey, svg);
  return svg;
}

/** Returns true if `value` is a valid Bouncer avatar spec. */
export function hasBouncerAvatar(value: unknown): boolean {
  return parseAvatarSpec(value) !== null;
}
