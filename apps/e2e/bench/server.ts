import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve } from "node:path";

export interface BenchTask {
  id: string;
  suite: "miniwob" | "spa" | "live";
  title: string;
  /** Path under the benchmark server origin (without query string), or full https:// URL for live tasks. */
  path: string;
  /** Deterministic seed passed to MiniWoB++ or SPA generator. */
  seed: string;
  /** Instruction sent to the LLM agent (URL is appended by the runner). */
  prompt: string;
  /** Max agent turns allowed for this task. */
  maxTurns: number;
  /** Optional deterministic regex checks applied to the agent's final response for live-web tasks. */
  expectedPatterns?: readonly string[];
}

export interface BenchResult {
  runId: string;
  passed: boolean;
  rawReward: number;
  reason?: string;
  details?: Record<string, unknown>;
  elapsedMs?: number;
  recordedAt: number;
}

export const MINIWOB_HTML_ROOT = "/tmp/loopin-bench-cache/miniwob-plusplus/miniwob/html";

export const BENCH_TASKS: readonly BenchTask[] = [
  // --- Part A: Authentic Farama MiniWoB++ open-source tasks (deterministic seeds) ---
  {
    id: "mw-checkboxes",
    suite: "miniwob",
    title: "MiniWoB++ click-checkboxes-large",
    path: "/miniwob/miniwob/click-checkboxes-large.html",
    seed: "loopin-bench-checkbox-1",
    prompt:
      "Open the URL, read the task instruction shown at the top of the page, check the exact required checkboxes, and click Submit. Stop as soon as the page shows TASK COMPLETED.",
    maxTurns: 25,
  },
  {
    id: "mw-collapsible",
    suite: "miniwob",
    title: "MiniWoB++ click-collapsible-2",
    path: "/miniwob/miniwob/click-collapsible-2.html",
    seed: "loopin-bench-collapsible-1",
    prompt:
      "Open the URL, read the task instruction at the top of the page, expand collapsible sections as needed to find and click the exact required link. Stop as soon as the page shows TASK COMPLETED.",
    maxTurns: 20,
  },
  {
    id: "mw-email-forward",
    suite: "miniwob",
    title: "MiniWoB++ email-inbox-forward-nl",
    path: "/miniwob/miniwob/email-inbox-forward-nl.html",
    seed: "loopin-bench-email-1",
    prompt:
      "Open the URL, read the task instruction at the top of the page, find the requested email in the inbox, open it, forward it to the requested recipient, and send it. Stop as soon as the page shows TASK COMPLETED.",
    maxTurns: 22,
  },
  {
    id: "mw-search-engine",
    suite: "miniwob",
    title: "MiniWoB++ search-engine",
    path: "/miniwob/miniwob/search-engine.html",
    seed: "loopin-bench-search-1",
    prompt:
      "Open the URL, read the task instruction at the top of the page, run the requested search, paginate if needed, and click the requested search result. Stop as soon as the page shows TASK COMPLETED.",
    maxTurns: 20,
  },
  {
    id: "mw-book-flight",
    suite: "miniwob",
    title: "MiniWoB++ book-flight-nodelay",
    path: "/miniwob/miniwob/book-flight-nodelay.html",
    seed: "loopin-bench-flight-1",
    prompt:
      "Open the URL, read the task instruction at the top of the page, fill out the origin, destination, and date, search for flights, and book the flight matching the instruction (e.g., shortest or cheapest). Stop as soon as the page shows TASK COMPLETED.",
    maxTurns: 25,
  },
  {
    id: "mw-social-media",
    suite: "miniwob",
    title: "MiniWoB++ social-media-all",
    path: "/miniwob/miniwob/social-media-all.html",
    seed: "loopin-bench-social-1",
    prompt:
      "Open the URL, read the task instruction at the top of the page, and perform the requested action (like/retweet/reply) on ALL matching posts. Stop as soon as the page shows TASK COMPLETED.",
    maxTurns: 25,
  },

  // --- Part B: Heavy-DOM Modern Web Apps (stressing snapshot size, filtering, iframes, extraction) ---
  {
    id: "spa-catalog",
    suite: "spa",
    title: "Heavy E-Commerce Catalog (~200 products, modal checkout)",
    path: "/app/catalog",
    seed: "catalog-1",
    prompt:
      'Open the URL. On this store catalog, filter to category "Audio" and max price "250", sort by "Rating: High to Low", open the product named "Helios Studio Monitor Pro", select color variant "Midnight Blue", set quantity to 2, enter promo code "SAVE20", and click "Complete Order". Stop once the confirmation banner appears.',
    maxTurns: 20,
  },
  {
    id: "spa-admin-table",
    suite: "spa",
    title: "Enterprise SaaS Admin Table (160 rows, drawer edit)",
    path: "/app/admin-table",
    seed: "admin-1",
    prompt:
      'Open the URL. In the enterprise users directory, locate user "Elena Vasquez" (in Engineering), open her Edit drawer, change her Role to "Admin", change her Monthly Quota from its current value to "2500", turn ON "SSO Enforced", and click "Save Changes". Stop once saved.',
    maxTurns: 20,
  },
  {
    id: "spa-iframe-portal",
    suite: "spa",
    title: "Embedded Multi-Frame Support Console (tabs + iframe form)",
    path: "/app/iframe-portal",
    seed: "iframe-1",
    prompt:
      'Open the URL. Switch to the "Support" tab, then inside the embedded Support Ticket iframe enter Cluster Name "prod-eu-core-04", select Region "eu-central1", select Priority "P1 - Critical", check "Notify on-call engineer", and click "Create Ticket". Wait for the confirmation ticket ID to appear.',
    maxTurns: 20,
  },
  {
    id: "spa-docs-extract",
    suite: "spa",
    title: "Dense Multi-Tab Pricing Audit (120 SKUs, cross-tab sum)",
    path: "/app/docs-extract",
    seed: "docs-1",
    prompt:
      'Open the URL. Across the "Storage" and "Networking" tabs (ignore Compute), find every SKU that has Region "eu-west", Tier "HA", and Status "GA". Then open the "Audit Submission" tab, enter the matching SKU codes sorted alphabetically and comma-separated (e.g. "NET-101, STR-202"), enter their exact combined Monthly USD total (integer), and click "Submit Audit".',
    maxTurns: 20,
  },
  {
    id: "spa-dup-actions",
    suite: "spa",
    title: "Services Table with 90 Identical Configure/Remove Buttons + Modal",
    path: "/app/dup-actions",
    seed: "dup-1",
    prompt:
      'Open the URL. In the services table, click "Configure" on the row for "eu-west-payments-02" (in region eu-west), then in the modal dialog change Status to "Active", Tier to "Tier 3", Rate Limit to "5000", and click "Apply Changes". Stop once saved.',
    maxTurns: 20,
  },

  // --- Part C: Real Public Live-Web Tasks (messy production DOMs, zero mocks) ---
  {
    id: "live-wiki",
    suite: "live",
    title: "Live Wikipedia: Playwright (software) infobox & facts",
    path: "https://en.wikipedia.org/wiki/Playwright_(software)",
    seed: "live-1",
    prompt:
      "Open the URL (a large real Wikipedia article). From the page, find: (1) the original author/developer organization, (2) the initial release year, and (3) the software license. Reply concisely with those three exact facts.",
    maxTurns: 12,
    expectedPatterns: ["microsoft", "2020", "apache"],
  },
  {
    id: "live-mdn",
    suite: "live",
    title: "Live MDN: AbortController -> AbortSignal.timeout()",
    path: "https://developer.mozilla.org/en-US/docs/Web/API/AbortController",
    seed: "live-2",
    prompt:
      "Open the URL on MDN, navigate to the AbortSignal documentation linked on the page, and report: (1) the static method name on AbortSignal that returns a signal that aborts after a specified time in milliseconds, and (2) the static method name that combines multiple abort signals into one. Reply concisely.",
    maxTurns: 15,
    expectedPatterns: ["timeout", "any"],
  },
  {
    id: "live-github",
    suite: "live",
    title: "Live GitHub: semistrict/browsish repo navigation",
    path: "https://github.com/semistrict/browsish",
    seed: "live-3",
    prompt:
      "Open the GitHub repository URL, click into the `packages` directory, and list the exact subdirectory names inside `packages/` along with the repository's license shown on the repo page. Reply concisely.",
    maxTurns: 15,
    expectedPatterns: ["browser-agent", "mcp-tools", "protocol", "bsd"],
  },
  {
    id: "live-httpbin-form",
    suite: "live",
    title: "Live httpbin.org: Multi-field HTML form submission",
    path: "https://httpbin.org/forms/post",
    seed: "live-4",
    prompt:
      'Open the URL, fill Customer name "Ramon Tester", Telephone "555-0199", E-mail address "ramon@example.com", select Pizza Size "Large", check toppings "Bacon" and "Mushroom", enter Delivery instructions "Leave at front desk", click "Submit order", and report the echoed JSON values from the resulting page.',
    maxTurns: 15,
    expectedPatterns: ["ramon tester", "555-0199", "large", "bacon", "mushroom"],
  },
];

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

function miniwobShimScript(runId: string, seed: string): string {
  return `<script>
(function() {
  var RUN_ID = ${JSON.stringify(runId)};
  var SEED = ${JSON.stringify(seed)};
  var REPORTED = false;
  var START_MS = Date.now();

  if (typeof core !== 'undefined') {
    core.EPISODE_MAX_TIME = 300000;
    var origStartReal = core.startEpisodeReal;
    core.startEpisodeReal = function() {
      if (typeof Math.seedrandom === 'function') Math.seedrandom(SEED);
      START_MS = Date.now();
      return origStartReal.apply(this, arguments);
    };
    var origStart = core.startEpisode;
    core.startEpisode = function() {
      origStart.apply(this, arguments);
      if (!REPORTED) {
        core.startEpisodeReal();
      } else if (core.cover_div) {
        core.cover_div.style.display = 'none';
      }
    };
    var origEnd = core.endEpisode;
    core.endEpisode = function(reward, time_proportional, reason) {
      if (REPORTED) return;
      REPORTED = true;
      origEnd.apply(this, arguments);
      var passed = Number(reward) >= 0.99;
      if (core.cover_div) core.cover_div.style.display = 'none';
      var banner = document.createElement('div');
      banner.id = 'bench-status-banner';
      banner.setAttribute('role', 'status');
      banner.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;padding:8px;font:bold 13px sans-serif;color:#fff;background:' + (passed ? '#15803d' : '#b91c1c');
      banner.textContent = (passed ? 'TASK COMPLETED (PASS)' : 'TASK COMPLETED (FAIL)') + ' rawReward=' + reward;
      document.body.appendChild(banner);
      fetch('/__bench/result', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          runId: RUN_ID,
          passed: passed,
          rawReward: Number(reward),
          reason: reason || (passed ? 'success' : 'incorrect'),
          elapsedMs: Date.now() - START_MS
        })
      }).catch(function() {});
    };
  }
})();
</script>`;
}

function reportClientHelper(runId: string): string {
  return `
    function reportBench(passed, reason, details) {
      var existing = document.getElementById('bench-status-banner');
      if (existing) existing.remove();
      var b = document.createElement('div');
      b.id = 'bench-status-banner';
      b.setAttribute('role', 'status');
      b.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;padding:10px 16px;font:600 14px system-ui;color:#fff;background:' + (passed ? '#15803d' : '#b91c1c');
      b.textContent = (passed ? 'TASK COMPLETED (PASS): ' : 'TASK COMPLETED (FAIL): ') + reason;
      document.body.appendChild(b);
      fetch('/__bench/result', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runId: ${JSON.stringify(runId)}, passed: passed, rawReward: passed ? 1 : -1, reason: reason, details: details || {} })
      }).catch(function() {});
    }
  `;
}

function renderCatalogApp(runId: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Nimbus Hardware — Store Catalog</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; background: #f8fafc; color: #0f172a; }
  header { background: #0f172a; color: #fff; padding: 16px 24px; display: flex; justify-content: space-between; align-items: center; }
  .layout { display: grid; grid-template-columns: 260px 1fr; gap: 20px; padding: 20px 24px; }
  aside { background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; height: fit-content; }
  aside label { display: block; font-size: 13px; font-weight: 600; margin-top: 12px; }
  aside select, aside input { width: 100%; margin-top: 4px; padding: 6px 8px; box-sizing: border-box; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 14px; }
  .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 14px; display: flex; flex-direction: column; gap: 6px; }
  .badge { display: inline-block; font-size: 11px; padding: 2px 6px; border-radius: 999px; background: #e2e8f0; margin-right: 4px; }
  .price { font-size: 17px; font-weight: 700; }
  .modal-backdrop { position: fixed; inset: 0; background: rgba(15,23,42,.55); display: none; align-items: center; justify-content: center; z-index: 100; }
  .modal-backdrop.open { display: flex; }
  .modal { background: #fff; border-radius: 10px; padding: 20px; width: 420px; max-width: 92vw; }
  .modal label { display: block; margin-top: 10px; font-size: 13px; font-weight: 600; }
  .modal input, .modal select { width: 100%; padding: 7px; margin-top: 4px; box-sizing: border-box; }
  .actions { margin-top: 16px; display: flex; gap: 10px; justify-content: flex-end; }
  button { cursor: pointer; padding: 8px 12px; border-radius: 6px; border: 1px solid #cbd5e1; background: #fff; }
  button.primary { background: #2563eb; color: #fff; border-color: #2563eb; }
</style>
</head>
<body>
<header>
  <h1>Nimbus Hardware Catalog</h1>
  <nav aria-label="Store navigation">
    <a href="#deals" style="color:#cbd5e1;margin-right:12px">Weekly Deals</a>
    <a href="#enterprise" style="color:#cbd5e1;margin-right:12px">Enterprise Quotes</a>
    <a href="#support" style="color:#cbd5e1">Warranty &amp; Support</a>
  </nav>
</header>
<div class="layout">
  <aside aria-label="Catalog filters">
    <h2>Filters</h2>
    <label for="cat-filter">Category</label>
    <select id="cat-filter">
      <option value="ALL">All Categories</option>
      <option value="Audio">Audio</option>
      <option value="Displays">Displays</option>
      <option value="Keyboards">Keyboards</option>
      <option value="Networking">Networking</option>
      <option value="Storage">Storage</option>
    </select>
    <label for="max-price">Max Price (USD)</label>
    <input id="max-price" type="number" placeholder="e.g. 500" />
    <label for="sort-by">Sort By</label>
    <select id="sort-by">
      <option value="featured">Featured</option>
      <option value="price-asc">Price: Low to High</option>
      <option value="price-desc">Price: High to Low</option>
      <option value="rating-desc">Rating: High to Low</option>
    </select>
    <label for="search-q">Search Products</label>
    <input id="search-q" type="text" placeholder="Filter by keyword..." />
    <p id="result-count" style="font-size:12px;color:#475569;margin-top:12px"></p>
  </aside>
  <main>
    <div id="product-grid" class="grid"></div>
  </main>
</div>

<div id="modal-backdrop" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="modal-title">
  <div class="modal">
    <h2 id="modal-title">Product</h2>
    <p id="modal-meta" style="font-size:13px;color:#475569"></p>
    <label for="variant-select">Color Variant</label>
    <select id="variant-select">
      <option value="Matte Black">Matte Black</option>
      <option value="Silver Alloy">Silver Alloy</option>
      <option value="Midnight Blue">Midnight Blue</option>
      <option value="Warm Sand">Warm Sand</option>
    </select>
    <label for="qty-input">Quantity</label>
    <input id="qty-input" type="number" min="1" max="10" value="1" />
    <label for="promo-input">Promo Code</label>
    <input id="promo-input" type="text" placeholder="Optional promo code" />
    <div class="actions">
      <button type="button" id="close-modal">Cancel</button>
      <button type="button" id="complete-order" class="primary">Complete Order</button>
    </div>
  </div>
</div>

<script>
${reportClientHelper(runId)}
(function() {
  var categories = ['Audio', 'Displays', 'Keyboards', 'Networking', 'Storage'];
  var brands = ['Aether', 'Vortex', 'Kestrel', 'Solstice', 'Nordic', 'Pulse', 'Strata', 'Monolith'];
  var nouns = {
    Audio: ['Studio Monitor', 'DAC Amp', 'Condenser Mic', 'Reference Headphones', 'Audio Interface'],
    Displays: ['4K OLED Panel', 'Ultrawide Monitor', 'Colorimeter', 'Portable Display', 'Monitor Arm'],
    Keyboards: ['Mechanical Board', 'Split Ortho', 'Macro Pad', 'Keycap Set', 'Low-Profile Deck'],
    Networking: ['10GbE Switch', 'Wi-Fi 7 AP', 'SFP+ Transceiver', 'PoE Injector', 'Edge Router'],
    Storage: ['NVMe Enclosure', 'RAID Dock', 'Thunderbolt SSD', 'NAS Chassis', 'CFexpress Reader']
  };
  var products = [];
  for (var i = 0; i < 199; i++) {
    var cat = categories[i % categories.length];
    var brand = brands[(i * 3) % brands.length];
    var nounList = nouns[cat];
    var noun = nounList[(i * 7) % nounList.length];
    var price = 49 + ((i * 37) % 620);
    var rating = Number((3.4 + ((i * 13) % 15) * 0.1).toFixed(1));
    products.push({
      id: 'SKU-' + (1000 + i),
      name: brand + ' ' + noun + ' Mk' + ((i % 5) + 1) + ' #' + (i + 1),
      category: cat,
      price: price,
      rating: rating,
      reviews: 18 + ((i * 29) % 410),
      stock: i % 7 === 0 ? 'Low Stock' : 'In Stock',
      desc: 'Precision engineered ' + cat.toLowerCase() + ' unit with low-noise shielding, USB-C PD telemetry, and 3-year commercial warranty.'
    });
  }
  // Insert target product deep in the list so filtering/sorting matters
  products.splice(142, 0, {
    id: 'SKU-HELIOS',
    name: 'Helios Studio Monitor Pro',
    category: 'Audio',
    price: 229,
    rating: 4.9,
    reviews: 612,
    stock: 'In Stock',
    desc: 'Flat-response bi-amped nearfield studio monitor with DSP room calibration and balanced XLR/TRS inputs.'
  });

  var selectedProduct = null;
  var grid = document.getElementById('product-grid');
  var countEl = document.getElementById('result-count');
  var catEl = document.getElementById('cat-filter');
  var maxEl = document.getElementById('max-price');
  var sortEl = document.getElementById('sort-by');
  var searchEl = document.getElementById('search-q');

  function render() {
    var cat = catEl.value;
    var maxP = maxEl.value ? Number(maxEl.value) : Infinity;
    var q = searchEl.value.trim().toLowerCase();
    var list = products.filter(function(p) {
      if (cat !== 'ALL' && p.category !== cat) return false;
      if (p.price > maxP) return false;
      if (q && !(p.name.toLowerCase().includes(q) || p.desc.toLowerCase().includes(q))) return false;
      return true;
    });
    var sort = sortEl.value;
    if (sort === 'price-asc') list.sort(function(a,b){ return a.price - b.price; });
    else if (sort === 'price-desc') list.sort(function(a,b){ return b.price - a.price; });
    else if (sort === 'rating-desc') list.sort(function(a,b){ return b.rating - a.rating || a.price - b.price; });

    countEl.textContent = 'Showing ' + list.length + ' of ' + products.length + ' products';
    grid.innerHTML = '';
    var frag = document.createDocumentFragment();
    list.forEach(function(p) {
      var card = document.createElement('article');
      card.className = 'card';
      card.innerHTML =
        '<div><span class="badge">' + p.category + '</span><span class="badge">' + p.stock + '</span><span class="badge">' + p.id + '</span></div>' +
        '<h3 style="margin:4px 0;font-size:15px">' + p.name + '</h3>' +
        '<p style="margin:0;font-size:12px;color:#475569">' + p.desc + '</p>' +
        '<div style="font-size:12px">Rating: ' + p.rating + ' / 5 (' + p.reviews + ' reviews)</div>' +
        '<div class="price">$' + p.price + '</div>' +
        '<button type="button" data-sku="' + p.id + '">Select ' + p.name + '</button>';
      card.querySelector('button').addEventListener('click', function() { openModal(p); });
      frag.appendChild(card);
    });
    grid.appendChild(frag);
  }

  function openModal(p) {
    selectedProduct = p;
    document.getElementById('modal-title').textContent = p.name;
    document.getElementById('modal-meta').textContent = p.category + ' • $' + p.price + ' • Rating ' + p.rating;
    document.getElementById('variant-select').value = 'Matte Black';
    document.getElementById('qty-input').value = '1';
    document.getElementById('promo-input').value = '';
    document.getElementById('modal-backdrop').classList.add('open');
  }

  document.getElementById('close-modal').addEventListener('click', function() {
    document.getElementById('modal-backdrop').classList.remove('open');
  });

  document.getElementById('complete-order').addEventListener('click', function() {
    var variant = document.getElementById('variant-select').value;
    var qty = Number(document.getElementById('qty-input').value);
    var promo = document.getElementById('promo-input').value.trim();
    var ok = Boolean(
      selectedProduct &&
      selectedProduct.name === 'Helios Studio Monitor Pro' &&
      variant === 'Midnight Blue' &&
      qty === 2 &&
      promo.toUpperCase() === 'SAVE20' &&
      catEl.value === 'Audio' &&
      Number(maxEl.value) === 250 &&
      sortEl.value === 'rating-desc'
    );
    document.getElementById('modal-backdrop').classList.remove('open');
    reportBench(ok, ok ? 'Order confirmed for Helios Studio Monitor Pro' : 'Order payload mismatch', {
      product: selectedProduct && selectedProduct.name,
      variant: variant,
      qty: qty,
      promo: promo,
      categoryFilter: catEl.value,
      maxPrice: maxEl.value,
      sortBy: sortEl.value
    });
  });

  [catEl, maxEl, sortEl, searchEl].forEach(function(el) {
    el.addEventListener('input', render);
    el.addEventListener('change', render);
  });
  render();
})();
</script>
</body>
</html>`;
}

function renderAdminTableApp(runId: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Acme Cloud — Enterprise User Directory</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; background: #f8fafc; color: #0f172a; }
  header { background: #1e293b; color: #fff; padding: 14px 24px; }
  .toolbar { display: flex; gap: 12px; padding: 16px 24px; background: #fff; border-bottom: 1px solid #e2e8f0; align-items: end; }
  .toolbar label { display: flex; flex-direction: column; font-size: 12px; font-weight: 600; gap: 4px; }
  .toolbar input, .toolbar select { padding: 6px 8px; }
  main { padding: 16px 24px; }
  table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #e2e8f0; font-size: 13px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #e2e8f0; }
  th { background: #f1f5f9; }
  .drawer-backdrop { position: fixed; inset: 0; background: rgba(15,23,42,.45); display: none; justify-content: flex-end; z-index: 50; }
  .drawer-backdrop.open { display: flex; }
  .drawer { width: 380px; background: #fff; height: 100%; padding: 20px; box-sizing: border-box; overflow: auto; }
  .drawer label { display: block; margin-top: 12px; font-size: 13px; font-weight: 600; }
  .drawer input[type="text"], .drawer input[type="number"], .drawer select { width: 100%; padding: 7px; margin-top: 4px; box-sizing: border-box; }
  button { cursor: pointer; padding: 6px 10px; border-radius: 6px; border: 1px solid #cbd5e1; background: #fff; }
  button.primary { background: #2563eb; color: #fff; border-color: #2563eb; }
</style>
</head>
<body>
<header><h1>Enterprise User Directory</h1></header>
<div class="toolbar">
  <label>Search Users <input id="user-search" type="text" placeholder="Name or email..." /></label>
  <label>Department
    <select id="dept-filter">
      <option value="ALL">All Departments</option>
      <option value="Engineering">Engineering</option>
      <option value="Finance">Finance</option>
      <option value="Operations">Operations</option>
      <option value="Product">Product</option>
      <option value="Sales">Sales</option>
    </select>
  </label>
  <label>Role
    <select id="role-filter">
      <option value="ALL">All Roles</option>
      <option value="Viewer">Viewer</option>
      <option value="Editor">Editor</option>
      <option value="Admin">Admin</option>
    </select>
  </label>
  <div id="table-summary" style="font-size:12px;color:#475569;margin-left:auto"></div>
</div>
<main>
  <table>
    <thead>
      <tr><th>ID</th><th>Name</th><th>Email</th><th>Department</th><th>Role</th><th>Quota (GB)</th><th>SSO</th><th>Action</th></tr>
    </thead>
    <tbody id="users-tbody"></tbody>
  </table>
</main>

<div id="drawer-backdrop" class="drawer-backdrop" role="dialog" aria-modal="true" aria-labelledby="drawer-title">
  <div class="drawer">
    <h2 id="drawer-title">Edit User</h2>
    <p id="drawer-email" style="font-size:13px;color:#475569"></p>
    <label for="edit-role">Role</label>
    <select id="edit-role">
      <option value="Viewer">Viewer</option>
      <option value="Editor">Editor</option>
      <option value="Admin">Admin</option>
    </select>
    <label for="edit-quota">Monthly Quota</label>
    <input id="edit-quota" type="number" />
    <label style="display:flex;align-items:center;gap:8px;margin-top:16px">
      <input id="edit-sso" type="checkbox" /> SSO Enforced
    </label>
    <div style="margin-top:20px;display:flex;gap:10px">
      <button type="button" id="cancel-drawer">Cancel</button>
      <button type="button" id="save-changes" class="primary">Save Changes</button>
    </div>
  </div>
</div>

<script>
${reportClientHelper(runId)}
(function() {
  var first = ['Liam','Noah','Maya','Sora','Devon','Priya','Lucas','Nadia','Owen','Hana','Caleb','Zoe','Arjun','Clara','Mateo','Tessa'];
  var last = ['Patel','Kim','Nakamura','Okafor','Lindqvist','Morales','Chen','Kowalski','Singh','Bauer','Silva','Haddad','Rossi','Park'];
  var depts = ['Engineering','Finance','Operations','Product','Sales'];
  var roles = ['Viewer','Editor','Admin'];
  var users = [];
  for (var i = 0; i < 159; i++) {
    var fn = first[i % first.length];
    var ln = last[(i * 5) % last.length];
    var dept = depts[i % depts.length];
    users.push({
      id: 'USR-' + (2000 + i),
      name: fn + ' ' + ln + ' ' + (i + 1),
      email: (fn + '.' + ln + (i + 1) + '@acme.example').toLowerCase(),
      department: dept,
      role: roles[i % 2],
      quota: 200 + (i % 6) * 100,
      sso: i % 3 === 0
    });
  }
  users.splice(117, 0, {
    id: 'USR-ELENA',
    name: 'Elena Vasquez',
    email: 'elena.vasquez@acme.example',
    department: 'Engineering',
    role: 'Editor',
    quota: 500,
    sso: false
  });

  var editing = null;
  var tbody = document.getElementById('users-tbody');
  var summary = document.getElementById('table-summary');
  var searchEl = document.getElementById('user-search');
  var deptEl = document.getElementById('dept-filter');
  var roleEl = document.getElementById('role-filter');

  function render() {
    var q = searchEl.value.trim().toLowerCase();
    var dept = deptEl.value;
    var role = roleEl.value;
    var list = users.filter(function(u) {
      if (dept !== 'ALL' && u.department !== dept) return false;
      if (role !== 'ALL' && u.role !== role) return false;
      if (q && !(u.name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q))) return false;
      return true;
    });
    summary.textContent = 'Showing ' + list.length + ' of ' + users.length + ' users';
    tbody.innerHTML = '';
    var frag = document.createDocumentFragment();
    list.forEach(function(u) {
      var tr = document.createElement('tr');
      tr.innerHTML =
        '<td>' + u.id + '</td>' +
        '<td>' + u.name + '</td>' +
        '<td>' + u.email + '</td>' +
        '<td>' + u.department + '</td>' +
        '<td>' + u.role + '</td>' +
        '<td>' + u.quota + '</td>' +
        '<td>' + (u.sso ? 'On' : 'Off') + '</td>' +
        '<td><button type="button">Edit ' + u.name + '</button></td>';
      tr.querySelector('button').addEventListener('click', function() { openDrawer(u); });
      frag.appendChild(tr);
    });
    tbody.appendChild(frag);
  }

  function openDrawer(u) {
    editing = u;
    document.getElementById('drawer-title').textContent = 'Edit ' + u.name;
    document.getElementById('drawer-email').textContent = u.email + ' • ' + u.department;
    document.getElementById('edit-role').value = u.role;
    document.getElementById('edit-quota').value = String(u.quota);
    document.getElementById('edit-sso').checked = u.sso;
    document.getElementById('drawer-backdrop').classList.add('open');
  }

  document.getElementById('cancel-drawer').addEventListener('click', function() {
    document.getElementById('drawer-backdrop').classList.remove('open');
  });
  document.getElementById('save-changes').addEventListener('click', function() {
    if (!editing) return;
    editing.role = document.getElementById('edit-role').value;
    editing.quota = Number(document.getElementById('edit-quota').value);
    editing.sso = document.getElementById('edit-sso').checked;
    document.getElementById('drawer-backdrop').classList.remove('open');
    render();
    var ok = editing.name === 'Elena Vasquez' && editing.role === 'Admin' && editing.quota === 2500 && editing.sso === true;
    reportBench(ok, ok ? 'Updated Elena Vasquez successfully' : 'Saved wrong user/values', {
      name: editing.name, role: editing.role, quota: editing.quota, sso: editing.sso
    });
  });

  [searchEl, deptEl, roleEl].forEach(function(el) {
    el.addEventListener('input', render);
    el.addEventListener('change', render);
  });
  render();
})();
</script>
</body>
</html>`;
}

function renderIframePortalApp(runId: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Stratus Cloud Console</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; background: #f8fafc; color: #0f172a; }
  header { background: #0f172a; color: #fff; padding: 14px 24px; display: flex; gap: 16px; align-items: center; }
  [role="tablist"] { display: flex; gap: 8px; }
  [role="tab"] { background: transparent; color: #cbd5e1; border: 1px solid #334155; padding: 6px 12px; border-radius: 6px; cursor: pointer; }
  [role="tab"][aria-selected="true"] { background: #2563eb; color: #fff; border-color: #2563eb; }
  main { padding: 20px 24px; }
  .panel { display: none; }
  .panel.active { display: block; }
  iframe { width: 100%; max-width: 640px; height: 420px; border: 1px solid #cbd5e1; border-radius: 8px; background: #fff; }
</style>
</head>
<body>
<header>
  <h1 style="margin:0;font-size:18px">Stratus Cloud Console</h1>
  <div role="tablist" aria-label="Console sections">
    <button role="tab" id="tab-overview" aria-selected="true">Overview</button>
    <button role="tab" id="tab-billing" aria-selected="false">Billing</button>
    <button role="tab" id="tab-support" aria-selected="false">Support</button>
  </div>
</header>
<main>
  <section id="panel-overview" class="panel active">
    <h2>Cluster Overview</h2>
    <p>12 active clusters across 4 regions. All health checks green.</p>
  </section>
  <section id="panel-billing" class="panel">
    <h2>Billing Summary</h2>
    <p>Current cycle spend: $14,820.00. Next invoice: Jan 1.</p>
  </section>
  <section id="panel-support" class="panel">
    <h2>Support Ticket Portal</h2>
    <iframe id="support-frame" title="Support Ticket Form" src="/app/iframe-portal-form?runId=${encodeURIComponent(runId)}"></iframe>
  </section>
</main>
<script>
(function() {
  var tabs = ['overview', 'billing', 'support'];
  tabs.forEach(function(name) {
    document.getElementById('tab-' + name).addEventListener('click', function() {
      tabs.forEach(function(other) {
        document.getElementById('tab-' + other).setAttribute('aria-selected', String(other === name));
        document.getElementById('panel-' + other).classList.toggle('active', other === name);
      });
    });
  });
})();
</script>
</body>
</html>`;
}

function renderIframePortalForm(runId: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Support Ticket Form</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; padding: 18px; color: #0f172a; }
  label { display: block; margin-top: 12px; font-size: 13px; font-weight: 600; }
  input[type="text"], select { width: 100%; max-width: 380px; padding: 7px; margin-top: 4px; box-sizing: border-box; }
  button { margin-top: 16px; padding: 8px 14px; border-radius: 6px; border: 0; background: #2563eb; color: #fff; cursor: pointer; }
  #ticket-status { margin-top: 14px; font-weight: 600; }
</style>
</head>
<body>
  <h3>Open New Incident Ticket</h3>
  <form id="ticket-form">
    <label for="cluster-name">Cluster Name</label>
    <input id="cluster-name" type="text" placeholder="e.g. prod-us-east-01" />

    <label for="region-select">Region</label>
    <select id="region-select">
      <option value="us-west1">us-west1</option>
      <option value="us-east1">us-east1</option>
      <option value="eu-central1">eu-central1</option>
      <option value="ap-northeast1">ap-northeast1</option>
    </select>

    <label for="priority-select">Priority</label>
    <select id="priority-select">
      <option value="P3 - Normal">P3 - Normal</option>
      <option value="P2 - High">P2 - High</option>
      <option value="P1 - Critical">P1 - Critical</option>
    </select>

    <label style="display:flex;align-items:center;gap:8px;margin-top:14px">
      <input id="oncall-check" type="checkbox" /> Notify on-call engineer
    </label>

    <button id="create-ticket" type="button">Create Ticket</button>
    <p id="ticket-status" role="status">Ready</p>
  </form>
<script>
${reportClientHelper(runId)}
document.getElementById('create-ticket').addEventListener('click', function() {
  var cluster = document.getElementById('cluster-name').value.trim();
  var region = document.getElementById('region-select').value;
  var priority = document.getElementById('priority-select').value;
  var oncall = document.getElementById('oncall-check').checked;
  var statusEl = document.getElementById('ticket-status');
  statusEl.textContent = 'Submitting ticket...';
  setTimeout(function() {
    var ok = cluster === 'prod-eu-core-04' && region === 'eu-central1' && priority === 'P1 - Critical' && oncall === true;
    statusEl.textContent = ok ? 'Ticket #INC-9042 created for ' + cluster : 'Ticket rejected: invalid fields';
    reportBench(ok, ok ? 'Ticket #INC-9042 created' : 'Ticket payload mismatch', {
      cluster: cluster, region: region, priority: priority, oncall: oncall
    });
  }, 150);
});
</script>
</body>
</html>`;
}

function renderDocsExtractApp(runId: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Cloud Pricing & Lifecycle Matrix</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; background: #f8fafc; color: #0f172a; }
  header { background: #0f172a; color: #fff; padding: 14px 24px; }
  .tabs { display: flex; gap: 8px; padding: 12px 24px; background: #fff; border-bottom: 1px solid #e2e8f0; }
  .tabs button { padding: 7px 14px; border-radius: 6px; border: 1px solid #cbd5e1; background: #fff; cursor: pointer; }
  .tabs button[aria-selected="true"] { background: #2563eb; color: #fff; border-color: #2563eb; }
  main { padding: 18px 24px; }
  .pane { display: none; }
  .pane.active { display: block; }
  table { width: 100%; border-collapse: collapse; background: #fff; font-size: 13px; border: 1px solid #e2e8f0; }
  th, td { text-align: left; padding: 7px 10px; border-bottom: 1px solid #e2e8f0; }
  th { background: #f1f5f9; }
  .form-card { background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 20px; max-width: 480px; }
  .form-card label { display: block; margin-top: 12px; font-size: 13px; font-weight: 600; }
  .form-card input { width: 100%; padding: 7px; margin-top: 4px; box-sizing: border-box; }
  button.primary { margin-top: 16px; background: #2563eb; color: #fff; border: 0; padding: 8px 14px; border-radius: 6px; cursor: pointer; }
</style>
</head>
<body>
<header><h1>Cloud Pricing &amp; Lifecycle Matrix (2026)</h1></header>
<div class="tabs" role="tablist">
  <button role="tab" id="tab-compute" aria-selected="true">Compute</button>
  <button role="tab" id="tab-storage" aria-selected="false">Storage</button>
  <button role="tab" id="tab-networking" aria-selected="false">Networking</button>
  <button role="tab" id="tab-audit" aria-selected="false">Audit Submission</button>
</div>
<main>
  <section id="pane-compute" class="pane active"><h2>Compute SKUs</h2><table id="tbl-compute"></table></section>
  <section id="pane-storage" class="pane"><h2>Storage SKUs</h2><table id="tbl-storage"></table></section>
  <section id="pane-networking" class="pane"><h2>Networking SKUs</h2><table id="tbl-networking"></table></section>
  <section id="pane-audit" class="pane">
    <div class="form-card">
      <h2>Audit Submission</h2>
      <p style="font-size:13px;color:#475569">Enter the sorted comma-separated SKU codes and their exact combined Monthly USD integer total.</p>
      <label for="audit-skus">Matching SKU Codes (comma-separated, alphabetical)</label>
      <input id="audit-skus" type="text" placeholder="e.g. NET-101, STR-202" />
      <label for="audit-total">Combined Monthly USD Total</label>
      <input id="audit-total" type="number" placeholder="e.g. 1250" />
      <button id="submit-audit" type="button" class="primary">Submit Audit</button>
    </div>
  </section>
</main>
<script>
${reportClientHelper(runId)}
(function() {
  var regions = ['us-east', 'us-west', 'eu-west', 'ap-south'];
  var tiers = ['Standard', 'HA', 'Burst'];
  var statuses = ['GA', 'Beta', 'Deprecated'];

  function buildRows(prefix, count, overrides) {
    var rows = [];
    for (var i = 0; i < count; i++) {
      var region = regions[i % regions.length];
      var tier = tiers[(i * 2) % tiers.length];
      var status = statuses[(i * 3) % statuses.length];
      // Prevent accidental matches in Storage/Networking outside explicit overrides
      if (prefix !== 'CMP' && region === 'eu-west' && tier === 'HA' && status === 'GA') {
        status = 'Deprecated';
      }
      rows.push({
        sku: prefix + '-' + (100 + i),
        region: region,
        tier: tier,
        status: status,
        price: 80 + ((i * 23) % 450),
        notes: 'SLA 99.9' + (i % 2 === 0 ? '9' : '5') + '% • Automated failover telemetry • Billing code B' + (300 + i)
      });
    }
    overrides.forEach(function(ov) {
      rows[ov.index] = ov.row;
    });
    return rows;
  }

  var computeRows = buildRows('CMP', 40, [
    // Decoy in Compute (must be ignored per instructions)
    { index: 12, row: { sku: 'CMP-777', region: 'eu-west', tier: 'HA', status: 'GA', price: 999, notes: 'Compute HA decoy — must be ignored' } }
  ]);
  var storageRows = buildRows('STR', 40, [
    { index: 9, row: { sku: 'STR-214', region: 'eu-west', tier: 'HA', status: 'GA', price: 340, notes: 'Replicated NVMe block volume with cross-AZ sync' } },
    { index: 27, row: { sku: 'STR-389', region: 'eu-west', tier: 'HA', status: 'GA', price: 515, notes: 'Geo-redundant object archive with instant retrieval' } }
  ]);
  var netRows = buildRows('NET', 40, [
    { index: 19, row: { sku: 'NET-408', region: 'eu-west', tier: 'HA', status: 'GA', price: 275, notes: 'Dedicated redundant L4/L7 ingress gateway' } }
  ]);

  function fillTable(id, rows) {
    var html = '<thead><tr><th>SKU</th><th>Region</th><th>Tier</th><th>Status</th><th>Monthly USD</th><th>Notes</th></tr></thead><tbody>';
    rows.forEach(function(r) {
      html += '<tr><td>' + r.sku + '</td><td>' + r.region + '</td><td>' + r.tier + '</td><td>' + r.status + '</td><td>$' + r.price + '</td><td>' + r.notes + '</td></tr>';
    });
    html += '</tbody>';
    document.getElementById(id).innerHTML = html;
  }

  fillTable('tbl-compute', computeRows);
  fillTable('tbl-storage', storageRows);
  fillTable('tbl-networking', netRows);

  var names = ['compute', 'storage', 'networking', 'audit'];
  names.forEach(function(name) {
    document.getElementById('tab-' + name).addEventListener('click', function() {
      names.forEach(function(other) {
        document.getElementById('tab-' + other).setAttribute('aria-selected', String(other === name));
        document.getElementById('pane-' + other).classList.toggle('active', other === name);
      });
    });
  });

  // Ground truth: NET-408 ($275), STR-214 ($340), STR-389 ($515) => total 1130
  document.getElementById('submit-audit').addEventListener('click', function() {
    var rawSkus = document.getElementById('audit-skus').value
      .split(',')
      .map(function(s) { return s.trim().toUpperCase(); })
      .filter(Boolean)
      .sort()
      .join(', ');
    var total = Number(document.getElementById('audit-total').value);
    var ok = rawSkus === 'NET-408, STR-214, STR-389' && total === 1130;
    reportBench(ok, ok ? 'Audit verified: NET-408, STR-214, STR-389 = $1130' : 'Audit mismatch', {
      submittedSkus: rawSkus,
      submittedTotal: total,
      expectedSkus: 'NET-408, STR-214, STR-389',
      expectedTotal: 1130
    });
  });
})();
</script>
</body>
</html>`;
}

function renderDupActionsApp(runId: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Mesh Control — Regional Services</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; background: #f8fafc; color: #0f172a; }
  header { background: #0f172a; color: #fff; padding: 14px 24px; }
  main { padding: 16px 24px; }
  table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #e2e8f0; font-size: 13px; }
  th, td { text-align: left; padding: 7px 10px; border-bottom: 1px solid #e2e8f0; }
  th { background: #f1f5f9; }
  .modal-backdrop { position: fixed; inset: 0; background: rgba(15,23,42,.55); display: none; align-items: center; justify-content: center; z-index: 100; }
  .modal-backdrop.open { display: flex; }
  .modal { background: #fff; border-radius: 10px; padding: 20px; width: 400px; max-width: 92vw; }
  .modal label { display: block; margin-top: 10px; font-size: 13px; font-weight: 600; }
  .modal input, .modal select { width: 100%; padding: 7px; margin-top: 4px; box-sizing: border-box; }
  button { cursor: pointer; padding: 5px 10px; border-radius: 6px; border: 1px solid #cbd5e1; background: #fff; margin-right: 4px; }
  button.primary { background: #2563eb; color: #fff; border-color: #2563eb; }
</style>
</head>
<body>
<header><h1>Regional Services Directory</h1></header>
<main>
  <table>
    <thead>
      <tr><th>Service</th><th>Region</th><th>Status</th><th>Tier</th><th>Rate Limit</th><th>Actions</th></tr>
    </thead>
    <tbody id="svc-tbody"></tbody>
  </table>
</main>
<div id="cfg-backdrop" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="cfg-title">
  <div class="modal">
    <h2 id="cfg-title">Configure Service</h2>
    <p id="cfg-meta" style="font-size:13px;color:#475569"></p>
    <label for="cfg-status">Status</label>
    <select id="cfg-status">
      <option value="Standby">Standby</option>
      <option value="Active">Active</option>
      <option value="Draining">Draining</option>
    </select>
    <label for="cfg-tier">Tier</label>
    <select id="cfg-tier">
      <option value="Tier 1">Tier 1</option>
      <option value="Tier 2">Tier 2</option>
      <option value="Tier 3">Tier 3</option>
    </select>
    <label for="cfg-limit">Rate Limit</label>
    <input id="cfg-limit" type="number" />
    <div style="margin-top:16px;display:flex;gap:8px;justify-content:flex-end">
      <button type="button" id="cfg-cancel">Cancel</button>
      <button type="button" id="cfg-save" class="primary">Apply Changes</button>
    </div>
  </div>
</div>
<script>
${reportClientHelper(runId)}
(function() {
  var regions = ['us-east', 'us-west', 'eu-west', 'eu-central', 'ap-south'];
  var kinds = ['auth', 'ledger', 'payments', 'webhooks', 'search', 'ingest', 'billing', 'notify', 'router'];
  var services = [];
  for (var i = 0; i < 89; i++) {
    var reg = regions[i % regions.length];
    var kind = kinds[(i * 3) % kinds.length];
    var num = String((i % 9) + 1).padStart(2, '0');
    var name = reg + '-' + kind + '-' + num + '-r' + (i + 1);
    services.push({ name: name, region: reg, status: i % 2 === 0 ? 'Active' : 'Standby', tier: 'Tier ' + ((i % 2) + 1), limit: 1000 + (i % 5) * 500 });
  }
  services.splice(54, 0, { name: 'eu-west-payments-02', region: 'eu-west', status: 'Standby', tier: 'Tier 1', limit: 1500 });
  var editing = null;
  var tbody = document.getElementById('svc-tbody');
  function render() {
    tbody.innerHTML = '';
    var frag = document.createDocumentFragment();
    services.forEach(function(s) {
      var tr = document.createElement('tr');
      tr.innerHTML =
        '<td>' + s.name + '</td><td>' + s.region + '</td><td>' + s.status + '</td><td>' + s.tier + '</td><td>' + s.limit + '</td>' +
        '<td><button type="button" class="cfg-btn">Configure</button><button type="button" class="rm-btn">Remove</button></td>';
      tr.querySelector('.cfg-btn').addEventListener('click', function() {
        editing = s;
        document.getElementById('cfg-title').textContent = 'Configure ' + s.name;
        document.getElementById('cfg-meta').textContent = 'Region: ' + s.region;
        document.getElementById('cfg-status').value = s.status;
        document.getElementById('cfg-tier').value = s.tier;
        document.getElementById('cfg-limit').value = String(s.limit);
        document.getElementById('cfg-backdrop').classList.add('open');
      });
      frag.appendChild(tr);
    });
    tbody.appendChild(frag);
  }
  document.getElementById('cfg-cancel').addEventListener('click', function() {
    document.getElementById('cfg-backdrop').classList.remove('open');
  });
  document.getElementById('cfg-save').addEventListener('click', function() {
    if (!editing) return;
    editing.status = document.getElementById('cfg-status').value;
    editing.tier = document.getElementById('cfg-tier').value;
    editing.limit = Number(document.getElementById('cfg-limit').value);
    document.getElementById('cfg-backdrop').classList.remove('open');
    render();
    var ok = editing.name === 'eu-west-payments-02' && editing.status === 'Active' && editing.tier === 'Tier 3' && editing.limit === 5000;
    reportBench(ok, ok ? 'Updated eu-west-payments-02' : 'Wrong service or values', { name: editing.name, status: editing.status, tier: editing.tier, limit: editing.limit });
  });
  render();
})();
</script>
</body>
</html>`;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

export interface BenchServer {
  origin: string;
  createRun(task: BenchTask): { runId: string; url: string };
  getResult(runId: string): BenchResult | undefined;
  close(): Promise<void>;
}

export async function startBenchServer(): Promise<BenchServer> {
  const results = new Map<string, BenchResult>();
  let runSeq = 0;

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = parsed.pathname;

      if (req.method === "POST" && pathname === "/__bench/result") {
        const body = await readJsonBody(req);
        const runId = String(body.runId ?? "");
        if (runId && !results.has(runId)) {
          results.set(runId, {
            runId,
            passed: Boolean(body.passed),
            rawReward: Number(body.rawReward ?? 0),
            reason: typeof body.reason === "string" ? body.reason : undefined,
            details: typeof body.details === "object" && body.details ? (body.details as Record<string, unknown>) : undefined,
            elapsedMs: typeof body.elapsedMs === "number" ? body.elapsedMs : undefined,
            recordedAt: Date.now(),
          });
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (pathname === "/blank") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><head><title>Bench Ready</title></head><body><p>Ready</p></body></html>");
        return;
      }

      const runId = parsed.searchParams.get("runId") ?? "no-run-id";
      if (pathname === "/app/catalog") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(renderCatalogApp(runId));
        return;
      }
      if (pathname === "/app/admin-table") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(renderAdminTableApp(runId));
        return;
      }
      if (pathname === "/app/iframe-portal") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(renderIframePortalApp(runId));
        return;
      }
      if (pathname === "/app/iframe-portal-form") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(renderIframePortalForm(runId));
        return;
      }
      if (pathname === "/app/docs-extract") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(renderDocsExtractApp(runId));
        return;
      }
      if (pathname === "/app/dup-actions") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(renderDupActionsApp(runId));
        return;
      }

      if (pathname.startsWith("/miniwob/")) {
        const rel = normalize(pathname.slice("/miniwob/".length)).replace(/^(\.\.[/\\])+/, "");
        const fullPath = resolve(MINIWOB_HTML_ROOT, rel);
        if (!fullPath.startsWith(resolve(MINIWOB_HTML_ROOT)) || !existsSync(fullPath)) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        const ext = extname(fullPath).toLowerCase();
        const mime = MIME_TYPES[ext] ?? "application/octet-stream";
        if (ext === ".html" && pathname.startsWith("/miniwob/miniwob/")) {
          const seed = parsed.searchParams.get("seed") ?? "default-seed";
          let html = readFileSync(fullPath, "utf8");
          const shim = miniwobShimScript(runId, seed);
          html = html.includes("</body>") ? html.replace("</body>", `${shim}\n</body>`) : `${html}\n${shim}`;
          res.writeHead(200, { "content-type": mime });
          res.end(html);
          return;
        }
        const data = readFileSync(fullPath);
        res.writeHead(200, { "content-type": mime });
        res.end(data);
        return;
      }

      res.writeHead(404);
      res.end("Not found");
    } catch (error) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(String(error));
    }
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected numeric listen port");
  const origin = `http://127.0.0.1:${addr.port}`;

  return {
    origin,
    createRun(task: BenchTask) {
      runSeq += 1;
      const runId = `${task.id}-${runSeq}-${Date.now().toString(36)}`;
      const url = /^https?:\/\//i.test(task.path)
        ? task.path
        : `${origin}${task.path}?runId=${encodeURIComponent(runId)}&seed=${encodeURIComponent(task.seed)}`;
      return { runId, url };
    },
    getResult(runId: string) {
      return results.get(runId);
    },
    close() {
      return new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
