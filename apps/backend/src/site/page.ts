/**
 * Shared shell for loopin's server-rendered pages (`/`, `/privacy`): the document head, design
 * tokens, self-hosted fonts and the brand mark. Fonts are served from this Worker's static assets
 * (`public/fonts`) so a visit to a privacy-focused product never reaches a third-party font CDN.
 */

import { LOOPIN_REPOSITORY as GITHUB_URL } from "@loopin/mcp-tools";
export { GITHUB_URL };
/** Points to the notarized Loopin for Mac releases (filtered so Browsish releases stay separate). */
export const MAC_DOWNLOAD_URL = `${GITHUB_URL}/releases?q=Loopin+for+Mac`;

const FONT_DISPLAY = "/fonts/bricolage-grotesque-5.3.1-latin.woff2";
const FONT_MONO = "/fonts/jetbrains-mono-5.3.1-latin.woff2";

/** Fontsource's `latin` subset, which both self-hosted files contain. */
const LATIN_RANGE =
  "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD";

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]!);
}

export function trimOrigin(origin: string): string {
  return origin.replace(/\/+$/, "");
}

/** The loopin mark: an open blue loop around the page, closed by the green "live" dot. */
export function brandMark(size: number, className = "mark"): string {
  return `<svg class="${className}" width="${size}" height="${size}" viewBox="0 0 128 128" fill="none" aria-hidden="true">
  <rect x="8" y="8" width="112" height="112" rx="28" fill="#181b23" stroke="rgba(255,255,255,0.14)" stroke-width="3" />
  <path d="M 64 34 A 30 30 0 1 0 94 64" stroke="#3b82f6" stroke-width="11.5" stroke-linecap="round" />
  <circle cx="64" cy="64" r="5" fill="#e4e4e7" />
  <circle cx="87" cy="41" r="9.5" fill="#22c55e" />
</svg>`;
}

const FAVICON = `data:image/svg+xml,${encodeURIComponent(
  brandMark(128).replace(/class="mark" /, 'xmlns="http://www.w3.org/2000/svg" '),
)}`;

/** Fine film grain laid over the whole page so the dark surfaces aren't flat. */
const GRAIN = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="180"><filter id="n"><feTurbulence type="fractalNoise" baseFrequency="0.85" numOctaves="3" stitchTiles="stitch"/><feColorMatrix values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 0 0.55 0"/></filter><rect width="100%" height="100%" filter="url(#n)"/></svg>`,
)}`;

const BASE_STYLES = `
@font-face {
  font-family: "Bricolage Grotesque";
  font-style: normal;
  font-display: swap;
  font-weight: 200 800;
  src: url(${FONT_DISPLAY}) format("woff2-variations");
  unicode-range: ${LATIN_RANGE};
}
@font-face {
  font-family: "JetBrains Mono";
  font-style: normal;
  font-display: swap;
  font-weight: 100 800;
  src: url(${FONT_MONO}) format("woff2-variations");
  unicode-range: ${LATIN_RANGE};
}
:root {
  color-scheme: dark;
  --bg: #0a0b0e;
  --bg-raise: #101217;
  --surface: #13151b;
  --surface-2: #1a1d25;
  --line: rgba(255, 255, 255, 0.075);
  --line-strong: rgba(255, 255, 255, 0.15);
  --ink: #f3f2ee;
  --ink-2: #b4b4ae;
  --ink-3: #7c7d79;
  --blue: #3b82f6;
  --blue-soft: #8ab4ff;
  --green: #22c55e;
  --green-soft: #6ee7a0;
  --display: "Bricolage Grotesque", ui-sans-serif, system-ui, sans-serif;
  --mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  --radius: 16px;
  --gutter: clamp(16px, 4vw, 40px);
}
*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; scroll-behavior: smooth; }
body {
  margin: 0;
  min-height: 100vh;
  background: var(--bg);
  color: var(--ink);
  font-family: var(--display);
  font-optical-sizing: auto;
  font-size: 16px;
  line-height: 1.6;
  -webkit-font-smoothing: antialiased;
  overflow-x: hidden;
}
body::after {
  content: "";
  position: fixed;
  inset: 0;
  pointer-events: none;
  background-image: url("${GRAIN}");
  opacity: 0.05;
  mix-blend-mode: overlay;
  z-index: 100;
}
a { color: inherit; }
code, pre, kbd { font-family: var(--mono); font-size: 0.86em; }
strong { color: var(--ink); font-weight: 650; }
:focus-visible { outline: 2px solid var(--blue-soft); outline-offset: 3px; border-radius: 6px; }
::selection { background: rgba(59, 130, 246, 0.45); color: #fff; }
.mark { display: block; flex-shrink: 0; }
.shell { width: 100%; max-width: 1120px; margin: 0 auto; padding: 0 var(--gutter); }
@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  *, *::before, *::after {
    animation-duration: 0.001ms !important;
    animation-delay: 0ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.001ms !important;
  }
}
`;

export interface PageOptions {
  origin: string;
  /** Path of this page, for its canonical URL. */
  path: string;
  title: string;
  description: string;
  /** Page-specific CSS, appended after the shared tokens and base styles. */
  styles: string;
  body: string;
  script?: string;
}

export function renderPage(options: PageOptions): string {
  const url = escapeHtml(`${trimOrigin(options.origin)}${options.path}`);
  const title = escapeHtml(options.title);
  const description = escapeHtml(options.description);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${title}</title>
    <meta name="description" content="${description}" />
    <meta name="theme-color" content="#0a0b0e" />
    <link rel="canonical" href="${url}" />
    <link rel="icon" href="${FAVICON}" />
    <link rel="preload" href="${FONT_DISPLAY}" as="font" type="font/woff2" crossorigin />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="loopin" />
    <meta property="og:title" content="${title}" />
    <meta property="og:description" content="${description}" />
    <meta property="og:url" content="${url}" />
    <style>${BASE_STYLES}${options.styles}</style>
  </head>
  <body>
${options.body}${options.script ? `\n    <script>${options.script}</script>` : ""}
  </body>
</html>`;
}
