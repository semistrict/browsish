import { CLI_FROM_SOURCE } from "@loopin/mcp-tools";
import { EXTENSION_STORE_URL } from "@loopin/protocol";
import { brandMark, escapeHtml, GITHUB_URL, renderPage, trimOrigin } from "./page";

const icon = {
  extension: `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M19.44 7.85c-.05.32.06.65.29.88l1.57 1.57a2.41 2.41 0 0 1 0 3.4l-1.61 1.62a.98.98 0 0 1-.84.27c-.47-.07-.8-.48-.97-.92a2.5 2.5 0 1 0-3.21 3.21c.44.17.85.5.92.97a.98.98 0 0 1-.27.84l-1.61 1.61a2.41 2.41 0 0 1-3.41 0l-1.57-1.57a1.03 1.03 0 0 0-.88-.29c-.49.07-.84.5-1.02.97a2.5 2.5 0 1 1-3.24-3.24c.47-.18.9-.53.97-1.02a1.03 1.03 0 0 0-.29-.88l-1.57-1.57a2.41 2.41 0 0 1 0-3.4L4.23 8.77c.24-.24.58-.35.92-.3.51.08.88.53 1.07 1.01a2.5 2.5 0 1 0 3.26-3.26c-.48-.2-.93-.56-1.01-1.07-.05-.34.06-.68.3-.92l1.53-1.53a2.41 2.41 0 0 1 3.4 0l1.57 1.57c.23.23.56.34.88.29.49-.07.84-.5 1.02-.97a2.5 2.5 0 1 1 3.24 3.24c-.47.18-.9.53-.97 1.02Z"/></svg>`,
  laptop: `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="11.5" rx="2"/><path d="M2 19.5h20"/></svg>`,
  arrow: `<svg class="ico ico-arrow" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>`,
  window: `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M3 9h18M7 6.5h.01M10 6.5h.01"/></svg>`,
  pause: `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/></svg>`,
  lock: `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/></svg>`,
  check: `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>`,
  key: `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="8" cy="15" r="4"/><path d="m11 12 8.5-8.5M16.5 6.5l2.5 2.5M14 9l2 2"/></svg>`,
  code: `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="m8 7-5 5 5 5M16 7l5 5-5 5M13.5 4.5l-3 15"/></svg>`,
};

function chromeButton(label: string, size: "lg" | "sm" = "lg"): string {
  return `<a class="btn btn-primary${size === "sm" ? " btn-sm" : ""}" href="${EXTENSION_STORE_URL}">${icon.extension}<span>${label}</span></a>`;
}

/** Leads to the card with the Loopin Browser command. */
const BROWSER_BUTTON = `<a class="btn btn-ghost" href="#browser">${icon.laptop}<span>Get Loopin Browser</span></a>`;

function copyRow(id: string, value: string, label: string): string {
  return `<div class="code-row">
              <code id="${id}">${escapeHtml(value)}</code>
              <button type="button" class="copy" data-copy="${id}" aria-label="Copy ${escapeHtml(label)}">Copy</button>
            </div>`;
}

/** The hero illustration: a shared browser tab driven from an agent's terminal. */
const STAGE = `<div class="stage" aria-hidden="true">
          <svg class="orbit" viewBox="0 0 600 560" fill="none">
            <path d="M 300 70 A 230 230 0 1 0 530 300" />
            <circle cx="490" cy="120" r="9" />
          </svg>
          <div class="browser">
            <div class="tabs">
              <div class="tab tab-on"><i class="live"></i><span>Checkout · shop.example</span></div>
              <div class="tab tab-off"><span>Inbox (3)</span></div>
              <div class="tab tab-off"><span>Bank</span></div>
            </div>
            <div class="bar"><span class="url">shop.example/checkout</span><span class="pill">Shared</span></div>
            <div class="page">
              <div class="pg-title">Checkout</div>
              <div class="item"><span class="sk" style="--w:46%"></span><span class="price">$18.00</span></div>
              <div class="item"><span class="sk" style="--w:34%"></span><span class="price">$42.00</span></div>
              <div class="item total"><span>Total</span><span class="price">$60.00</span></div>
              <div class="place"><span>Place order</span><b class="ref">e14</b></div>
            </div>
          </div>
          <div class="term">
            <div class="term-head"><i></i><i></i><i></i><span>~/project — agent</span></div>
            <pre><span class="ln" style="--t:1.1s"><b>$</b> <span class="type" style="--n:17">loopin select k3v</span></span><span class="ln out" style="--t:2.1s">- heading "Checkout" [level=1]</span><span class="ln out" style="--t:2.25s">- button "Place order" [ref=<em>e14</em>]</span><span class="ln" style="--t:2.8s"><b>$</b> <span class="type" style="--n:16">loopin click e14</span></span><span class="ln ok" style="--t:3.95s">Clicked button "Place order"</span><span class="ln" style="--t:4.2s"><b>$</b> <span class="cursor"></span></span></pre>
          </div>
        </div>`;

const STYLES = `
.ico { width: 18px; height: 18px; flex-shrink: 0; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }

/* ——— Buttons ——— */
.btn {
  display: inline-flex; align-items: center; gap: 10px;
  height: 50px; padding: 0 22px; border-radius: 999px;
  font: 600 15px/1 var(--display); letter-spacing: -0.01em;
  text-decoration: none; white-space: nowrap;
  transition: transform 0.2s ease, background 0.2s ease, box-shadow 0.2s ease, border-color 0.2s ease;
}
.btn-primary {
  background: var(--ink); color: #0a0b0e;
  box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.25), 0 14px 34px -14px rgba(59, 130, 246, 0.85);
}
.btn-primary:hover { background: #fff; transform: translateY(-1px); box-shadow: 0 0 0 1px #fff, 0 18px 40px -14px rgba(59, 130, 246, 1); }
.btn-ghost { color: var(--ink); border: 1px solid var(--line-strong); background: rgba(255, 255, 255, 0.025); }
.btn-ghost:hover { background: rgba(255, 255, 255, 0.07); border-color: rgba(255, 255, 255, 0.28); transform: translateY(-1px); }
.btn-sm { height: 36px; padding: 0 15px; font-size: 13.5px; gap: 8px; }
.btn-sm .ico { width: 15px; height: 15px; }

/* ——— Nav ——— */
.nav { position: relative; z-index: 5; display: flex; align-items: center; gap: 28px; padding-top: 22px; padding-bottom: 22px; }
.brand { display: inline-flex; align-items: center; gap: 10px; text-decoration: none; font-weight: 700; font-size: 19px; letter-spacing: -0.03em; }
.nav-links { display: flex; gap: 24px; margin-left: auto; font-size: 14px; }
.nav-links a { color: var(--ink-2); text-decoration: none; transition: color 0.2s; }
.nav-links a:hover { color: var(--ink); }
@media (max-width: 720px) { .nav-links { display: none; } .nav .btn { margin-left: auto; } }

/* ——— Hero ——— */
.hero { position: relative; isolation: isolate; overflow-x: clip; }
.hero::before {
  content: ""; position: absolute; z-index: -1; inset: -120px 0 -80px;
  background:
    radial-gradient(48% 52% at 72% 30%, rgba(59, 130, 246, 0.17), transparent 70%),
    radial-gradient(30% 34% at 88% 12%, rgba(34, 197, 94, 0.08), transparent 70%);
}
.hero::after {
  content: ""; position: absolute; z-index: -1; inset: -120px 0 0;
  background-image: radial-gradient(rgba(255, 255, 255, 0.09) 1px, transparent 1.2px);
  background-size: 26px 26px;
  -webkit-mask-image: radial-gradient(60% 60% at 70% 30%, #000 10%, transparent 75%);
  mask-image: radial-gradient(60% 60% at 70% 30%, #000 10%, transparent 75%);
}
.hero-grid { display: grid; gap: 56px; align-items: center; padding-top: clamp(28px, 6vw, 72px); padding-bottom: clamp(56px, 9vw, 112px); }
@media (min-width: 980px) { .hero-grid { grid-template-columns: minmax(0, 1.08fr) minmax(0, 0.92fr); gap: 48px; } }
.eyebrow {
  display: inline-flex; align-items: center; gap: 10px; width: fit-content;
  padding: 6px 14px 6px 10px; border-radius: 999px;
  border: 1px solid var(--line-strong); background: rgba(255, 255, 255, 0.03);
  color: var(--ink-2); font-size: 13px; text-decoration: none; transition: border-color 0.2s, color 0.2s;
}
.eyebrow:hover { border-color: rgba(34, 197, 94, 0.5); color: var(--ink); }
.eyebrow .ico { width: 14px; height: 14px; transition: transform 0.2s; }
.eyebrow:hover .ico { transform: translateX(2px); }
h1 {
  margin: 26px 0 0; font-weight: 720; font-size: clamp(46px, 7.6vw, 96px);
  line-height: 0.95; letter-spacing: -0.036em; text-wrap: balance;
}
.loop-word { position: relative; display: inline-block; white-space: nowrap; color: #fff; }
.loop-word svg { position: absolute; left: 0; top: 92%; width: 106%; height: auto; overflow: visible; }
.loop-word path {
  fill: none; stroke: var(--blue); stroke-width: 7; stroke-linecap: round;
  stroke-dasharray: 360; stroke-dashoffset: 360;
  animation: draw 1.1s cubic-bezier(0.65, 0, 0.35, 1) 0.55s forwards;
}
.loop-word circle { fill: var(--green); transform-box: fill-box; transform-origin: center; transform: scale(0); animation: pop 0.45s cubic-bezier(0.3, 1.6, 0.5, 1) 1.5s forwards; }
.lead { margin: 46px 0 0; max-width: 34em; color: var(--ink-2); font-size: clamp(16.5px, 1.6vw, 19px); line-height: 1.6; text-wrap: pretty; }
.cta { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 34px; }
.proof { display: flex; flex-wrap: wrap; gap: 8px 22px; margin: 24px 0 0; padding: 0; list-style: none; font-size: 14px; }
.proof li { display: inline-flex; align-items: center; gap: 7px; color: var(--ink-2); }
.proof .ico { width: 16px; height: 16px; stroke-width: 2.4; color: var(--green); }
.proof a { color: inherit; text-decoration: none; border-bottom: 1px dashed var(--line-strong); transition: color 0.2s, border-color 0.2s; }
.proof a:hover { color: var(--ink); border-color: currentColor; }
.fine { margin: 18px 0 0; color: var(--ink-3); font-size: 13px; }
.fine a { color: var(--ink-2); text-underline-offset: 3px; text-decoration-color: var(--line-strong); }
.fine a:hover { color: var(--ink); }
.rise { opacity: 0; animation: rise 0.85s cubic-bezier(0.2, 0.7, 0.2, 1) var(--d, 0s) forwards; }

/* ——— Hero illustration ——— */
.stage { position: relative; isolation: isolate; padding: 8px 0 0; max-width: 560px; width: 100%; justify-self: center; }
.orbit { position: absolute; z-index: -1; inset: -10% -12% -6% -14%; width: 126%; height: 116%; opacity: 0; animation: fade 1.2s ease 0.8s forwards; }
.orbit path { stroke: rgba(59, 130, 246, 0.45); stroke-width: 2; stroke-dasharray: 2 11; stroke-linecap: round; animation: flow 2.4s linear infinite; }
.orbit circle { fill: var(--green); opacity: 0.85; }
.browser {
  margin-left: 7%; border-radius: 14px; overflow: hidden;
  background: var(--bg-raise); border: 1px solid var(--line-strong);
  box-shadow: 0 50px 90px -40px rgba(0, 0, 0, 0.9), 0 0 0 1px rgba(0, 0, 0, 0.5);
  opacity: 0; animation: rise 0.9s cubic-bezier(0.2, 0.7, 0.2, 1) 0.35s forwards;
}
.tabs { display: flex; gap: 2px; padding: 9px 9px 0; background: #0c0d11; font-size: 12px; }
.tab { display: flex; align-items: center; gap: 7px; min-width: 0; padding: 8px 12px; border-radius: 9px 9px 0 0; color: var(--ink-3); white-space: nowrap; }
.tab span { overflow: hidden; text-overflow: ellipsis; }
.tab-on { background: var(--bg-raise); color: var(--ink); flex-shrink: 0; }
.tab-off span { filter: blur(3.5px); opacity: 0.7; }
.live { position: relative; width: 7px; height: 7px; border-radius: 50%; background: var(--green); flex-shrink: 0; }
.live::after { content: ""; position: absolute; inset: -4px; border-radius: 50%; border: 1.5px solid var(--green); animation: ping 2s cubic-bezier(0, 0, 0.2, 1) infinite; }
.bar { display: flex; align-items: center; gap: 8px; margin: 8px 10px 0; height: 32px; padding: 0 6px 0 12px; border-radius: 9px; background: var(--surface-2); }
.url { font: 12px var(--mono); color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pill { margin-left: auto; padding: 2px 9px; border-radius: 999px; font-size: 11px; font-weight: 600; color: var(--green-soft); background: rgba(34, 197, 94, 0.12); border: 1px solid rgba(34, 197, 94, 0.32); }
.page { display: grid; gap: 13px; padding: 20px 22px 46px; }
.pg-title { font-size: 21px; font-weight: 680; letter-spacing: -0.025em; }
.item { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding-bottom: 12px; border-bottom: 1px dashed var(--line-strong); font-size: 14px; color: var(--ink-2); }
.sk { display: block; width: var(--w); height: 9px; border-radius: 5px; background: rgba(255, 255, 255, 0.1); }
.price { font: 12.5px var(--mono); color: var(--ink-2); }
.total { border-bottom: 0; padding-bottom: 0; color: var(--ink); font-weight: 600; }
.total .price { color: var(--ink); }
.place {
  position: relative; display: grid; place-items: center; height: 42px; margin-top: 6px;
  border-radius: 10px; background: var(--blue); color: #fff; font-size: 14px; font-weight: 620;
  animation: press 0.32s ease 3.75s;
}
.place::after {
  content: ""; position: absolute; inset: -6px; border-radius: 14px;
  border: 1.5px dashed var(--blue-soft); opacity: 0; animation: fade 0.25s ease 3.5s forwards;
}
.ref {
  position: absolute; top: -10px; right: 14px; padding: 1px 6px; border-radius: 5px;
  font: 600 10.5px var(--mono); color: #0a0b0e; background: var(--blue-soft);
  opacity: 0; animation: fade 0.25s ease 3.5s forwards;
}
.term {
  position: relative; z-index: 2; width: min(80%, 380px); margin-top: -26px;
  border-radius: 12px; overflow: hidden;
  background: rgba(8, 9, 12, 0.9); border: 1px solid var(--line-strong);
  -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px);
  box-shadow: 0 34px 70px -24px rgba(0, 0, 0, 0.95);
  opacity: 0; animation: rise 0.9s cubic-bezier(0.2, 0.7, 0.2, 1) 0.7s forwards;
}
.term-head { display: flex; align-items: center; gap: 6px; padding: 9px 12px; border-bottom: 1px solid var(--line); }
.term-head i { width: 9px; height: 9px; border-radius: 50%; background: rgba(255, 255, 255, 0.14); }
.term-head span { margin-left: 8px; font: 11px var(--mono); color: var(--ink-3); }
.term pre { margin: 0; padding: 13px 15px 15px; font-size: 12px; line-height: 1.8; color: var(--ink-2); overflow: hidden; }
.ln { display: block; white-space: nowrap; opacity: 0; animation: fade 0.2s ease var(--t) forwards; }
.ln b { color: var(--green-soft); font-weight: 600; }
.ln em { font-style: normal; color: var(--blue-soft); }
.out { color: var(--ink-3); padding-left: 1ch; }
.ok { color: var(--green-soft); }
.ok::before { content: "\\2713  "; }
.type { display: inline-block; vertical-align: bottom; overflow: hidden; width: 0; color: var(--ink); animation: type calc(var(--n) * 42ms) steps(var(--n), end) var(--t) forwards; }
.cursor { display: inline-block; width: 0.6em; height: 1.1em; vertical-align: -0.2em; background: var(--ink-2); animation: blink 1.1s steps(1) infinite; }

/* ——— Sections ——— */
section { position: relative; }
.section { padding-top: clamp(72px, 10vw, 128px); }
.kicker { display: flex; align-items: center; gap: 12px; margin: 0; font: 500 12px var(--mono); letter-spacing: 0.16em; text-transform: uppercase; color: var(--blue-soft); }
.kicker::before { content: ""; width: 28px; height: 1px; background: currentColor; opacity: 0.6; }
h2 { margin: 18px 0 0; max-width: 16em; font-size: clamp(32px, 4.6vw, 56px); font-weight: 700; line-height: 1.02; letter-spacing: -0.04em; text-wrap: balance; }
.section-lead { margin: 18px 0 0; max-width: 36em; color: var(--ink-2); font-size: 17px; }
p { text-wrap: pretty; }

/* Steps */
.steps { display: grid; margin-top: 52px; border-top: 1px solid var(--line); }
@media (min-width: 860px) { .steps { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
.step { display: flex; flex-direction: column; gap: 12px; padding: 30px 0; border-bottom: 1px solid var(--line); }
@media (min-width: 860px) {
  .step { padding: 34px 34px 10px; border-bottom: 0; border-left: 1px solid var(--line); }
  .step:first-child { padding-left: 0; border-left: 0; }
}
.num { font-size: 84px; font-weight: 800; line-height: 0.9; letter-spacing: -0.06em; color: transparent; -webkit-text-stroke: 1.2px rgba(255, 255, 255, 0.24); transition: color 0.35s, -webkit-text-stroke-color 0.35s; }
.step:hover .num { color: rgba(59, 130, 246, 0.16); -webkit-text-stroke-color: var(--blue); }
.step h3 { margin: 10px 0 0; font-size: 22px; font-weight: 660; letter-spacing: -0.025em; }
.step p { margin: 0; color: var(--ink-2); font-size: 15.5px; }
.link { display: inline-flex; align-items: center; gap: 6px; width: fit-content; margin-top: 4px; color: var(--blue-soft); font-size: 14.5px; font-weight: 560; text-decoration: none; }
.link .ico { width: 16px; height: 16px; transition: transform 0.2s; }
.link:hover .ico { transform: translateX(3px); }

/* Connect */
.panels { display: grid; gap: 18px; margin-top: 52px; }
@media (min-width: 900px) { .panels { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.panel {
  display: flex; flex-direction: column; gap: 16px; min-width: 0; padding: clamp(22px, 3vw, 32px);
  border-radius: 22px; border: 1px solid var(--line);
  background: linear-gradient(180deg, var(--surface), var(--bg-raise) 70%);
}
.panel-e2ee {
  border-color: rgba(34, 197, 94, 0.26);
  background:
    radial-gradient(110% 70% at 100% 0%, rgba(34, 197, 94, 0.11), transparent 62%),
    linear-gradient(180deg, var(--surface), var(--bg-raise) 70%);
}
.panel-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 8px 14px; }
.panel h3 { margin: 0; font-size: 25px; font-weight: 680; letter-spacing: -0.03em; }
.tag { padding: 3px 10px; border-radius: 999px; font: 500 11px var(--mono); letter-spacing: 0.02em; color: var(--blue-soft); background: rgba(59, 130, 246, 0.1); border: 1px solid rgba(59, 130, 246, 0.28); }
.panel-e2ee .tag { color: var(--green-soft); background: rgba(34, 197, 94, 0.1); border-color: rgba(34, 197, 94, 0.3); }
.panel p { margin: 0; color: var(--ink-2); font-size: 15px; }
.panel .note { color: var(--ink-3); font-size: 13.5px; }
.label { margin: 4px 0 -8px; font: 500 11px var(--mono); letter-spacing: 0.12em; text-transform: uppercase; color: var(--ink-3); }
.code-row {
  display: flex; align-items: center; gap: 10px; min-width: 0;
  padding: 8px 8px 8px 14px; border-radius: 11px; background: #07080a; border: 1px solid var(--line);
}
.code-row code { flex: 1; min-width: 0; overflow-x: auto; white-space: nowrap; color: var(--ink); font-size: 12.5px; scrollbar-width: none; }
#cli-source { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.6; }
.hosted { grid-column: 1 / -1; }
.hosted > summary { padding: 16px 22px; font-size: 15px; color: var(--ink-2); }
.code-row code::-webkit-scrollbar { display: none; }
.copy {
  flex-shrink: 0; padding: 6px 12px; border-radius: 8px; cursor: pointer;
  font: 560 12px var(--display); color: var(--ink); background: var(--surface-2); border: 1px solid var(--line-strong);
  transition: background 0.15s, color 0.15s, border-color 0.15s;
}
.copy:hover { background: #262a35; }
.copy[data-copied] { color: var(--green-soft); border-color: rgba(34, 197, 94, 0.45); }
details { border-radius: 11px; background: #07080a; border: 1px solid var(--line); overflow: hidden; }
summary { padding: 10px 14px; color: var(--ink-3); font-size: 13px; cursor: pointer; user-select: none; }
summary:hover { color: var(--ink-2); }
details pre { margin: 0; padding: 0 14px 14px; color: var(--ink-2); font-size: 12.5px; overflow-x: auto; }
.algos { display: flex; flex-wrap: wrap; gap: 6px; }
.algos code { padding: 3px 8px; border-radius: 6px; font-size: 11.5px; color: var(--ink-2); background: rgba(255, 255, 255, 0.04); border: 1px solid var(--line); }

/* Why */
.features { display: grid; gap: 18px; margin-top: 52px; }
.feature {
  display: grid; gap: 40px; align-items: center; scroll-margin-top: 24px;
  padding: clamp(24px, 4.4vw, 56px); border-radius: 28px; border: 1px solid var(--line-strong);
  background: radial-gradient(70% 90% at 0% 0%, rgba(59, 130, 246, 0.13), transparent 60%), var(--surface);
}
.feature-e2ee { background: radial-gradient(70% 90% at 100% 100%, rgba(34, 197, 94, 0.12), transparent 60%), var(--surface); }
@media (min-width: 940px) { .feature { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 64px; } }
.feature-copy { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.feature h3 { margin: 0 0 4px; font-size: clamp(38px, 5vw, 64px); font-weight: 740; line-height: 0.98; letter-spacing: -0.045em; }
.zero, .enc { background-clip: text; -webkit-background-clip: text; color: transparent; }
.zero { background-image: linear-gradient(170deg, #fff 20%, var(--blue-soft)); font-size: 1.5em; line-height: 0.8; vertical-align: -0.06em; }
.enc { background-image: linear-gradient(170deg, #fff 10%, var(--green-soft)); }
.feature p { margin: 0; color: var(--ink-2); font-size: 16.5px; }
.feature .note { color: var(--ink-3); font-size: 14px; }
.dialogs { position: relative; display: grid; min-width: 0; padding: 14px 0 0; }
.dialog {
  position: relative; padding: 18px 20px 16px; border-radius: 14px; font-size: 13.5px; color: #e8eaed;
  background: #202124; border: 1px solid rgba(255, 255, 255, 0.1); box-shadow: 0 30px 60px -30px rgba(0, 0, 0, 0.9);
}
.dialog-typical { width: 92%; opacity: 0.5; filter: saturate(0.5); transform: rotate(-1.6deg); }
.dialog-loopin {
  z-index: 1; width: 86%; justify-self: end; margin-top: -34px;
  border-color: rgba(34, 197, 94, 0.5); box-shadow: 0 0 0 5px rgba(34, 197, 94, 0.08), 0 34px 70px -24px rgba(0, 0, 0, 0.95);
}
.dialog-tag {
  position: absolute; top: -10px; left: 16px; padding: 2px 9px; border-radius: 999px;
  font: 500 10.5px var(--mono); letter-spacing: 0.04em; color: var(--ink-2); background: var(--surface-2); border: 1px solid var(--line-strong);
}
.dialog-loopin .dialog-tag { color: var(--green-soft); background: #10261a; border-color: rgba(34, 197, 94, 0.45); }
.dialog-title { display: flex; align-items: center; gap: 10px; font-size: 15px; font-weight: 600; }
.dialog-ico { width: 24px; height: 24px; border-radius: 6px; flex-shrink: 0; background: linear-gradient(135deg, #5f6368, #3c4043); }
.dialog-it { margin: 14px 0 6px; color: #bdc1c6; font-size: 13px; }
.dialog ul { margin: 0; padding-left: 18px; display: grid; gap: 4px; color: #bdc1c6; font-size: 13px; }
.dialog-btns { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
.dialog-btns span { padding: 6px 15px; border-radius: 999px; font-size: 12.5px; font-weight: 500; color: #8ab4f8; border: 1px solid rgba(255, 255, 255, 0.18); }
.dialog-btns .go { color: #202124; background: #8ab4f8; border-color: transparent; }
.dialog-note { justify-self: end; margin: 14px 4% 0 0 !important; font: 500 12.5px var(--mono) !important; color: var(--green-soft) !important; }
.pipe { display: flex; flex-direction: column; min-width: 0; }
.node { display: flex; flex-direction: column; gap: 6px; min-width: 0; padding: 14px 16px; border-radius: 14px; background: #07080a; border: 1px solid var(--line-strong); }
.node-k { font: 500 10.5px var(--mono); letter-spacing: 0.14em; text-transform: uppercase; color: var(--ink-3); }
.node code { color: var(--ink); font-size: 13px; overflow-wrap: anywhere; }
.node-relay { position: relative; margin: 0 6%; border-style: dashed; border-color: rgba(34, 197, 94, 0.4); background: rgba(7, 8, 10, 0.7); }
.cipher { display: grid; color: rgba(110, 231, 160, 0.55) !important; font-size: 12px !important; letter-spacing: 0.04em; overflow: hidden; white-space: nowrap; }
.cipher span { animation: scramble 3.6s steps(1) infinite; }
.cipher span:nth-child(2) { animation-delay: -1.2s; }
.cipher span:nth-child(3) { animation-delay: -2.4s; }
.blind { position: absolute; top: 12px; right: 14px; display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; color: var(--green-soft); }
.blind .ico { width: 14px; height: 14px; }
.wire {
  display: block; width: 2px; height: 34px; margin: 0 auto;
  background: repeating-linear-gradient(180deg, var(--green) 0 5px, transparent 5px 11px);
  opacity: 0.7; animation: wire 0.9s linear infinite;
}

/* Trust */
.trust { display: grid; gap: 1px; margin-top: 52px; border-radius: 22px; overflow: hidden; background: var(--line); border: 1px solid var(--line); }
@media (min-width: 620px) { .trust { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (min-width: 1020px) { .trust { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
.trust-item { display: flex; flex-direction: column; gap: 10px; padding: 28px 26px 30px; background: var(--bg); transition: background 0.3s; }
.trust-item:hover { background: var(--bg-raise); }
.trust-item .ico { width: 22px; height: 22px; color: var(--blue-soft); margin-bottom: 8px; }
.trust-item:nth-child(3) .ico { color: var(--green-soft); }
.trust-item h3 { margin: 0; font-size: 18px; font-weight: 650; letter-spacing: -0.02em; }
.trust-item p { margin: 0; color: var(--ink-2); font-size: 14.5px; }
.trust-item a { color: var(--ink); text-underline-offset: 3px; text-decoration-color: var(--line-strong); }
.trust-item a:hover { text-decoration-color: currentColor; }

/* Get */
.get { display: grid; gap: 18px; margin-top: 52px; }
@media (min-width: 860px) { .get { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.get-card {
  position: relative; overflow: hidden; display: flex; flex-direction: column; gap: 14px; min-width: 0;
  padding: clamp(26px, 3.4vw, 40px); border-radius: 24px; border: 1px solid var(--line-strong);
  background: radial-gradient(90% 90% at 0% 0%, rgba(59, 130, 246, 0.14), transparent 60%), var(--surface);
}
.get-card:nth-child(2) { background: radial-gradient(90% 90% at 100% 0%, rgba(34, 197, 94, 0.1), transparent 60%), var(--surface); }
.get-card .big-ico { width: 46px; height: 46px; display: grid; place-items: center; border-radius: 13px; background: rgba(255, 255, 255, 0.05); border: 1px solid var(--line-strong); }
.get-card .big-ico .ico { width: 22px; height: 22px; }
.get-card h3 { margin: 10px 0 0; font-size: clamp(26px, 3vw, 32px); font-weight: 700; letter-spacing: -0.035em; }
.get-card p { margin: 0; color: var(--ink-2); font-size: 15.5px; }
.get-card .fine { margin: 0; }
.get-card .btn { margin-top: auto; width: fit-content; }
.get-card .spacer { flex: 1; min-height: 8px; }

/* Footer */
footer { margin-top: clamp(80px, 11vw, 140px); border-top: 1px solid var(--line); }
.foot { display: flex; flex-wrap: wrap; align-items: center; gap: 18px 28px; padding-top: 28px; padding-bottom: 40px; color: var(--ink-3); font-size: 13.5px; }
.foot .brand { font-size: 16px; color: var(--ink); }
.foot nav { display: flex; flex-wrap: wrap; gap: 10px 22px; margin-left: auto; }
.foot a { color: var(--ink-3); text-decoration: none; transition: color 0.2s; }
.foot a:hover { color: var(--ink); }

@keyframes rise { from { opacity: 0; transform: translateY(16px); } to { opacity: 1; transform: none; } }
@keyframes fade { to { opacity: 1; } }
@keyframes draw { to { stroke-dashoffset: 0; } }
@keyframes pop { to { transform: scale(1); } }
@keyframes flow { to { stroke-dashoffset: -26; } }
@keyframes ping { 0% { transform: scale(0.6); opacity: 0.9; } 80%, 100% { transform: scale(1.9); opacity: 0; } }
@keyframes type { to { width: calc(var(--n) * 1ch); } }
@keyframes blink { 50% { opacity: 0; } }
@keyframes wire { to { background-position: 0 11px; } }
@keyframes scramble { 33% { opacity: 0.45; } 66% { opacity: 1; transform: translateX(-1ch); } }
@keyframes press { 50% { transform: scale(0.97); filter: brightness(1.2); } }
`;

const SCRIPT = `
document.querySelectorAll("[data-copy]").forEach((btn) => {
  let timer;
  btn.addEventListener("click", () => {
    const target = document.getElementById(btn.getAttribute("data-copy"));
    if (!target) return;
    navigator.clipboard.writeText(target.textContent || "").then(
      () => {
        btn.textContent = "Copied";
        btn.setAttribute("data-copied", "");
        clearTimeout(timer);
        timer = setTimeout(() => {
          btn.textContent = "Copy";
          btn.removeAttribute("data-copied");
        }, 1400);
      },
      () => {
        const range = document.createRange();
        range.selectNodeContents(target);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      },
    );
  });
});
`;

export function renderLandingHtml(origin: string): string {
  const mcpUrl = `${trimOrigin(origin)}/mcp`;
  const claudeCmd = `claude mcp add --transport http loopin ${mcpUrl}`;
  const jsonConfig = JSON.stringify({ mcpServers: { loopin: { type: "http", url: mcpUrl } } }, null, 2);

  const body = `    <header class="shell nav">
      <a class="brand" href="/">${brandMark(30)}<span>loopin</span></a>
      <nav class="nav-links" aria-label="Sections">
        <a href="#why">Why loopin</a>
        <a href="#how">How it works</a>
        <a href="#connect">Connect</a>
        <a href="${GITHUB_URL}">GitHub</a>
      </nav>
      ${chromeButton("Add to Chrome", "sm")}
    </header>

    <main>
      <section class="hero">
        <div class="shell hero-grid">
          <div>
            <a class="eyebrow rise" style="--d:0.05s" href="${EXTENSION_STORE_URL}"><i class="live"></i>Chrome Web Store · no site access at install${icon.arrow}</a>
            <h1 class="rise" style="--d:0.12s">Put your agent <span class="loop-word">in the loop<svg viewBox="0 0 330 40" aria-hidden="true"><path d="M6 24 C 90 40, 220 38, 304 12" /><circle cx="318" cy="9" r="7.5" /></svg></span>.</h1>
            <p class="lead rise" style="--d:0.24s">
              Share a Chrome tab with your agent or use Loopin Browser to share every tab.
              The open-source CLI encrypts commands and results end to end by default,
              including when your agent uses local stdio MCP.
            </p>
            <div class="cta rise" style="--d:0.34s">
              ${chromeButton("Add to Chrome")}
              ${BROWSER_BUTTON}
            </div>
            <ul class="proof rise" style="--d:0.42s">
              <li>${icon.check}<a href="#zero">No site access at install</a></li>
              <li>${icon.check}<a href="#e2ee">End-to-end encrypted</a></li>
              <li>${icon.check}<a href="${GITHUB_URL}">Open source</a></li>
            </ul>
          </div>
          ${STAGE}
        </div>
      </section>

      <section id="why" class="shell section">
        <p class="kicker">Why loopin</p>
        <h2>Control what you share.</h2>
        <div class="features">
          <article id="zero" class="feature">
            <div class="feature-copy">
              <h3><span class="zero">0</span> sites at install.</h3>
              <p>
                Chrome gives loopin no access to websites at install time. Click the toolbar
                icon and switch on <strong>This tab</strong> to share an existing page.
              </p>
              <p class="note">
                Chrome’s <code>activeTab</code> grant lasts on the same origin. You can also approve
                ongoing access to a site, or allow access to embedded frames when needed.
              </p>
              <a class="link" href="${EXTENSION_STORE_URL}">See for yourself on the Chrome Web Store${icon.arrow}</a>
            </div>
            <div class="dialogs" aria-hidden="true">
              <div class="dialog dialog-typical">
                <span class="dialog-tag">A typical browser agent</span>
                <div class="dialog-title"><i class="dialog-ico"></i>Add “Browser Agent”?</div>
                <p class="dialog-it">It can:</p>
                <ul>
                  <li>Read and change all your data on all websites</li>
                  <li>Read and change your browsing history</li>
                  <li>Communicate with cooperating native applications</li>
                </ul>
                <div class="dialog-btns"><span>Cancel</span><span class="go">Add extension</span></div>
              </div>
              <div class="dialog dialog-loopin">
                <span class="dialog-tag">loopin</span>
                <div class="dialog-title">${brandMark(24)}Add “loopin”?</div>
                <div class="dialog-btns"><span>Cancel</span><span class="go">Add extension</span></div>
              </div>
              <p class="dialog-note">That's the whole dialog.</p>
            </div>
          </article>

          <article id="e2ee" class="feature feature-e2ee">
            <div class="feature-copy">
              <h3>End-to-end <span class="enc">encrypted</span>.</h3>
              <p>
                With <strong>Encrypted CLI only</strong> on by default, the relay can’t read
                your commands or results, including tab URLs, titles, snapshots and screenshots.
                Your CLI decrypts results locally for your agent.
              </p>
              <div class="algos"><code>ML-KEM-1024 + P-384</code><code>ML-DSA-87</code><code>HKDF-SHA-384</code><code>AES-256-GCM</code></div>
              <p class="note">
                The relay sees routing metadata such as account and device IDs, message sizes
                and timing. Your saved connection setting survives updates.
              </p>
              <p class="note">Only <strong>Open in Browsish</strong> sends a copy of your site session to Browsish.
                It decrypts the transfer to restore cookies and site storage.</p>
              <a class="link" href="#connect">Set up the encrypted CLI${icon.arrow}</a>
            </div>
            <div class="pipe" aria-hidden="true">
              <div class="node"><span class="node-k">Your agent</span><code>loopin click e14</code></div>
              <i class="wire"></i>
              <div class="node node-relay">
                <span class="node-k">loopin relay</span>
                <code class="cipher"><span>9f3a c1e0 77b2 04d9 e5a1 3c8f</span><span>d20b 6e47 0b9c 52f1 a8e3 19d6</span><span>4c7e 0a93 f1d8 2b65 7e0c 93af</span></code>
                <span class="blind">${icon.lock}Can't read this</span>
              </div>
              <i class="wire"></i>
              <div class="node"><span class="node-k">Your browser</span><code>Clicked button "Place order"</code></div>
            </div>
          </article>
        </div>
      </section>

      <section id="how" class="shell section">
        <p class="kicker">How it works</p>
        <h2>Three steps, about a minute.</h2>
        <div class="steps">
          <div class="step">
            <span class="num">01</span>
            <h3>Install</h3>
            <p>Add <strong>loopin</strong> from the Chrome Web Store, click its icon in the toolbar, and choose <strong>Sign in</strong>.</p>
            <a class="link" href="${EXTENSION_STORE_URL}">Open the Chrome Web Store${icon.arrow}</a>
          </div>
          <div class="step">
            <span class="num">02</span>
            <h3>Connect your agent</h3>
            <p>Run <code>loopin login</code> on your agent’s machine. Use the CLI directly or through local stdio MCP.</p>
            <a class="link" href="#connect">Get the CLI${icon.arrow}</a>
          </div>
          <div class="step">
            <span class="num">03</span>
            <h3>Share a tab</h3>
            <p>On any page, open loopin and switch on <strong>This tab</strong>. Click <strong>Copy</strong> and paste the short link into your agent. Click <strong>Stop</strong> to take the tab back.</p>
          </div>
        </div>
      </section>

      <section id="connect" class="shell section">
        <p class="kicker">Connect</p>
        <h2>Start with the encrypted CLI.</h2>
        <div class="panels">
          <div class="panel panel-e2ee">
            <div class="panel-head"><h3>Encrypted CLI</h3><span class="tag">default</span></div>
            <p>Sign in with the same account as your browser. Confirm the code and device fingerprint on Bouncer.</p>
            <p class="label">Installed CLI</p>
            ${copyRow("cli-login", "loopin login", "the login command")}
            <p class="label">Run with Node 22+</p>
            ${copyRow("cli-npx", "npx @semistrict/loopin login", "the package command")}
            <p class="label">Or build from <a href="${GITHUB_URL}">source</a> with Node 22.12+ and pnpm</p>
            ${copyRow("cli-source", CLI_FROM_SOURCE, "the checkout and build commands")}
          </div>
          <div class="panel">
            <div class="panel-head"><h3>Connect your agent</h3></div>
            <p>Use CLI commands directly or configure a local stdio MCP server. Both use the same encrypted connection.</p>
            ${copyRow("cli-tabs", "loopin tabs", "the tab list command")}
            ${copyRow("cli-mcp", "loopin mcp", "the local stdio command")}
            <p>For the package, replace <code>loopin</code> with <code>npx @semistrict/loopin</code>.
              For a checkout, use <code>node apps/cli/dist/cli.js</code> from the repo root.
              Use an absolute path in your MCP client.</p>
            <p class="label">Claude Code with the installed CLI</p>
            ${copyRow("cli-claude", "claude mcp add loopin -- loopin mcp", "the local Claude Code command")}
          </div>
          <details class="hosted">
            <summary>Hosted MCP backup · only if your agent can’t run the CLI</summary>
            <div class="panel">
              <p>Hosted MCP can read shared tab URLs and titles, commands and results, including screenshots.
                The CLI stays encrypted and never switches to hosted MCP automatically.</p>
              <p>To opt in, open the browser popup, expand <strong>End-to-end encryption</strong> and turn off
                <strong>Encrypted CLI only</strong>. Add this Streamable HTTP server to your agent and sign in.
                Turn the switch back on to block hosted access.</p>
              ${copyRow("mcp-url", mcpUrl, "the hosted MCP server URL")}
              ${copyRow("claude-cmd", claudeCmd, "the hosted Claude Code command")}
              <details>
                <summary>JSON configuration</summary>
                <pre><code>${escapeHtml(jsonConfig)}</code></pre>
              </details>
            </div>
          </details>
        </div>
      </section>

      <section id="trust" class="shell section">
        <p class="kicker">Privacy &amp; security</p>
        <h2>And the rest of the details.</h2>
        <div class="trust">
          <div class="trust-item">
            ${icon.window}
            <h3>Control Chrome access</h3>
            <p>Your agent can use shared tabs. Inventory shows the position and active state of unshared tabs without their URLs or titles.</p>
          </div>
          <div class="trust-item">
            ${icon.pause}
            <h3>Pauses when the site changes</h3>
            <p>Temporary Chrome access pauses on a new origin unless you’ve already granted access there.</p>
          </div>
          <div class="trust-item">
            ${icon.key}
            <h3>Revoke any device</h3>
            <p>Bouncer certifies each device's keys when you sign in. Revoke a browser or CLI under <strong>Your devices</strong> at any time.</p>
          </div>
          <div class="trust-item">
            ${icon.code}
            <h3>Open source</h3>
            <p>The extension, CLI, Loopin Browser and backend are BSD-3 licensed. <a href="${GITHUB_URL}">Read the code</a> and the <a href="/privacy">privacy policy</a>.</p>
          </div>
        </div>
      </section>

      <section id="get" class="shell section">
        <p class="kicker">Get loopin</p>
        <h2>Use the browser you have, or ours.</h2>
        <div class="get">
          <div class="get-card">
            <span class="big-ico">${icon.extension}</span>
            <h3>Chrome extension</h3>
            <p>Share tabs from the Chrome you already use, one tab at a time, with your logins and sessions as they are.</p>
            <span class="spacer"></span>
            ${chromeButton("Add to Chrome")}
          </div>
          <div id="browser" class="get-card">
            <span class="big-ico">${icon.laptop}</span>
            <h3>Loopin Browser</h3>
            <p>A lightweight browser with loopin built in and its own logins. Sign in from its toolbar, and every tab is shared with your agent.</p>
            <span class="spacer"></span>
            ${copyRow("browser-npx", "npx @semistrict/loopin browser", "the Loopin Browser command")}
            <p class="fine">macOS, Windows and Linux · Node 22+</p>
          </div>
        </div>
      </section>
    </main>

    <footer>
      <div class="shell foot">
        <a class="brand" href="/">${brandMark(22)}<span>loopin</span></a>
        <nav aria-label="Footer">
          <a href="${EXTENSION_STORE_URL}">Chrome Web Store</a>
          <a href="#browser">Loopin Browser</a>
          <a href="/skill.md">Agent skill guide</a>
          <a href="${GITHUB_URL}">GitHub</a>
          <a href="/privacy">Privacy policy</a>
        </nav>
      </div>
    </footer>`;

  return renderPage({
    origin,
    path: "/",
    title: "loopin: put your AI agent in the loop",
    description:
      "Share Chrome tabs or use Loopin Browser with the open-source CLI and local stdio MCP. End-to-end encrypted by default.",
    styles: STYLES,
    body,
    script: SCRIPT,
  });
}
