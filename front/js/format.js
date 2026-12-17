/* Formatos es-CO y manejo de tiempo en hora Colombia (UTC−5, sin horario de verano).
 *
 * Convención interna: "wall ms" = milisegundos cuyos campos UTC coinciden con la hora
 * de pared en Colombia. Así ECharts (con useUTC) y los formateadores muestran siempre
 * hora Colombia sin importar la zona horaria del navegador.
 */

const OFFSET_MS = 5 * 3600 * 1000;
export const MIN = 60 * 1000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

const WD_SHORT = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"];
const WD_LONG = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const MONTHS = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

/** ISO con cualquier offset → wall ms (hora Colombia). */
export function toWall(iso) {
  if (typeof iso === "number") return iso;
  if (iso instanceof Date) return iso.getTime() - OFFSET_MS;
  // Fecha sola "2026-02-10" → medianoche Colombia
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) iso += "T00:00:00-05:00";
  return Date.parse(iso) - OFFSET_MS;
}

/** wall ms → ISO con offset -05:00 (lo que espera la API). */
export function toIso(wall) {
  const d = new Date(wall);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}-05:00`;
}

/** wall ms → "2026-02-10" */
export function toDateKey(wall) {
  return toIso(wall).slice(0, 10);
}

export const weekdayMon0 = (wall) => (new Date(wall).getUTCDay() + 6) % 7; // 0 = lunes
export const hourOf = (wall) => new Date(wall).getUTCHours();

const p2 = (n) => String(n).padStart(2, "0");

export function fmtTime(wall, withSeconds = false) {
  const d = new Date(wall);
  return `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}${withSeconds ? ":" + p2(d.getUTCSeconds()) : ""}`;
}
export function fmtDayShort(wall) {
  const d = new Date(wall);
  return `${WD_SHORT[d.getUTCDay()]} ${d.getUTCDate()}`;
}
export function fmtDay(wall) {
  const d = new Date(wall);
  return `${WD_SHORT[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}
export function fmtDayLong(wall) {
  const d = new Date(wall);
  return `${WD_LONG[d.getUTCDay()]} ${d.getUTCDate()} de ${MONTHS[d.getUTCMonth()]}`;
}
export function fmtDateTime(wall, withSeconds = false) {
  return `${fmtDay(wall)}, ${fmtTime(wall, withSeconds)}`;
}
export function weekdayName(wall, long = false) {
  return (long ? WD_LONG : WD_SHORT)[new Date(wall).getUTCDay()];
}

/** "1–11 feb 2026" */
export function fmtRange(a, b) {
  const da = new Date(a), db = new Date(b);
  const sameMonth = da.getUTCMonth() === db.getUTCMonth();
  return sameMonth
    ? `${da.getUTCDate()}–${db.getUTCDate()} ${MONTHS[db.getUTCMonth()]} ${db.getUTCFullYear()}`
    : `${da.getUTCDate()} ${MONTHS[da.getUTCMonth()]} – ${db.getUTCDate()} ${MONTHS[db.getUTCMonth()]} ${db.getUTCFullYear()}`;
}

const nfCache = new Map();
function nf(min, max) {
  const k = min + ":" + max;
  if (!nfCache.has(k)) {
    nfCache.set(k, new Intl.NumberFormat("es-CO", { minimumFractionDigits: min, maximumFractionDigits: max }));
  }
  return nfCache.get(k);
}

/** 6198472 → "6.198.472" */
export function fmtInt(v) {
  if (v == null || Number.isNaN(v)) return "—";
  return nf(0, 0).format(Math.round(v));
}

/** 5197901 → "5,2 M" (dec = decimales) */
export function fmtCompact(v, dec = 1) {
  if (v == null || Number.isNaN(v)) return "—";
  const a = Math.abs(v);
  if (a >= 1e9) return nf(0, dec).format(v / 1e9) + " mil M";
  if (a >= 1e6) return nf(0, dec).format(v / 1e6) + " M";
  if (a >= 1e4) return nf(0, 0).format(v / 1e3) + " mil";
  return nf(0, 0).format(v);
}

/** Millones con decimales fijos: 5197901 → "5,20 M" (para KPIs, precisión estable). */
export function fmtMillions(v, dec = 2) {
  if (v == null || Number.isNaN(v)) return "—";
  return nf(dec, dec).format(v / 1e6) + " M";
}

/** Eje: 0 · 1 M · 2 M … */
export function fmtAxis(v) {
  if (v === 0) return "0";
  if (Math.abs(v) >= 1e6) return nf(0, 1).format(v / 1e6) + " M";
  if (Math.abs(v) >= 1e3) return nf(0, 0).format(v / 1e3) + " mil";
  return nf(0, 0).format(v);
}

export function fmtPct(v, dec = 1) {
  if (v == null || Number.isNaN(v)) return "—";
  return nf(dec, dec).format(v) + " %";
}

/** Con signo tipográfico: "−70 %" / "+3,2 %" */
export function fmtSignedPct(v, dec = 0) {
  if (v == null || Number.isNaN(v)) return "—";
  const s = v > 0 ? "+" : v < 0 ? "−" : "";
  return s + nf(dec, dec).format(Math.abs(v)) + " %";
}

export function fmtDuration(min) {
  if (min == null) return "—";
  if (min > 0 && min < 1) return `${Math.round(min * 60)} s`;
  const m = Math.round(min);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
}

/** La API entrega drop_pct positivo (magnitud); para mostrar siempre se usa negativo. */
export const dropOf = (x) => -Math.abs(Number(x?.drop_pct) || 0);

export const RES_LABEL = { "10s": "10 s", "1m": "1 min", "5m": "5 min", "15m": "15 min", "1h": "1 h" };
export const RES_MS = { "10s": 10 * 1000, "1m": MIN, "5m": 5 * MIN, "15m": 15 * MIN, "1h": HOUR };

/** Escapa texto para insertarlo en HTML de tooltips (datos de la API = no confiables). */
export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
