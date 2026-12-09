//! Batched CDP DOM element hit-testing for collaboration marks (comment pins,
//! arrows, rectangles, freehand strokes) and arbitrary document-coordinate queries.
//!
//! Runs inside Browsish's isolated world via `Runtime.evaluate` with zero page
//! side effects (never scrolls or mutates the DOM).

use serde_json::{Value, json};

use crate::{ChromiumError, ChromiumSession};

/// A document-coordinate target to resolve into live DOM elements.
#[derive(Debug, Clone)]
pub enum DomInspectTarget {
    /// Single point in document CSS coordinates (comment pins, text labels, point queries).
    Point {
        id: String,
        x: f32,
        y: f32,
    },
    /// Directed arrow from `(start_x, start_y)` to arrowhead tip `(tip_x, tip_y)`.
    Arrow {
        id: String,
        start_x: f32,
        start_y: f32,
        tip_x: f32,
        tip_y: f32,
    },
    /// Axis-aligned rectangle in document CSS coordinates.
    Rect {
        id: String,
        min_x: f32,
        min_y: f32,
        max_x: f32,
        max_y: f32,
    },
    /// Freehand stroke (`pen` / `highlighter`) with raw polyline points and bounding box.
    Stroke {
        id: String,
        points: Vec<[f32; 2]>,
        min_x: f32,
        min_y: f32,
        max_x: f32,
        max_y: f32,
    },
}

impl DomInspectTarget {
    fn to_json(&self) -> Value {
        match self {
            Self::Point { id, x, y } => json!({
                "mode": "point",
                "id": id,
                "x": x,
                "y": y,
            }),
            Self::Arrow {
                id,
                start_x,
                start_y,
                tip_x,
                tip_y,
            } => json!({
                "mode": "arrow",
                "id": id,
                "start_x": start_x,
                "start_y": start_y,
                "tip_x": tip_x,
                "tip_y": tip_y,
            }),
            Self::Rect {
                id,
                min_x,
                min_y,
                max_x,
                max_y,
            } => json!({
                "mode": "rect",
                "id": id,
                "min_x": min_x,
                "min_y": min_y,
                "max_x": max_x,
                "max_y": max_y,
            }),
            Self::Stroke {
                id,
                points,
                min_x,
                min_y,
                max_x,
                max_y,
            } => json!({
                "mode": "stroke",
                "id": id,
                "points": points,
                "min_x": min_x,
                "min_y": min_y,
                "max_x": max_x,
                "max_y": max_y,
            }),
        }
    }
}

/// Self-contained ES2020 function evaluated in Browsish's isolated world.
/// Takes `targets: DomInspectTarget[]` and returns `{ pageUrl, scrollX, scrollY,
/// viewportWidth, viewportHeight, documentWidth, documentHeight, results }`.
const INSPECT_ELEMENTS_FN: &str = r#"(function(targets) {
  const MAX_POINT_ELEMENTS = 6;
  const MAX_REGION_ELEMENTS = 12;
  const MAX_TEXT_CHARS = 240;
  const MAX_HTML_CHARS = 300;
  const MAX_SCAN_NODES = 8000;

  const GENERIC_CONTAINERS = new Set([
    'html', 'body', 'main', 'section', 'article', 'div', 'table', 'tbody',
    'thead', 'tfoot', 'tr', 'td', 'th', 'ul', 'ol', 'dl', 'header', 'footer',
    'nav', 'aside', 'form', 'fieldset', 'center'
  ]);

  const scrollX = window.scrollX || document.documentElement.scrollLeft || 0;
  const scrollY = window.scrollY || document.documentElement.scrollTop || 0;
  const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
  const docEl = document.documentElement;
  const bodyEl = document.body;
  const documentWidth = Math.max(
    docEl ? docEl.scrollWidth : 0,
    bodyEl ? bodyEl.scrollWidth : 0,
    viewportWidth
  );
  const documentHeight = Math.max(
    docEl ? docEl.scrollHeight : 0,
    bodyEl ? bodyEl.scrollHeight : 0,
    viewportHeight
  );

  function round1(n) {
    return Math.round(n * 10) / 10;
  }

  function cleanText(raw, limit) {
    if (!raw) return '';
    const s = String(raw).replace(/\s+/g, ' ').trim();
    if (s.length <= limit) return s;
    return s.slice(0, Math.max(0, limit - 1)).trimEnd() + '…';
  }

  function inferRole(el) {
    const explicit = el.getAttribute && el.getAttribute('role');
    if (explicit && explicit.trim()) return explicit.trim();
    const tag = (el.tagName || '').toLowerCase();
    switch (tag) {
      case 'a': return el.hasAttribute('href') ? 'link' : null;
      case 'button': return 'button';
      case 'input': {
        const t = (el.getAttribute('type') || 'text').toLowerCase();
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
        if (t === 'search') return 'searchbox';
        if (t === 'range') return 'slider';
        return 'textbox';
      }
      case 'textarea': return 'textbox';
      case 'select': return 'combobox';
      case 'img': return 'img';
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': return 'heading';
      case 'nav': return 'navigation';
      case 'main': return 'main';
      case 'li': return 'listitem';
      case 'ul': case 'ol': return 'list';
      case 'table': return 'table';
      case 'tr': return 'row';
      case 'td': return 'cell';
      case 'th': return 'columnheader';
      case 'article': return 'article';
      case 'dialog': return 'dialog';
      case 'iframe': return 'iframe';
      default: return null;
    }
  }

  function getAriaLabel(el, doc) {
    if (!el || !el.getAttribute) return '';
    const direct = el.getAttribute('aria-label');
    if (direct && direct.trim()) return cleanText(direct, 160);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = labelledBy.trim().split(/\s+/).map((id) => {
        const ref = doc.getElementById(id);
        return ref ? (ref.innerText || ref.textContent || '') : '';
      }).filter(Boolean);
      if (parts.length) return cleanText(parts.join(' '), 160);
    }
    return '';
  }

  function cssEscapeIdent(str) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(str);
    }
    return String(str).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function buildSelector(el) {
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 6) {
      const tag = (cur.tagName || '').toLowerCase();
      if (!tag) break;
      if (cur.id) {
        parts.unshift(tag + '#' + cssEscapeIdent(cur.id));
        break;
      }
      let seg = tag;
      const classes = cur.classList ? Array.from(cur.classList).filter(Boolean).slice(0, 2) : [];
      if (classes.length) {
        seg += '.' + classes.map(cssEscapeIdent).join('.');
      }
      const parent = cur.parentElement;
      if (parent) {
        let sameTag = 0;
        let idx = 0;
        for (let i = 0; i < parent.children.length; i++) {
          const sib = parent.children[i];
          if (sib.tagName === cur.tagName) {
            sameTag++;
            if (sib === cur) idx = sameTag;
          }
        }
        if (sameTag > 1) seg += ':nth-of-type(' + idx + ')';
      }
      parts.unshift(seg);
      if (tag === 'body' || tag === 'html') break;
      cur = parent;
      depth++;
    }
    return parts.join(' > ');
  }

  function outerHtmlSnippet(el) {
    try {
      const html = el.outerHTML || '';
      if (html.length <= MAX_HTML_CHARS) return html;
      const openEnd = html.indexOf('>');
      if (openEnd > 0 && openEnd < MAX_HTML_CHARS - 20) {
        const openTag = html.slice(0, openEnd + 1);
        const text = cleanText(el.innerText || el.textContent || '', Math.max(0, MAX_HTML_CHARS - openTag.length - 16));
        const tag = (el.tagName || '').toLowerCase();
        return text ? (openTag + text + '…</' + tag + '>') : (openTag + '…</' + tag + '>');
      }
      return html.slice(0, MAX_HTML_CHARS - 1) + '…';
    } catch {
      return '';
    }
  }

  function serializeElement(el, offsetX, offsetY, meta) {
    const tag = (el.tagName || '').toLowerCase();
    const doc = el.ownerDocument || document;
    const rect = el.getBoundingClientRect();
    const classes = el.classList ? Array.from(el.classList).filter(Boolean).slice(0, 12) : [];
    const role = inferRole(el);
    const ariaLabel = getAriaLabel(el, doc);
    const rawText = (typeof el.innerText === 'string' && el.innerText.trim())
      ? el.innerText
      : (el.textContent || '');
    const text = (tag === 'html' || tag === 'body') ? '' : cleanText(rawText, MAX_TEXT_CHARS);

    const out = {
      tag,
      selector: buildSelector(el),
      rect: {
        x: round1(rect.left + offsetX),
        y: round1(rect.top + offsetY),
        width: round1(rect.width),
        height: round1(rect.height),
      },
    };
    if (el.id) out.id = el.id;
    if (classes.length) out.classes = classes;
    if (role) out.role = role;
    if (ariaLabel) out.ariaLabel = ariaLabel;
    if (text) out.text = text;

    const href = el.getAttribute && el.getAttribute('href');
    if (href) out.href = el.href || href;
    const src = el.getAttribute && el.getAttribute('src');
    if (src) out.src = el.src || src;
    const alt = el.getAttribute && el.getAttribute('alt');
    if (alt) out.alt = cleanText(alt, 160);
    const title = el.getAttribute && el.getAttribute('title');
    if (title) out.title = cleanText(title, 160);
    const nameAttr = el.getAttribute && el.getAttribute('name');
    if (nameAttr) out.name = nameAttr;
    const placeholder = el.getAttribute && el.getAttribute('placeholder');
    if (placeholder) out.placeholder = cleanText(placeholder, 120);
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const inputType = (el.getAttribute && el.getAttribute('type') || (tag === 'input' ? 'text' : tag)).toLowerCase();
      out.inputType = inputType;
      if (inputType !== 'password' && typeof el.value === 'string' && el.value.length) {
        out.value = cleanText(el.value, 160);
      }
      if (inputType === 'checkbox' || inputType === 'radio') {
        out.checked = Boolean(el.checked);
      }
    }

    const snippet = outerHtmlSnippet(el);
    if (snippet && tag !== 'html' && tag !== 'body') {
      out.outerHtmlSnippet = snippet;
    }
    if (meta && meta.inShadowDom) out.inShadowDom = true;
    if (meta && meta.inIframe) out.inIframe = true;
    return out;
  }

  function isVisibleElement(el) {
    if (!el || el.nodeType !== 1) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = window.getComputedStyle(el);
    if (!style) return true;
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    return true;
  }

  function hasDirectText(el) {
    for (let n = el.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 3 && n.nodeValue && n.nodeValue.trim().length > 0) {
        return true;
      }
    }
    return false;
  }

  function isGenericContainer(el) {
    if (!el || el.nodeType !== 1) return true;
    const tag = (el.tagName || '').toLowerCase();
    if (!GENERIC_CONTAINERS.has(tag)) return false;
    if (el.getAttribute && el.getAttribute('role')) return false;
    if (el.getAttribute && el.getAttribute('aria-label')) return false;
    if (hasDirectText(el)) return false;
    return true;
  }

  function collectFromRoot(root, vx, vy, offsetX, offsetY, inShadow, inIframe, out, seen) {
    if (!root || typeof root.elementsFromPoint !== 'function') return;
    let stack;
    try {
      stack = root.elementsFromPoint(vx, vy) || [];
    } catch {
      return;
    }
    for (let i = 0; i < stack.length; i++) {
      const el = stack[i];
      if (!el || el.nodeType !== 1 || seen.has(el)) continue;
      seen.add(el);

      if (el.shadowRoot && typeof el.shadowRoot.elementsFromPoint === 'function') {
        collectFromRoot(el.shadowRoot, vx, vy, offsetX, offsetY, true, inIframe, out, seen);
      }
      if ((el.tagName || '').toLowerCase() === 'iframe') {
        try {
          const iDoc = el.contentDocument;
          if (iDoc) {
            const iRect = el.getBoundingClientRect();
            const ivx = vx - iRect.left;
            const ivy = vy - iRect.top;
            collectFromRoot(
              iDoc,
              ivx,
              ivy,
              offsetX + iRect.left,
              offsetY + iRect.top,
              inShadow,
              true,
              out,
              seen
            );
          }
        } catch {
          // Cross-origin iframe: still include the iframe element itself below.
        }
      }
      out.push({ el, offsetX, offsetY, inShadowDom: inShadow, inIframe });
    }
  }

  // Lazy cache of visible document elements for offscreen fallback & region queries.
  let cachedNodes = null;
  function getDocumentNodes() {
    if (cachedNodes) return cachedNodes;
    const all = document.querySelectorAll('*');
    const list = [];
    const limit = Math.min(all.length, MAX_SCAN_NODES);
    for (let i = 0; i < limit; i++) {
      const el = all[i];
      const tag = (el.tagName || '').toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'meta' || tag === 'link' || tag === 'head' || tag === 'title' || tag === 'noscript') {
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const docLeft = rect.left + scrollX;
      const docTop = rect.top + scrollY;
      list.push({
        el,
        tag,
        left: docLeft,
        top: docTop,
        right: docLeft + rect.width,
        bottom: docTop + rect.height,
        area: rect.width * rect.height,
      });
    }
    cachedNodes = list;
    return list;
  }

  function hitTestPoint(docX, docY, maxCount) {
    const vx = docX - scrollX;
    const vy = docY - scrollY;
    const inViewport = vx >= 0 && vy >= 0 && vx <= viewportWidth && vy <= viewportHeight;
    let hits = [];

    if (inViewport) {
      const seen = new Set();
      collectFromRoot(document, vx, vy, scrollX, scrollY, false, false, hits, seen);
    }

    if (hits.length === 0) {
      const nodes = getDocumentNodes();
      const matched = [];
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (docX >= n.left && docX <= n.right && docY >= n.top && docY <= n.bottom) {
          if (isVisibleElement(n.el)) {
            matched.push(n);
          }
        }
      }
      // Smallest area first (innermost element first).
      matched.sort((a, b) => a.area - b.area);
      hits = matched.map((n) => ({
        el: n.el,
        offsetX: scrollX,
        offsetY: scrollY,
        inShadowDom: false,
        inIframe: false,
      }));
    }

    // Prefer non-html/body elements when any exist.
    const nonRoot = hits.filter((h) => {
      const t = (h.el.tagName || '').toLowerCase();
      return t !== 'html' && t !== 'body';
    });
    const chosen = (nonRoot.length ? nonRoot : hits).slice(0, maxCount);
    return {
      inViewport,
      raw: chosen,
      elements: chosen.map((h) => serializeElement(h.el, h.offsetX, h.offsetY, h)),
    };
  }

  function hitTestRect(minX, minY, maxX, maxY, maxCount) {
    const rw = Math.max(1, maxX - minX);
    const rh = Math.max(1, maxY - minY);
    const rectArea = rw * rh;
    const nodes = getDocumentNodes();
    const candidates = [];

    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.tag === 'html' || n.tag === 'body') continue;
      const ix1 = Math.max(minX, n.left);
      const iy1 = Math.max(minY, n.top);
      const ix2 = Math.min(maxX, n.right);
      const iy2 = Math.min(maxY, n.bottom);
      if (ix2 <= ix1 || iy2 <= iy1) continue;
      const interArea = (ix2 - ix1) * (iy2 - iy1);
      const overlapRatio = interArea / Math.max(1, n.area);
      const rectCoverage = interArea / rectArea;
      // Ignore giant layout wrappers that barely overlap unless they are the only match.
      if (overlapRatio < 0.08 && rectCoverage < 0.15) continue;
      if (!isVisibleElement(n.el)) continue;

      const enclosed = overlapRatio >= 0.85;
      const generic = isGenericContainer(n.el);
      candidates.push({
        n,
        overlapRatio,
        rectCoverage,
        enclosed,
        generic,
      });
    }

    // Filter out huge generic containers if we have specific child/leaf elements inside the rect.
    const specific = candidates.filter((c) => !c.generic || c.n.area <= rectArea * 2.5);
    const pool = specific.length ? specific : candidates;

    // Sort: non-generic & enclosed first, then highest overlapRatio, then smallest area (most specific).
    pool.sort((a, b) => {
      if (a.generic !== b.generic) return a.generic ? 1 : -1;
      if (a.enclosed !== b.enclosed) return a.enclosed ? -1 : 1;
      const diffOverlap = b.overlapRatio - a.overlapRatio;
      if (Math.abs(diffOverlap) > 0.15) return diffOverlap;
      return a.n.area - b.n.area;
    });

    return pool.slice(0, maxCount).map((c) => {
      const serialized = serializeElement(c.n.el, scrollX, scrollY, null);
      serialized.overlapRatio = Math.round(c.overlapRatio * 1000) / 1000;
      serialized.enclosed = c.enclosed;
      return serialized;
    });
  }

  const results = {};
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    if (!t || !t.id) continue;

    if (t.mode === 'point') {
      const hit = hitTestPoint(t.x, t.y, MAX_POINT_ELEMENTS);
      results[t.id] = {
        mode: 'point',
        point: { x: round1(t.x), y: round1(t.y) },
        inViewport: hit.inViewport,
        elements: hit.elements,
      };
    } else if (t.mode === 'arrow') {
      const tipHit = hitTestPoint(t.tip_x, t.tip_y, MAX_POINT_ELEMENTS);
      const startHit = hitTestPoint(t.start_x, t.start_y, 3);
      const pointingAt = {
        point: { x: round1(t.tip_x), y: round1(t.tip_y) },
        inViewport: tipHit.inViewport,
        elements: tipHit.elements,
      };

      // If the arrowhead stops slightly short of a button/link in whitespace,
      // project along the arrow's direction to find what it's pointing at.
      const topTipEl = tipHit.raw.length ? tipHit.raw[0].el : null;
      const dx = t.tip_x - t.start_x;
      const dy = t.tip_y - t.start_y;
      const len = Math.hypot(dx, dy);
      if (len >= 4 && (!topTipEl || isGenericContainer(topTipEl))) {
        const ux = dx / len;
        const uy = dy / len;
        const offsets = [12, 28, 48];
        for (let k = 0; k < offsets.length; k++) {
          const px = t.tip_x + ux * offsets[k];
          const py = t.tip_y + uy * offsets[k];
          const proj = hitTestPoint(px, py, MAX_POINT_ELEMENTS);
          const projTop = proj.raw.length ? proj.raw[0].el : null;
          if (projTop && projTop !== topTipEl && !isGenericContainer(projTop)) {
            pointingAt.projected = {
              offsetPx: offsets[k],
              point: { x: round1(px), y: round1(py) },
              elements: proj.elements,
            };
            break;
          }
        }
      }

      results[t.id] = {
        mode: 'arrow',
        pointingAt,
        startedAt: {
          point: { x: round1(t.start_x), y: round1(t.start_y) },
          inViewport: startHit.inViewport,
          elements: startHit.elements,
        },
      };
    } else if (t.mode === 'rect') {
      const cx = (t.min_x + t.max_x) / 2;
      const cy = (t.min_y + t.max_y) / 2;
      const centerHit = hitTestPoint(cx, cy, 4);
      const elements = hitTestRect(t.min_x, t.min_y, t.max_x, t.max_y, MAX_REGION_ELEMENTS);
      results[t.id] = {
        mode: 'rect',
        bounds: {
          x: round1(t.min_x),
          y: round1(t.min_y),
          width: round1(Math.max(0, t.max_x - t.min_x)),
          height: round1(Math.max(0, t.max_y - t.min_y)),
        },
        centerElements: centerHit.elements,
        elements,
      };
    } else if (t.mode === 'stroke') {
      const pts = Array.isArray(t.points) ? t.points : [];
      const sampleCount = Math.min(pts.length, 10);
      const hitMap = new Map();
      if (sampleCount > 0) {
        for (let s = 0; s < sampleCount; s++) {
          const idx = sampleCount === 1
            ? 0
            : Math.round((s * (pts.length - 1)) / (sampleCount - 1));
          const pt = pts[idx];
          if (!pt || pt.length < 2) continue;
          const h = hitTestPoint(pt[0], pt[1], 3);
          for (let j = 0; j < h.raw.length; j++) {
            const item = h.raw[j];
            const prev = hitMap.get(item.el);
            if (prev) {
              prev.hits++;
            } else {
              hitMap.set(item.el, {
                el: item.el,
                hits: 1,
                generic: isGenericContainer(item.el),
                serialized: h.elements[j],
              });
            }
          }
        }
      }
      const strokeEntries = Array.from(hitMap.values());
      const nonGeneric = strokeEntries.filter((e) => !e.generic);
      const rankedStroke = (nonGeneric.length ? nonGeneric : strokeEntries)
        .sort((a, b) => b.hits - a.hits)
        .slice(0, MAX_REGION_ELEMENTS)
        .map((e) => ({ ...e.serialized, hits: e.hits }));

      const bw = Math.max(0, t.max_x - t.min_x);
      const bh = Math.max(0, t.max_y - t.min_y);
      const enclosedElements = (bw >= 16 && bh >= 16)
        ? hitTestRect(t.min_x, t.min_y, t.max_x, t.max_y, MAX_REGION_ELEMENTS)
            .filter((el) => el.enclosed || el.overlapRatio >= 0.5)
        : [];

      results[t.id] = {
        mode: 'stroke',
        bounds: {
          x: round1(t.min_x),
          y: round1(t.min_y),
          width: round1(bw),
          height: round1(bh),
        },
        strokeElements: rankedStroke,
        enclosedElements,
      };
    }
  }

  return {
    pageUrl: location.href,
    scrollX: round1(scrollX),
    scrollY: round1(scrollY),
    viewportWidth: round1(viewportWidth),
    viewportHeight: round1(viewportHeight),
    documentWidth: round1(documentWidth),
    documentHeight: round1(documentHeight),
    results,
  };
})"#;

impl ChromiumSession {
    /// Resolves a batch of document-coordinate targets (comment pins, arrow tips,
    /// rectangles, freehand strokes) to the live DOM elements underneath them
    /// using a single isolated-world `Runtime.evaluate` call.
    pub async fn inspect_dom_targets(
        &self,
        targets: &[DomInspectTarget],
    ) -> Result<Value, ChromiumError> {
        let targets_val: Vec<Value> = targets.iter().map(DomInspectTarget::to_json).collect();
        let targets_json = serde_json::to_string(&targets_val)
            .map_err(|e| ChromiumError::Cdp(format!("failed to serialize inspect targets: {e}")))?
            .replace('\u{2028}', "\\u2028")
            .replace('\u{2029}', "\\u2029");
        let expression = format!("({INSPECT_ELEMENTS_FN})({targets_json})");
        let res = self
            .cdp
            .evaluate(json!({
                "expression": expression,
                "returnByValue": true,
                "awaitPromise": false,
            }))
            .await?;

        if let Some(exc) = res.get("exceptionDetails") {
            let msg = exc
                .pointer("/exception/description")
                .or_else(|| exc.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("DOM inspection script threw");
            return Err(ChromiumError::Cdp(format!("inspect_dom_targets: {msg}")));
        }
        res.pointer("/result/value")
            .cloned()
            .ok_or_else(|| ChromiumError::Cdp("inspect_dom_targets returned no value".into()))
    }
}
