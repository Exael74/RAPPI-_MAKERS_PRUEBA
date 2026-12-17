/* Orquestación del dashboard: carga de datos, filtros sincronizados, KPIs, tabla de incidentes. */
import * as api from "./api.js";
import { createTimeSeries, createHeatmap, createDailyBars, reducedMotion, focusChart } from "./charts.js";
import { initChat } from "./chat.js";
import { initGlass, setGlassAppearance, initGlassInteraction } from "./glass.js";
import {
  toWall, toDateKey, weekdayMon0, hourOf, fmtInt, fmtCompact, fmtPct, fmtSignedPct, fmtDuration,
  fmtDay, fmtDayLong, fmtDateTime, fmtTime, fmtRange, RES_LABEL, MIN, DAY, dropOf, fmtMillions,
} from "./format.js";

export { focusChart };

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const HOUR_BANDS = {
  all: [0, 24, "Todo el día"],
  morning: [6, 12, "Mañana · 06–12 h"],
  afternoon: [12, 18, "Tarde · 12–18 h"],
  peak: [15, 18, "Horas pico · 15–18 h"],
  night: [18, 24, "Noche · 18–24 h"],
};
const WEEKDAYS = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"];
const SEV_LABEL = { critical: "Crítica", high: "Alta", medium: "Media", low: "Baja" };
const TYPE_ORDER = { incident: 0, anomaly: 1, scheduled: 2 };

const state = {
  summary: null,
  daily: [],
  incidents: [],
  gaps: [],
  heat: {},
  overview: null, // { points:[[ms,v]], baseline:[[ms,v]] } a 5 min
  range: null,
  dates: [],
  filters: null,
  selectedId: null,
  kpisAnimated: false,
};

let ts, heat, bars;

/* =================================================================== tema */
function initTheme() {
  const root = document.documentElement;
  const btn = $("#themeToggle");
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  let stored = null;
  try { stored = localStorage.getItem("pulso-theme"); } catch {}
  const urlTheme = new URLSearchParams(location.search).get("theme");
  const apply = (theme) => {
    root.dataset.theme = theme;
    const isDark = theme === "dark";
    btn.setAttribute("aria-label", isDark ? "Cambiar a tema claro" : "Cambiar a tema oscuro");
    btn.setAttribute("aria-pressed", String(isDark));
    const bg = getComputedStyle(root).getPropertyValue("--bg").trim();
    $$('meta[name="theme-color"]').forEach((m) => m.setAttribute("content", bg));
    setGlassAppearance(theme); // curva de tono Regular clara/oscura del filtro de refracción
    [ts, heat, bars].forEach((c) => c?.rerender());
  };
  apply(urlTheme || stored || (mq.matches ? "dark" : "light"));
  mq.addEventListener("change", (e) => {
    let s = null;
    try { s = localStorage.getItem("pulso-theme"); } catch {}
    if (!s && !urlTheme) apply(e.matches ? "dark" : "light");
  });
  btn.addEventListener("click", () => {
    const next = root.dataset.theme === "dark" ? "light" : "dark";
    try { localStorage.setItem("pulso-theme", next); } catch {}
    root.classList.add("theme-switching");
    apply(next);
    setTimeout(() => root.classList.remove("theme-switching"), 260);
  });
}

/* =================================================================== fuente de datos */
function renderSource(mode) {
  const demo = mode === "mock";
  $("#demoBadge").hidden = !demo;
  $("#sourceNote").textContent = !demo
    ? `Fuente: API en ${api.API_BASE}`
    : api.API_BASE === "mock"
      ? "Fuente: datos de demostración (front/mock/), forzados con ?api=mock."
      : `Fuente: datos de demostración (front/mock/, exportados por el backend). La API en ${api.API_BASE} no respondió.`;
}

/* =================================================================== filtros */
function defaultFilters() {
  return {
    from: state.dates[0],
    to: state.dates[state.dates.length - 1],
    weekdays: new Set([0, 1, 2, 3, 4, 5, 6]),
    hours: "all",
    resolution: "auto",
    showScheduled: false,
    heatMetric: "mean",
  };
}

function inFilter(ms) {
  const f = state.filters;
  const k = toDateKey(ms);
  if (k < f.from || k > f.to) return false;
  if (!f.weekdays.has(weekdayMon0(ms))) return false;
  const [h0, h1] = HOUR_BANDS[f.hours];
  const h = hourOf(ms);
  return h >= h0 && h < h1;
}
function dayIn(dateKey) {
  const f = state.filters;
  return dateKey >= f.from && dateKey <= f.to && f.weekdays.has(weekdayMon0(toWall(dateKey)));
}
function filterActive() {
  const f = state.filters;
  return !(f.from === state.dates[0] && f.to === state.dates[state.dates.length - 1] && f.weekdays.size === 7 && f.hours === "all");
}

function initFilters() {
  const from = $("#fFrom"), to = $("#fTo");
  for (const d of state.dates) {
    const label = fmtDay(toWall(d));
    from.add(new Option(label, d));
    to.add(new Option(label, d));
  }
  const wdWrap = $("#fWeekdays");
  ["L", "M", "X", "J", "V", "S", "D"].forEach((short, i) => {
    const id = `wd${i}`;
    const lbl = document.createElement("label");
    lbl.className = "chip chip--toggle";
    lbl.title = WEEKDAYS[i];
    lbl.innerHTML = `<input type="checkbox" id="${id}" value="${i}" checked><span aria-hidden="true">${short}</span><span class="sr-only">${WEEKDAYS[i]}</span>`;
    wdWrap.appendChild(lbl);
  });
  const hours = $("#fHours");
  Object.entries(HOUR_BANDS).forEach(([k, [, , label]]) => hours.add(new Option(label, k)));

  syncFilterControls();

  from.addEventListener("change", () => {
    state.filters.from = from.value;
    if (state.filters.to < from.value) state.filters.to = from.value;
    onFiltersChanged({ zoom: true });
  });
  to.addEventListener("change", () => {
    state.filters.to = to.value;
    if (state.filters.from > to.value) state.filters.from = to.value;
    onFiltersChanged({ zoom: true });
  });
  wdWrap.addEventListener("change", (e) => {
    const i = Number(e.target.value);
    if (e.target.checked) state.filters.weekdays.add(i);
    else state.filters.weekdays.delete(i);
    if (state.filters.weekdays.size === 0) { // nunca dejar el filtro vacío
      state.filters.weekdays.add(i);
      e.target.checked = true;
    }
    onFiltersChanged();
  });
  $("#fAllDays").addEventListener("click", () => {
    state.filters.weekdays = new Set([0, 1, 2, 3, 4, 5, 6]);
    onFiltersChanged();
  });
  hours.addEventListener("change", () => { state.filters.hours = hours.value; onFiltersChanged(); });
  $("#fRes").addEventListener("change", (e) => {
    state.filters.resolution = e.target.value;
    ts.setResolution(e.target.value);
  });
  $("#fReset").addEventListener("click", () => {
    state.filters = defaultFilters();
    ts.setResolution("auto");
    ts.setShowScheduled(false);
    selectIncident(null, { zoom: false });
    onFiltersChanged({ zoom: true });
  });
  $("#showScheduled").addEventListener("change", (e) => {
    state.filters.showScheduled = e.target.checked;
    ts.setShowScheduled(e.target.checked);
    renderIncidents();
  });
  $$('input[name="heatMetric"]').forEach((r) => r.addEventListener("change", async (e) => {
    state.filters.heatMetric = e.target.value;
    await loadHeatmap();
  }));
}

function syncFilterControls() {
  const f = state.filters;
  $("#fFrom").value = f.from;
  $("#fTo").value = f.to;
  $$("#fWeekdays input").forEach((cb) => { cb.checked = f.weekdays.has(Number(cb.value)); });
  $("#fHours").value = f.hours;
  $$('#fRes input').forEach((r) => { r.checked = r.value === f.resolution; });
  $("#showScheduled").checked = f.showScheduled;
  $$('input[name="heatMetric"]').forEach((r) => { r.checked = r.value === f.heatMetric; });
  const active = filterActive();
  $("#fReset").disabled = !active && f.resolution === "auto" && !f.showScheduled;
  $("#filterSummary").textContent = active ? describeFilters() : "Sin filtros: todo el periodo";
}

function describeFilters() {
  const f = state.filters;
  const parts = [];
  if (f.from !== state.dates[0] || f.to !== state.dates[state.dates.length - 1]) {
    parts.push(f.from === f.to ? fmtDay(toWall(f.from)) : `${fmtDay(toWall(f.from))} – ${fmtDay(toWall(f.to))}`);
  }
  if (f.weekdays.size < 7) parts.push([...f.weekdays].sort().map((i) => WEEKDAYS[i].slice(0, 3)).join(", "));
  if (f.hours !== "all") parts.push(HOUR_BANDS[f.hours][2]);
  return "Filtrado: " + parts.join(" · ");
}

function onFiltersChanged({ zoom = false } = {}) {
  syncFilterControls();
  const active = filterActive();
  $("#seriesCard").classList.toggle("has-filter", active);
  ts.setFilter(inFilter, active);
  heat.setFilter(inFilter);
  bars.setFilter(dayIn);
  renderKpis();
  renderIncidents();
  if (zoom) {
    const a = Math.max(state.range[0], toWall(state.filters.from));
    const b = Math.min(state.range[1], toWall(state.filters.to) + DAY + 10 * MIN);
    ts.zoomTo(a, b);
  }
}

/* =================================================================== KPIs */
function computeKpis() {
  const s = state.summary.kpis;
  const incs = state.incidents.filter((x) => x.type === "incident" && inFilter(toWall(x.start)));
  const sevCount = incs.reduce((m, x) => ((m[x.severity] = (m[x.severity] || 0) + 1), m), {});
  const anomalies = state.incidents.filter((x) => x.type === "anomaly" && inFilter(toWall(x.start))).length;
  const incAgg = {
    count: incs.length,
    anomalies,
    sev: sevCount,
    degraded: incs.reduce((a, x) => a + x.duration_min, 0),
    lost: incs.reduce((a, x) => a + (x.lost_store_minutes || 0), 0),
  };
  if (!filterActive()) {
    return {
      availability: s.availability_vs_baseline_pct,
      peak: { value: s.peak.value, ts: toWall(s.peak.ts), approx: false },
      avgPeak: s.avg_peak_hours,
      peakHours: s.peak_hours,
      inc: { ...incAgg, count: s.incidents_count, degraded: s.degraded_minutes, lost: s.lost_store_minutes },
      scoped: false,
    };
  }
  let sv = 0, sb = 0, pk = 0, pn = 0, best = null;
  const base = state.overview.baselineMap;
  for (const [t, v] of state.overview.points) {
    if (v == null || !inFilter(t)) continue;
    const b = base.get(t);
    if (b != null) { sv += v; sb += b; }
    const h = hourOf(t);
    if (h >= 15 && h < 18) { pk += v; pn++; }
    if (!best || v > best[1]) best = [t, v];
  }
  let peak = null;
  if (state.filters.hours === "all") {
    const rows = state.daily.filter((r) => dayIn(r.date));
    const r = rows.reduce((m, x) => (!m || x.max > m.max ? x : m), null);
    if (r) peak = { value: r.max, ts: toWall(r.peak_ts), approx: false };
  } else if (best) {
    peak = { value: best[1], ts: best[0], approx: true };
  }
  return {
    availability: sb ? (sv / sb) * 100 : null,
    peak,
    avgPeak: pn ? pk / pn : null,
    peakHours: s.peak_hours,
    inc: incAgg,
    scoped: true,
  };
}

function countUp(el, to, format) {
  if (to == null || reducedMotion() || state.kpisAnimated) { el.textContent = format(to); return; }
  const dur = 700, t0 = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - t0) / dur);
    const e = 1 - Math.pow(1 - t, 3);
    el.textContent = format(to * e);
    if (t < 1) requestAnimationFrame(step);
    else el.textContent = format(to);
  };
  requestAnimationFrame(step);
}

function renderKpis() {
  const k = computeKpis();
  const scope = k.scoped ? "en el filtro" : "todo el periodo";
  $$(".kpi").forEach((el) => el.classList.remove("is-loading"));
  $$(".kpi [data-scope]").forEach((el) => { el.textContent = scope; el.classList.toggle("is-scoped", k.scoped); });

  // Disponibilidad vs. esperado
  countUp($("#kpiAvail"), k.availability, (v) => fmtPct(v, 2));
  const gap = k.availability == null ? null : k.availability - 100;
  $("#kpiAvailMeter").style.setProperty("--v", `${Math.max(0, Math.min(100, k.availability ?? 0))}%`);
  $("#kpiAvailMeter").setAttribute("aria-valuenow", k.availability == null ? "0" : k.availability.toFixed(1));
  $("#kpiAvailNote").textContent = gap == null
    ? "Sin datos en el filtro"
    : gap < 0
      ? `${fmtPct(Math.abs(gap), 1)} por debajo de lo esperado para cada minuto del día`
      : `${fmtPct(gap, 1)} por encima de lo esperado`;

  // Pico máximo
  countUp($("#kpiPeak"), k.peak?.value, (v) => (v == null ? "—" : (k.peak.approx ? "≈ " : "") + fmtInt(v)));
  $("#kpiPeakNote").textContent = k.peak ? `${fmtDay(k.peak.ts)} · ${fmtTime(k.peak.ts)}${k.peak.approx ? " · prom. 5 min" : ""}` : "Sin datos en el filtro";

  // Promedio horas pico
  countUp($("#kpiAvgPeak"), k.avgPeak, (v) => fmtMillions(v, 2));
  $("#kpiAvgPeakNote").textContent = k.avgPeak == null ? "La franja filtrada no incluye 15–18 h" : `Promedio de ${k.peakHours.replace("-", " a ")} h`;

  // Incidentes
  countUp($("#kpiInc"), k.inc.count, (v) => fmtInt(v));
  const sevWrap = $("#kpiIncSev");
  sevWrap.textContent = "";
  const order = ["critical", "high", "medium", "low"];
  const present = order.filter((s) => k.inc.sev[s]);
  if (!present.length) sevWrap.textContent = "Sin incidentes en el filtro";
  for (const s of present) {
    const span = document.createElement("span");
    span.className = `sev sev--${s}`;
    span.innerHTML = `<i class="sev-dot sev-dot--${s}" aria-hidden="true"></i>${k.inc.sev[s]} ${SEV_LABEL[s].toLowerCase()}`;
    sevWrap.appendChild(span);
  }
  if (k.inc.anomalies) {
    const span = document.createElement("span");
    span.className = "sev sev--anomaly";
    span.innerHTML = `<i class="sev-dot sev-dot--anomaly" aria-hidden="true"></i>+${k.inc.anomalies} ${k.inc.anomalies === 1 ? "anomalía menor" : "anomalías menores"}`;
    sevWrap.appendChild(span);
  }

  // Degradación
  countUp($("#kpiDegraded"), k.inc.degraded, (v) => fmtDuration(v));
  $("#kpiDegradedNote").textContent = `${fmtCompact(k.inc.lost, 1)} tienda-minutos perdidos`;

  state.kpisAnimated = true;
}

/* =================================================================== incidentes */
function incidentMargin(inc) {
  const dur = toWall(inc.end) - toWall(inc.start);
  return Math.max(45 * MIN, dur * 0.8);
}

function selectIncident(id, { zoom = true } = {}) {
  state.selectedId = id;
  $$("#incBody tr").forEach((tr) => {
    const on = tr.dataset.id === id;
    tr.classList.toggle("is-selected", on);
    tr.querySelector(".row-btn")?.setAttribute("aria-pressed", String(on));
  });
  if (!id) { ts.setSelected(null); return; }
  const inc = state.incidents.find((x) => x.id === id);
  if (!inc || !zoom) return;
  const m = incidentMargin(inc);
  ts.focus(toWall(inc.start) - m, toWall(inc.end) + m, { incidentId: id });
  const card = $("#seriesCard");
  const r = card.getBoundingClientRect();
  if (r.top < 0 || r.top > window.innerHeight * 0.4) {
    card.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
  }
}

function renderIncidents() {
  const body = $("#incBody");
  const f = state.filters;
  const rows = state.incidents
    .filter((x) => (x.type !== "scheduled" || f.showScheduled) && inFilter(toWall(x.start)))
    .sort((a, b) => (TYPE_ORDER[a.type] ?? 3) - (TYPE_ORDER[b.type] ?? 3) || toWall(b.start) - toWall(a.start));
  const n = (type) => rows.filter((x) => x.type === type).length;
  const nInc = n("incident"), nAn = n("anomaly"), nSch = n("scheduled");
  $("#incCount").textContent =
    `${nInc} ${nInc === 1 ? "incidente" : "incidentes"}` +
    (nAn ? ` · ${nAn} ${nAn === 1 ? "anomalía menor" : "anomalías menores"}` : "") +
    (f.showScheduled ? ` · ${nSch} cierres programados` : "");
  body.textContent = "";
  $("#incEmpty").hidden = rows.length > 0;
  for (const x of rows) {
    const tr = document.createElement("tr");
    tr.dataset.id = x.id;
    tr.className = x.type === "incident" ? "" : `is-${x.type}`;
    if (x.id === state.selectedId) tr.classList.add("is-selected");
    const s = toWall(x.start), e = toWall(x.end);
    const drop = Math.abs(dropOf(x));
    const sevKey = x.type === "incident" ? x.severity : x.type;
    const sevText = x.type === "scheduled" ? "Programado" : x.type === "anomaly" ? "Anomalía" : SEV_LABEL[x.severity] || x.severity;

    const td1 = document.createElement("td");
    td1.dataset.label = "Inicio";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "row-btn";
    btn.setAttribute("aria-pressed", String(x.id === state.selectedId));
    btn.innerHTML = `<span class="row-btn__date"></span><span class="row-btn__sub"></span>`;
    btn.querySelector(".row-btn__date").textContent = fmtDateTime(s);
    btn.querySelector(".row-btn__sub").textContent = `hasta ${fmtTime(e)} · ver en la serie`;
    btn.setAttribute("aria-label", `${sevText}: ${fmtDateTime(s)}, caída ${fmtSignedPct(dropOf(x))}. Ver en la serie.`);
    td1.appendChild(btn);

    const td2 = document.createElement("td");
    td2.dataset.label = "Duración";
    td2.className = "num";
    td2.textContent = fmtDuration(x.duration_min);

    const td3 = document.createElement("td");
    td3.dataset.label = "Caída";
    td3.innerHTML = `<span class="drop"><span class="drop__track" aria-hidden="true"><span class="drop__bar drop__bar--${sevKey}" style="--w:${Math.min(100, drop)}%"></span></span><span class="num"></span></span>`;
    td3.querySelector(".num").textContent = fmtSignedPct(dropOf(x));

    const td4 = document.createElement("td");
    td4.dataset.label = "Severidad";
    td4.innerHTML = `<span class="sev sev--${sevKey}"><i class="sev-dot sev-dot--${sevKey}" aria-hidden="true"></i></span>`;
    td4.firstChild.append(sevText);

    const td5 = document.createElement("td");
    td5.dataset.label = "Descripción";
    td5.className = "desc";
    td5.textContent = x.description || "";
    if (x.min_value != null) {
      const sm = document.createElement("span");
      sm.className = "desc__meta";
      sm.textContent = `Mínimo ${fmtCompact(x.min_value, 2)} a las ${fmtTime(toWall(x.min_ts))} · esperado ${fmtCompact(x.baseline_value, 2)}`;
      td5.appendChild(sm);
    }
    tr.append(td1, td2, td3, td4, td5);
    body.appendChild(tr);
  }
}

/* =================================================================== tabla diaria (equivalente accesible) */
function renderDailyTable() {
  const body = $("#dailyBody");
  body.textContent = "";
  for (const r of state.daily) {
    const tr = document.createElement("tr");
    const cells = [
      fmtDay(toWall(r.date)) + (r.is_partial ? " (parcial)" : ""),
      fmtCompact(r.median_afternoon, 2),
      fmtCompact(r.max, 2),
      fmtTime(toWall(r.peak_ts)),
      r.min_operating_hours != null ? fmtCompact(r.min_operating_hours, 2) : "—",
      fmtPct(r.coverage_pct, 1),
      String(r.incidents),
    ];
    cells.forEach((c, i) => {
      const td = document.createElement(i === 0 ? "th" : "td");
      if (i === 0) td.scope = "row";
      else td.className = "num";
      td.textContent = c;
      tr.appendChild(td);
    });
    body.appendChild(tr);
  }
}

/* =================================================================== header + sobre los datos */
function renderMeta() {
  const s = state.summary;
  const [a, b] = state.range;
  $("#rangeLabel").textContent = `${fmtRange(a, b)} · hora Colombia`;
  // La API reporta cobertura incluyendo el apagado nocturno (pct) y sin él (pct_excluding_nightly).
  const cov = s.coverage.pct_excluding_nightly ?? s.coverage.pct;
  $("#coverageLabel").textContent = `Cobertura ${fmtPct(cov, 1)}`;
  $("#coverageChip").title = `Cobertura en la ventana de monitoreo (sin el apagado nocturno). ${fmtInt(s.coverage.points)} lecturas válidas.`;

  $("#aboutMetric").textContent = s.metric.name;
  $("#aboutDesc").textContent = s.metric.description;
  $("#aboutInterval").textContent = `Cada ${s.metric.interval_seconds} s`;
  $("#aboutTz").textContent = `${s.metric.timezone} (UTC−5)`;
  $("#aboutRange").textContent = `${fmtDateTime(a)} → ${fmtDateTime(b)}`;
  $("#aboutCoverage").textContent = s.coverage.pct_excluding_nightly != null
    ? `${fmtPct(s.coverage.pct_excluding_nightly, 2)} en horario de monitoreo (${fmtPct(s.coverage.pct, 1)} contando la noche) · ${fmtInt(s.coverage.points)} lecturas válidas${s.coverage.invalid_points ? `, ${s.coverage.invalid_points} descartadas` : ""}`
    : `${fmtPct(s.coverage.pct, 1)} · ${fmtInt(s.coverage.points)} de ${fmtInt(s.coverage.expected_points)} lecturas`;
  const nightly = state.gaps.filter((g) => g.kind === "nightly");
  const missing = state.gaps.filter((g) => g.kind !== "nightly").sort((x, y) => y.duration_min - x.duration_min);
  const big = missing[0];
  $("#aboutGaps").textContent =
    `${nightly.length} huecos nocturnos (~00:06–06:11, sin monitoreo) y ${missing.length} cortes en la captura` +
    (big ? `; el mayor: ${fmtDay(toWall(big.start))} ${fmtTime(toWall(big.start))}–${fmtTime(toWall(big.end))} (${fmtDuration(big.duration_min)}).` : ".") +
    (state.daily.some((r) => r.is_partial) ? ` El ${fmtDayLong(toWall(state.daily.find((r) => r.is_partial).date))} es parcial.` : "");
}

/* =================================================================== estado del gráfico */
function onSeriesStatus({ loading, res, capped, mode }) {
  const el = $("#seriesRes");
  const m = mode ?? state.filters?.resolution ?? "auto";
  el.textContent = `Resolución ${RES_LABEL[res] || res}${m === "auto" ? " · automática" : ""}${capped ? " (ajustada para no saturar)" : ""}`;
  $("#seriesLoading").hidden = !loading;
}

/* =================================================================== carga */
async function loadHeatmap() {
  const metric = state.filters.heatMetric;
  const card = $("#heatCard");
  card.classList.add("is-refetching");
  try {
    if (!state.heat[metric]) state.heat[metric] = await api.getHeatmap(metric);
    heat.setData(state.heat[metric], metric);
    $("#heatMax").textContent = fmtCompact(heat.maxValue(), 1);
    $("#heatMetricLabel").textContent = metric === "max" ? "máximo por hora" : "promedio por hora";
  } finally {
    card.classList.remove("is-refetching");
  }
}

async function load() {
  document.body.classList.remove("has-error");
  $("#loadError").hidden = true;
  try {
    const summary = await api.getSummary(); // sondea la API (o cae a mocks)
    state.summary = summary;
    state.range = [toWall(summary.range.start), toWall(summary.range.end)];
    const [daily, incidents, gaps, overview] = await Promise.all([
      api.getDaily(),
      api.getIncidents("all"),
      api.getGaps(),
      api.getSeries({ start: summary.range.start, end: summary.range.end, resolution: "5m", baseline: true }),
    ]);
    state.daily = daily;
    state.incidents = incidents;
    state.gaps = gaps;
    state.dates = daily.map((r) => r.date);
    const pts = overview.points.map(([t, v]) => [toWall(t), v]);
    const bl = (overview.baseline || []).map(([t, v]) => [toWall(t), v]);
    state.overview = { points: pts, baseline: bl, baselineMap: new Map(bl) };
    if (!state.filters) {
      state.filters = defaultFilters();
      initFilters();
    }

    renderMeta();
    ts.setAnnotations({ incidents, gaps });
    ts.setOverview(overview, state.range);
    bars.setData(daily);
    heat.setIncidents(incidents);
    await loadHeatmap();
    renderDailyTable();
    onFiltersChanged();
    $$(".is-loading").forEach((el) => el.classList.remove("is-loading"));
    document.body.classList.add("is-ready");
  } catch (err) {
    console.error(err);
    document.body.classList.add("has-error");
    $("#loadError").hidden = false;
    $("#loadErrorMsg").textContent = "No se pudieron cargar los datos ni desde la API ni desde los datos de demostración.";
  }
}

/* =================================================================== tooltips informativos */
function initInfoTips() {
  // WCAG 1.4.13: descartable con Escape sin mover el puntero
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    $$(".has-tip").forEach((t) => t.classList.add("tip-dismissed"));
  });
  $$(".has-tip").forEach((t) => {
    const reset = () => t.classList.remove("tip-dismissed");
    t.addEventListener("mouseleave", reset);
    t.addEventListener("focusout", reset);
  });
}

/* =================================================================== boot */
function boot() {
  if (!window.echarts) {
    $("#loadError").hidden = false;
    $("#loadErrorMsg").textContent = "No se pudo cargar la librería de gráficos (ECharts). Revisa la conexión.";
    return;
  }
  ts = createTimeSeries($("#seriesChart"), {
    fetchSeries: (q) => api.getSeries(q),
    onStatus: onSeriesStatus,
  });
  heat = createHeatmap($("#heatChart"), {
    onCellClick: (a, b) => { selectIncident(null, { zoom: false }); ts.focus(a, b); scrollToSeries(); },
  });
  bars = createDailyBars($("#dailyChart"), {
    onDayClick: (a, b) => { selectIncident(null, { zoom: false }); ts.focus(a, b); scrollToSeries(); },
  });
  initTheme();
  initGlass({ theme: document.documentElement.dataset.theme });
  initGlassInteraction();
  renderSource(api.getSource());
  api.onSourceChange(renderSource);
  initInfoTips();
  initChat();

  $("#incBody").addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-id]");
    if (tr) selectIncident(tr.dataset.id);
  });
  $("#resetZoom").addEventListener("click", () => { selectIncident(null, { zoom: false }); ts.resetZoom(); });
  $("#retryLoad").addEventListener("click", load);
  load();
}

function scrollToSeries() {
  const card = $("#seriesCard");
  if (card.getBoundingClientRect().top < 0) card.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
}

boot();
