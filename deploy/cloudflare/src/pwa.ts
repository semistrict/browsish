// Dynamic per-JWT iOS Home Screen PWA assets (manifest, caching Service Worker,
// and crisp PNG app icons) served directly at the Cloudflare Worker edge.

/** `startUrl` is where a Home Screen launch opens: the link page, with the app's own device grant. */
export function renderManifest(basePath: string, instanceId: string, startUrl: string): string {
  const shortLabel =
    instanceId.length <= 12 ? `Browsish ${instanceId}` : "Browsish";
  return JSON.stringify(
    {
      id: basePath,
      name: `Browsish — ${instanceId}`,
      short_name: shortLabel,
      description: "Cloud Chromium browser streamed in crisp vectors",
      start_url: startUrl,
      scope: basePath,
      display: "standalone",
      orientation: "any",
      background_color: "#070b14",
      theme_color: "#080d18",
      icons: [
        {
          src: `${basePath}icon-192.png`,
          sizes: "192x192",
          type: "image/png",
          purpose: "any maskable",
        },
        {
          src: `${basePath}icon-512.png`,
          sizes: "512x512",
          type: "image/png",
          purpose: "any maskable",
        },
      ],
    },
    null,
    2,
  );
}

export function renderServiceWorker(basePath: string): string {
  const safeBase = JSON.stringify(basePath);
  return `// Browsish scoped PWA Service Worker (${basePath})
const BASE_PATH = ${safeBase};
const ASSET_CACHE = "browsish-assets-v1";

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k.startsWith("browsish-assets-") && k !== ASSET_CACHE)
          .map((k) => caches.delete(k)),
      ),
    ).then(() => self.clients.claim()),
  );
});

// Cache-first for immutable hashed client assets (including ~7 MB canvaskit.wasm)
// so cold launches from iOS Home Screen start instantly.
self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(BASE_PATH + "assets/")) return;

  event.respondWith(
    caches.open(ASSET_CACHE).then(async (cache) => {
      const cached = await cache.match(req);
      if (cached) return cached;
      const fresh = await fetch(req);
      if (fresh.ok) {
        cache.put(req, fresh.clone()).catch(() => {});
      }
      return fresh;
    }),
  );
});

// Forward Web Push notifications from the Browsish Durable Object to iOS/device lock screen.
self.addEventListener("push", (event) => {
  let data = { title: "Browsish", body: "New notification", id: "", origin: "", url: BASE_PATH };
  if (event.data) {
    try {
      const parsed = event.data.json();
      data = { ...data, ...parsed };
    } catch {
      data.body = event.data.text();
    }
  }
  event.waitUntil(
    self.registration.showNotification(data.title || "Browsish", {
      body: data.body || "",
      icon: BASE_PATH + "icon-192.png",
      badge: BASE_PATH + "icon-192.png",
      tag: data.id || undefined,
      data: {
        url: data.url || BASE_PATH,
        notificationId: data.id || "",
      },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const notifData = event.notification.data || {};
  const targetUrl = notifData.url || BASE_PATH;
  const notifId = notifData.notificationId || "";

  event.waitUntil(
    (async () => {
      if (notifId) {
        fetch(BASE_PATH + "api/notifications/" + encodeURIComponent(notifId) + "/click", {
          method: "POST",
        }).catch(() => {});
      }
      const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of list) {
        if (client.url.startsWith(self.location.origin + BASE_PATH) && "focus" in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })(),
  );
});
`;
}

// Pure-TS crisp PNG icon generator (uses native CompressionStream("deflate") in Workers).
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

const ICON_CACHE = new Map<number, Uint8Array>();

export async function renderAppIconPng(size: number): Promise<Uint8Array> {
  const clamped = size === 180 || size === 192 || size === 512 ? size : 192;
  const cached = ICON_CACHE.get(clamped);
  if (cached) return cached;

  // Render a crisp dark-slate rounded tile with a glowing cyan globe/B ring.
  const stride = clamped * 4 + 1;
  const raw = new Uint8Array(stride * clamped);
  const cx = clamped * 0.5;
  const cy = clamped * 0.5;
  const outerR = clamped * 0.34;
  const innerR = clamped * 0.21;
  const ringMid = clamped * 0.275;

  for (let y = 0; y < clamped; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // filter type None
    for (let x = 0; x < clamped; x++) {
      const px = rowOff + 1 + x * 4;
      // Subtle vertical navy gradient background (#0a1326 -> #050914)
      const t = y / clamped;
      let r = Math.round(12 - 6 * t);
      let g = Math.round(22 - 12 * t);
      let b = Math.round(44 - 22 * t);

      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);

      // Soft cyan aura
      if (dist < clamped * 0.44) {
        const glow = Math.max(0, 1 - dist / (clamped * 0.44)) * 0.25;
        r = Math.min(255, Math.round(r + 56 * glow));
        g = Math.min(255, Math.round(g + 189 * glow));
        b = Math.min(255, Math.round(b + 248 * glow));
      }

      // Main crisp cyan ring + stylized vector cursor slash
      const ringDist = Math.abs(dist - ringMid);
      const halfStroke = (outerR - innerR) * 0.5;
      const inRing = ringDist <= halfStroke;
      const inBar =
        Math.abs(dx) <= clamped * 0.24 && Math.abs(dy) <= clamped * 0.032 && dist <= outerR;
      const inVert =
        Math.abs(dx) <= clamped * 0.032 && Math.abs(dy) <= clamped * 0.24 && dist <= outerR;

      if (inRing || inBar || inVert) {
        // Sky-400 (#38bdf8) -> Sky-300 (#7dd3fc) diagonal gradient
        const gt = Math.min(1, Math.max(0, (x + y) / (clamped * 2)));
        r = Math.round(56 + 69 * gt);
        g = Math.round(189 + 22 * gt);
        b = Math.round(248 + 4 * gt);
      }

      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = 255;
    }
  }

  // Compress raw scanlines with zlib (deflate)
  const cs = new CompressionStream("deflate");
  const writer = cs.writable.getWriter();
  void writer.write(raw);
  void writer.close();
  const idatBytes = new Uint8Array(await new Response(cs.readable).arrayBuffer());

  const ihdr = new Uint8Array(13);
  const idv = new DataView(ihdr.buffer);
  idv.setUint32(0, clamped, false);
  idv.setUint32(4, clamped, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = pngChunk("IHDR", ihdr);
  const c2 = pngChunk("IDAT", idatBytes);
  const c3 = pngChunk("IEND", new Uint8Array(0));
  const png = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  let off = 0;
  for (const part of [sig, c1, c2, c3]) {
    png.set(part, off);
    off += part.length;
  }
  ICON_CACHE.set(clamped, png);
  return png;
}
