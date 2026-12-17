/* Liquid Glass "Regular" para la web.
 *
 * Port del modelo óptico de Liquid Glass Engineering (OPTICS.md / reference.mjs, derivado de
 * Glass HQ liquid-glass, MIT) a la tubería CSS/SVG del navegador:
 *
 *   backdrop-filter: blur(frost) url(#lg-N)
 *                    └ esmerilado ┘ └ refracción en el bisel + curva de tono Regular + saturación
 *
 * - Forma: esquina continua (superelipse, exponente 3,26, extensión 1,528·r) cuando el navegador
 *   soporta `corner-shape`; si no, esquina circular (para que el mapa coincida con el recorte).
 * - Refracción: bisel de 20 px; offset = −normal · edge · refraction, con
 *   edge = 1 − sqrt((2 − depth)·depth) y refraction = min(60, 0,75 · lado menor).
 *   Se codifica en un mapa RG (feImage) y se aplica con un único feDisplacementMap a escala medida.
 * - Tono Regular: toned = w(a + b·v + q·v²) + (1 − w)·v por canal, luego saturate(chroma).
 *
 * Solo Chromium renderiza `backdrop-filter: url()`. En Safari/Firefox, con
 * prefers-reduced-transparency o con ?glass=fallback, queda el esmerilado CSS + rim light.
 */

const SVG_NS = "http://www.w3.org/2000/svg";
const BEVEL = 20;
const CONTINUOUS_EXTENT = 1.528;
const CONTINUOUS_EXPONENT = 3.26;
const MAX_REFRACTION = 60;

const TONE = {
  light: { a: 0.36, b: 0.67, q: -0.1113, w: 0.8, chroma: 1.1031 },
  dark: { a: 0.105, b: 0.83, q: -0.2091, w: 0.9, chroma: 1.0648 },
};

const sat = (x) => Math.min(1, Math.max(0, x));
const smoothstep = (a, b, x) => { const t = sat((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const mix = (a, b, t) => a + (b - a) * t;

let defs = null;
let seq = 0;
let enabled = false;
let appearance = "light";
const surfaces = new Set();
const mapCache = new Map();

/* ------------------------------------------------------------------ soporte */

export function refractionSupported() {
  try {
    const q = new URLSearchParams(location.search).get("glass");
    if (q === "fallback" || window.__LG_FORCE_FALLBACK__) return false;
    if (matchMedia("(prefers-reduced-transparency: reduce)").matches) return false;
    if (matchMedia("(forced-colors: active)").matches || matchMedia("(prefers-contrast: more)").matches) return false;
    // Solo Chromium pinta backdrop-filter con url(); Safari y Firefox lo aceptan pero no lo renderizan.
    const brands = navigator.userAgentData?.brands || [];
    const chromium = brands.some((b) => /Chromium|Google Chrome|Microsoft Edge/i.test(b.brand));
    if (!chromium) return false;
    return CSS.supports("backdrop-filter", 'url("#lg-probe")');
  } catch {
    return false;
  }
}
const continuousCorners = () => {
  try { return CSS.supports("corner-shape", "superellipse(1.7)"); } catch { return false; }
};

/* ------------------------------------------------------------------ óptica */

function shapeParams(width, height, radius) {
  const half = Math.max(0, Math.min(width, height) / 2);
  if (!continuousCorners()) return { extent: Math.min(radius, half), exponent: 2 };
  const raw = CONTINUOUS_EXTENT * radius;
  const extent = Math.min(raw, half);
  const t = half > 0 ? smoothstep(0.75, 1, raw / half) : 1;
  return { extent, exponent: mix(CONTINUOUS_EXPONENT, 2, t) };
}

function shapeField(x, y, width, height, extent, n) {
  const sx = x < 0 ? -1 : 1, sy = y < 0 ? -1 : 1;
  const qx = Math.abs(x) - (width / 2 - extent);
  const qy = Math.abs(y) - (height / 2 - extent);
  if (qx > 0 && qy > 0) {
    const mx = Math.max(qx, qy); // normaliza antes de elevar (evita desbordes)
    const m = mx * Math.pow(Math.pow(qx / mx, n) + Math.pow(qy / mx, n), 1 / n);
    if (m < 1e-6) return { d: -extent, nx: sx * Math.SQRT1_2, ny: sy * Math.SQRT1_2 };
    const gx = Math.pow(qx / m, n - 1), gy = Math.pow(qy / m, n - 1);
    const g = Math.hypot(gx, gy);
    return { d: (m - extent) / g, nx: (sx * gx) / g, ny: (sy * gy) / g };
  }
  if (qx > qy) return { d: qx - extent, nx: sx, ny: 0 };
  return { d: qy - extent, nx: 0, ny: sy };
}

function edgeProfile(d) {
  const depth = sat(-d / BEVEL);
  return 1 - sat(Math.sqrt((2 - depth) * depth));
}

/** Mapa de desplazamiento RG (128 = neutro). Devuelve { url, scale } con la escala medida. */
function displacementMap(width, height, radius, refraction) {
  const key = `${width}x${height}:${radius}:${refraction}:${continuousCorners() ? "c" : "r"}`;
  if (mapCache.has(key)) return mapCache.get(key);
  // superficies grandes: el campo es suave, basta con media resolución (feImage la estira)
  const k = width * height > 160000 ? 0.5 : 1;
  const w = Math.max(8, Math.round(width * k)), h = Math.max(8, Math.round(height * k));
  const { extent, exponent } = shapeParams(width, height, radius);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(w, h);
  const data = img.data;
  const range = refraction; // |offset| ≤ refraction
  for (let j = 0; j < h; j++) {
    const y = (j + 0.5) / k - height / 2;
    for (let i = 0; i < w; i++) {
      const x = (i + 0.5) / k - width / 2;
      const o = (j * w + i) * 4;
      let dx = 0, dy = 0;
      const f = shapeField(x, y, width, height, extent, exponent);
      if (f.d <= 0 && f.d > -BEVEL) {
        const e = edgeProfile(f.d);
        dx = -f.nx * e * refraction;
        dy = -f.ny * e * refraction;
      }
      data[o] = Math.round(255 * sat(0.5 + dx / (2 * range)));
      data[o + 1] = Math.round(255 * sat(0.5 + dy / (2 * range)));
      data[o + 2] = 128;
      data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const out = { url: canvas.toDataURL("image/png"), scale: 2 * range };
  mapCache.set(key, out);
  if (mapCache.size > 40) mapCache.delete(mapCache.keys().next().value);
  return out;
}

function toneTable(mode) {
  const { a, b, q, w } = TONE[mode];
  const vals = [];
  for (let i = 0; i <= 16; i++) {
    const v = i / 16;
    vals.push(sat(w * (a + b * v + q * v * v) + (1 - w) * v).toFixed(4));
  }
  return vals.join(" ");
}

/* ------------------------------------------------------------------ filtros SVG */

function ensureDefs() {
  if (defs) return defs;
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;pointer-events:none";
  defs = document.createElementNS(SVG_NS, "defs");
  svg.appendChild(defs);
  document.body.appendChild(svg);
  return defs;
}

function el(name, attrs, parent) {
  const n = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  parent?.appendChild(n);
  return n;
}

function buildFilter(id) {
  const f = el("filter", {
    id,
    x: "0", y: "0", width: "1", height: "1",
    filterUnits: "userSpaceOnUse",
    primitiveUnits: "userSpaceOnUse",
    "color-interpolation-filters": "sRGB",
  }, ensureDefs());
  const image = el("feImage", { x: "0", y: "0", width: "1", height: "1", preserveAspectRatio: "none", result: "map" }, f);
  const disp = el("feDisplacementMap", { in: "SourceGraphic", in2: "map", scale: "0", xChannelSelector: "R", yChannelSelector: "G", result: "refracted" }, f);
  const ct = el("feComponentTransfer", { in: "refracted", result: "toned" }, f);
  const funcs = ["feFuncR", "feFuncG", "feFuncB"].map((n) => el(n, { type: "table", tableValues: "0 1" }, ct));
  const satM = el("feColorMatrix", { in: "toned", type: "saturate", values: "1" }, f);
  return { f, image, disp, funcs, satM };
}

function applyTone(s) {
  const t = toneTable(appearance);
  s.nodes.funcs.forEach((fn) => fn.setAttribute("tableValues", t));
  s.nodes.satM.setAttribute("values", String(TONE[appearance].chroma));
}

function sync(s) {
  const r = s.el.getBoundingClientRect();
  const width = Math.round(r.width), height = Math.round(r.height);
  if (width < 8 || height < 8) return;
  if (width === s.w && height === s.h) return;
  s.w = width;
  s.h = height;
  const radius = parseFloat(getComputedStyle(s.el).getPropertyValue("--lg-r")) || 28;
  const refraction = Math.min(MAX_REFRACTION, 0.75 * Math.min(width, height));
  const map = displacementMap(width, height, radius, refraction);
  const { f, image, disp } = s.nodes;
  for (const n of [f, image]) {
    n.setAttribute("width", String(width));
    n.setAttribute("height", String(height));
  }
  image.setAttribute("href", map.url);
  disp.setAttribute("scale", String(map.scale));
}

/* ------------------------------------------------------------------ API */

/** Activa la refracción (si el navegador la soporta) en todos los `.glass` del documento. */
export function initGlass({ theme = "light" } = {}) {
  appearance = theme === "dark" ? "dark" : "light";
  enabled = refractionSupported();
  document.documentElement.classList.toggle("lg-refraction", enabled);
  if (!enabled) return false;
  const ro = new ResizeObserver((entries) => {
    for (const e of entries) {
      const s = e.target.__lg;
      if (!s) continue;
      // Ajuste barato e inmediato: el filtro ya cubre el tamaño nuevo (el mapa se estira solo);
      // la regeneración del mapa sigue con debounce para no trabajar por frame durante animaciones.
      const r = e.target.getBoundingClientRect();
      const width = Math.round(r.width), height = Math.round(r.height);
      if (width >= 8 && height >= 8 && (width !== s.w || height !== s.h)) {
        const refraction = Math.min(MAX_REFRACTION, 0.75 * Math.min(width, height));
        const { f, image, disp } = s.nodes;
        for (const n of [f, image]) { n.setAttribute("width", String(width)); n.setAttribute("height", String(height)); }
        disp.setAttribute("scale", String(2 * refraction));
      }
      clearTimeout(s.t);
      s.t = setTimeout(() => sync(s), 120); // regenera el mapa solo al asentarse el tamaño, nunca por frame
    }
  });
  const attach = (node) => {
    if (node.__lg) return;
    const id = `lg-${++seq}`;
    const s = { el: node, id, nodes: buildFilter(id), w: 0, h: 0, t: 0 };
    node.__lg = s;
    applyTone(s);
    node.style.setProperty("--lg-filter", `url(#${id})`);
    surfaces.add(s);
    ro.observe(node);
    sync(s);
  };
  const run = () => document.querySelectorAll(".glass").forEach(attach);
  (window.requestIdleCallback || ((fn) => setTimeout(fn, 1)))(run);
  return true;
}

/** Cambia la curva de tono (Regular claro/oscuro) sin regenerar mapas. */
export function setGlassAppearance(theme) {
  appearance = theme === "dark" ? "dark" : "light";
  surfaces.forEach(applyTone);
}

/* ------------------------------------------------------------------ interacción */

const INTERACTIVE = ".icon-btn, .chip--suggestion, .chip--action, .fab, .btn--ghost";

/** Luz que sigue al puntero en controles de vidrio interactivos (solo CSS vars; nunca regenera mapas). */
export function initGlassInteraction() {
  const fine = matchMedia("(hover: hover) and (pointer: fine)");
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  document.addEventListener("pointermove", (e) => {
    if (!fine.matches || reduce.matches) return;
    const t = e.target.closest?.(INTERACTIVE);
    if (!t) return;
    const r = t.getBoundingClientRect();
    t.style.setProperty("--lg-mx", `${((e.clientX - r.left) / r.width) * 100}%`);
    t.style.setProperty("--lg-my", `${((e.clientY - r.top) / r.height) * 100}%`);
  }, { passive: true });
}
