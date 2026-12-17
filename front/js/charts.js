/* Gráficos ECharts: serie de tiempo (protagonista), heatmap día × hora y barras por día.
 * Todos leen colores desde los tokens CSS para re-tematizarse en claro/oscuro.
 */
import {
  toWall, toIso, fmtTime, fmtDay, fmtDayShort, fmtDateTime, fmtInt, fmtAxis, fmtCompact,
  fmtSignedPct, esc, RES_LABEL, RES_MS, MIN, HOUR, DAY,
  dropOf, fmtPct,
} from "./format.js";

const echarts = window.echarts;
export const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const coarsePointer = () => window.matchMedia("(pointer: coarse)").matches;

/* ---------------------------------------------------------------- tokens */
export function tokens() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n) => cs.getPropertyValue(n).trim();
  return {
    font: v("--font-sans"),
    mono: v("--font-mono"),
    surface: v("--surface"),
    surface3: v("--surface-3"),
    text: v("--text"),
    text2: v("--text-2"),
    text3: v("--text-3"),
    grid: v("--grid"),
    axis: v("--axis"),
    series: v("--series"),
    seriesArea: v("--series-area"),
    baseline: v("--baseline"),
    context: v("--context"),
    series2: v("--series-2"),
    crit: v("--crit"),
    critWash: v("--crit-wash"),
    critWashStrong: v("--crit-wash-strong"),
    gapWash: v("--gap-wash"),
    gapWashMissing: v("--gap-wash-missing"),
    schedWash: v("--sched-wash"),
    anomWash: v("--anom-wash"),
    accentSoft: v("--accent-soft"),
    heat: [1, 2, 3, 4, 5, 6].map((i) => v(`--heat-${i}`)),
  };
}

/** Techo del eje Y al millón siguiente (con un poco de aire), en lugar del "8 M" automático. */
const niceMax = ({ max }) => (max > 0 ? Math.ceil((max * 1.04) / 1e6) * 1e6 : 1);

function baseText(t) {
  return { fontFamily: t.font, color: t.text3, fontSize: 12 };
}

function onResize(chart, el) {
  const ro = new ResizeObserver(() => chart.resize());
  ro.observe(el);
}

/* ================================================================ SERIE */

const OVERVIEW_RES = "5m";

export function chooseResolution(spanMs) {
  if (spanMs <= 4 * HOUR) return "10s";
  if (spanMs <= 36 * HOUR) return "1m";
  if (spanMs <= 5 * DAY) return "5m";
  return "15m";
}
/** Si una resolución fija generaría demasiados puntos, sube a la siguiente más gruesa. */
function capResolution(res, spanMs, maxPoints = 6000) {
  const order = ["10s", "1m", "5m", "15m", "1h"];
  let i = order.indexOf(res);
  while (i < order.length - 1 && spanMs / RES_MS[order[i]] > maxPoints) i++;
  return order[i];
}

let seriesInstance = null;

/**
 * Hook público: hace zoom de la serie a [start, end] (ISO, Date o wall ms).
 * Pensado para que el asistente pueda señalar momentos en el gráfico.
 */
export function focusChart(start, end, opts = {}) {
  if (!seriesInstance) return false;
  seriesInstance.focus(toWall(start), toWall(end), { incidentId: opts.incidentId ?? null });
  if (opts.scroll) {
    const card = document.getElementById("seriesCard");
    const r = card?.getBoundingClientRect();
    if (r && (r.top < 0 || r.top > window.innerHeight * 0.5)) {
      card.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
    }
  }
  return true;
}
window.focusChart = focusChart;

export function createTimeSeries(el, { fetchSeries, onStatus }) {
  const chart = echarts.init(el, null, { renderer: "canvas" });
  onResize(chart, el);

  const st = {
    range: null,          // [a, b] wall ms (extensión del eje)
    overview: null,       // { points:[[ms,v]], baseline:[[ms,v]] }
    detail: null,         // { a, b, res, points, baseline }
    view: null,           // [a, b] zoom actual
    resMode: "auto",
    resEffective: OVERVIEW_RES,
    capped: false,
    inFilter: () => true,
    filterActive: false,
    incidents: [],
    gaps: [],
    showScheduled: false,
    selectedId: null,
    firstPaint: true,
    reqId: 0,
    pending: null,
  };

  function normalize(arr) {
    return (arr || []).map(([ts, v]) => [toWall(ts), v == null ? null : Number(v)]);
  }

  function merged(key) {
    const ov = st.overview?.[key] || [];
    if (!st.detail) return ov;
    const { a, b } = st.detail;
    const det = st.detail[key] || [];
    const before = ov.filter(([t]) => t < a);
    const after = ov.filter(([t]) => t > b);
    // null de separación para no unir resoluciones distintas con una diagonal falsa
    return [...before, ...(before.length ? [[a - 1, null]] : []), ...det, ...(after.length ? [[b + 1, null]] : []), ...after];
  }

  function markAreas(t) {
    const areas = [];
    for (const g of st.gaps) {
      const missing = g.kind !== "nightly";
      areas.push([
        {
          name: missing ? "Sin datos" : "Sin monitoreo nocturno",
          xAxis: toWall(g.start),
          itemStyle: { color: missing ? t.gapWashMissing : t.gapWash },
          label: missing && g.duration_min >= 20
            ? { show: true, position: "insideBottom", distance: 8, color: t.text3, fontSize: 11, formatter: "Sin datos" }
            : { show: false },
        },
        { xAxis: toWall(g.end) },
      ]);
    }
    for (const inc of st.incidents) {
      if (inc.type === "scheduled" && !st.showScheduled) continue;
      const sel = inc.id === st.selectedId;
      const isInc = inc.type === "incident";
      const wash = isInc ? (sel ? t.critWashStrong : t.critWash) : inc.type === "anomaly" ? t.anomWash : t.schedWash;
      areas.push([
        {
          name: inc.id,
          xAxis: toWall(inc.start),
          itemStyle: {
            color: wash,
            borderColor: sel ? (isInc ? t.crit : t.text3) : "transparent",
            borderWidth: sel ? 1 : 0,
          },
          label: isInc || sel
            ? { show: true, position: "insideTop", distance: 6, color: t.text2, fontSize: 11, fontWeight: 600, formatter: fmtSignedPct(dropOf(inc)) }
            : { show: false },
        },
        { xAxis: Math.max(toWall(inc.end), toWall(inc.start) + MIN) },
      ]);
    }
    return areas;
  }

  function tooltipHtml(params, t) {
    const ps = Array.isArray(params) ? params : [params];
    if (!ps.length) return "";
    const ts = ps[0].axisValue;
    const pick = (name) => ps.find((p) => p.seriesName === name)?.data?.[1];
    let v = pick("Tiendas visibles");
    if (v == null) v = pick("Fuera del filtro");
    const b = pick("Esperado (baseline)");
    const res = st.detail && ts >= st.detail.a && ts <= st.detail.b ? st.detail.res : OVERVIEW_RES;
    const inc = st.incidents.find((x) => (x.type !== "scheduled" || st.showScheduled) && ts >= toWall(x.start) && ts <= toWall(x.end));
    const gap = st.gaps.find((g) => ts >= toWall(g.start) && ts <= toWall(g.end));

    let rows = "";
    if (v == null) {
      rows = `<div class="viz-tip__value viz-tip__value--muted">Sin datos</div>
        <div class="viz-tip__meta">${gap ? (gap.kind === "nightly" ? "Hueco nocturno habitual" : "Hueco en la captura") : "Sin observaciones en este intervalo"}</div>`;
    } else {
      const delta = b ? ((v - b) / b) * 100 : null;
      const deltaCls = delta == null ? "" : delta <= -10 ? "is-bad" : delta >= 0 ? "is-good" : "";
      rows = `<div class="viz-tip__value">${fmtInt(v)}</div>
        <div class="viz-tip__label">tiendas visibles${res !== "10s" ? ` · promedio ${RES_LABEL[res]}` : ""}</div>
        ${b ? `<dl class="viz-tip__rows">
          <div><dt><i class="key key--dash"></i>Esperado</dt><dd>${fmtInt(b)}</dd></div>
          <div><dt>Diferencia</dt><dd class="${deltaCls}">${fmtSignedPct(delta, 1)}</dd></div>
        </dl>` : ""}`;
    }
    const flag = { incident: ["is-crit", esc(inc?.severity), "Incidente"], anomaly: ["", "anomaly", "Anomalía menor"], scheduled: ["", "scheduled", "Cierre programado"] }[inc?.type];
    const incHtml = inc && flag
      ? `<div class="viz-tip__flag ${flag[0]}">
           <span class="sev-dot sev-dot--${flag[1]}"></span>
           ${flag[2]} · ${fmtSignedPct(dropOf(inc))}
         </div>`
      : "";
    return `<div class="viz-tip"><div class="viz-tip__time">${fmtDateTime(ts, res === "10s")}</div>${rows}${incHtml}</div>`;
  }

  function option() {
    const t = tokens();
    const pts = merged("points");
    const base = merged("baseline");
    const flt = st.inFilter;
    const inArr = new Array(pts.length);
    const outArr = st.filterActive ? new Array(pts.length) : null;
    for (let i = 0; i < pts.length; i++) {
      const [ts, v] = pts[i];
      const ok = flt(ts);
      inArr[i] = [ts, ok ? v : null];
      if (outArr) {
        const edge = !ok || (i > 0 && !flt(pts[i - 1][0])) || (i < pts.length - 1 && !flt(pts[i + 1][0]));
        outArr[i] = [ts, edge ? v : null];
      }
    }
    const allowInside = !coarsePointer();
    const animate = st.firstPaint && !reducedMotion();
    const narrow = el.clientWidth < 560;

    return {
      useUTC: true,
      animation: animate,
      animationDuration: 600,
      animationEasing: "cubicOut",
      animationDurationUpdate: 0,
      textStyle: baseText(t),
      grid: { left: narrow ? 44 : 56, right: narrow ? 8 : 16, top: 20, bottom: narrow ? 64 : 72 },
      xAxis: {
        type: "time",
        min: st.range?.[0],
        max: st.range?.[1],
        axisLine: { lineStyle: { color: t.axis } },
        axisTick: { show: false },
        splitLine: { show: false },
        axisLabel: {
          color: t.text3,
          fontSize: 11,
          hideOverlap: true,
          formatter: (val) => {
            const d = new Date(val);
            return d.getUTCHours() === 0 && d.getUTCMinutes() === 0 ? `{day|${fmtDayShort(val)}}` : fmtTime(val);
          },
          rich: { day: { color: t.text2, fontWeight: 600, fontSize: 11 } },
        },
      },
      yAxis: {
        type: "value",
        min: 0,
        max: niceMax,
        splitNumber: 4,
        axisLabel: { color: t.text3, fontSize: 11, formatter: fmtAxis },
        splitLine: { lineStyle: { color: t.grid, width: 1 } },
      },
      dataZoom: [
        {
          type: "inside",
          xAxisIndex: 0,
          filterMode: "none",
          disabled: !allowInside,
          zoomOnMouseWheel: true,
          moveOnMouseMove: true,
          moveOnMouseWheel: false,
          minValueSpan: 20 * MIN,
          startValue: st.view?.[0],
          endValue: st.view?.[1],
        },
        {
          type: "slider",
          xAxisIndex: 0,
          filterMode: "none",
          height: 28,
          bottom: 14,
          left: narrow ? 44 : 56,
          right: narrow ? 14 : 22,
          minValueSpan: 20 * MIN,
          brushSelect: false,
          startValue: st.view?.[0],
          endValue: st.view?.[1],
          borderColor: t.grid,
          backgroundColor: "transparent",
          fillerColor: t.accentSoft,
          dataBackground: { lineStyle: { color: t.baseline, width: 1, opacity: 0.6 }, areaStyle: { color: t.baseline, opacity: 0.08 } },
          selectedDataBackground: { lineStyle: { color: t.series, width: 1 }, areaStyle: { color: t.series, opacity: 0.12 } },
          handleStyle: { color: t.surface, borderColor: t.text3, borderWidth: 1 },
          moveHandleStyle: { color: t.text3, opacity: 0.35 },
          emphasis: { handleStyle: { borderColor: t.series }, moveHandleStyle: { color: t.series, opacity: 0.6 } },
          textStyle: { color: t.text3, fontSize: 11, fontFamily: t.font },
          labelFormatter: (val) => fmtDateTime(val),
          showDetail: !narrow,
        },
      ],
      tooltip: {
        trigger: "axis",
        confine: true,
        backgroundColor: "transparent",
        borderWidth: 0,
        padding: 0,
        extraCssText: "box-shadow:none;",
        transitionDuration: 0,
        axisPointer: { type: "line", lineStyle: { color: t.text3, width: 1 }, label: { show: false } },
        formatter: (p) => tooltipHtml(p, t),
      },
      series: [
        {
          name: "Esperado (baseline)",
          type: "line",
          data: base,
          showSymbol: false,
          connectNulls: false,
          z: 2,
          silent: true,
          lineStyle: { color: t.baseline, width: 1.25, type: [5, 4] },
          emphasis: { disabled: true },
        },
        ...(outArr
          ? [{
              name: "Fuera del filtro",
              type: "line",
              data: outArr,
              showSymbol: false,
              connectNulls: false,
              z: 3,
              lineStyle: { color: t.context, width: 1.5 },
              emphasis: { disabled: true },
            }]
          : []),
        {
          name: "Tiendas visibles",
          type: "line",
          data: inArr,
          showSymbol: false,
          symbolSize: 8,
          connectNulls: false,
          z: 4,
          lineStyle: { color: t.series, width: 2, cap: "round", join: "round" },
          itemStyle: { color: t.series, borderColor: t.surface, borderWidth: 2 },
          areaStyle: { color: t.seriesArea },
          emphasis: { disabled: true },
          markArea: { silent: true, data: markAreas(t) },
        },
      ],
    };
  }

  function render() {
    if (!st.overview) return;
    chart.setOption(option(), { notMerge: true, lazyUpdate: false });
    st.firstPaint = false;
  }

  function currentExtent() {
    try {
      const axis = chart.getModel().getComponent("xAxis", 0).axis;
      const [a, b] = axis.scale.getExtent();
      return [Math.round(a), Math.round(b)];
    } catch {
      return st.view || st.range;
    }
  }

  function wantedRes(span) {
    if (st.resMode === "auto") return { res: chooseResolution(span), capped: false };
    const res = capResolution(st.resMode, span);
    return { res, capped: res !== st.resMode };
  }

  async function ensureResolution() {
    const [a, b] = st.view || st.range;
    const span = b - a;
    const { res, capped } = wantedRes(span);
    st.capped = capped;
    if (res === OVERVIEW_RES) {
      const changed = st.detail !== null;
      st.detail = null;
      st.resEffective = res;
      report();
      if (changed) render();
      return;
    }
    const covers = (d) => d && d.res === res && a >= d.a && b <= d.b;
    if (covers(st.detail)) {
      st.resEffective = res;
      report();
      return;
    }
    if (covers(st.pending)) return; // ya hay una petición en vuelo que cubre esta vista
    const pad = Math.max(span * 0.5, 15 * MIN);
    const coarse = res === "15m" || res === "1h";
    const fa = coarse ? st.range[0] : Math.max(st.range[0], a - pad);
    const fb = coarse ? st.range[1] : Math.min(st.range[1], b + pad);
    const id = ++st.reqId;
    st.pending = { a: fa, b: fb, res };
    onStatus?.({ loading: true, res, capped });
    el.closest(".card")?.classList.add("is-refetching");
    try {
      const data = await fetchSeries({ start: toIso(fa), end: toIso(fb), resolution: res });
      if (id !== st.reqId) return;
      const got = data.resolution || res;
      st.detail = { a: fa, b: fb, res: got, points: normalize(data.points), baseline: normalize(data.baseline) };
      st.resEffective = got;
      render();
    } catch (err) {
      console.warn("[serie] no se pudo cargar el detalle", err);
    } finally {
      if (id === st.reqId) {
        st.pending = null;
        el.closest(".card")?.classList.remove("is-refetching");
      }
      report();
    }
  }

  function report() {
    onStatus?.({ loading: false, res: st.resEffective, capped: st.capped, mode: st.resMode, view: st.view || st.range });
  }

  let zoomTimer = 0;
  chart.on("datazoom", () => {
    clearTimeout(zoomTimer);
    zoomTimer = setTimeout(() => {
      st.view = currentExtent();
      ensureResolution();
    }, 180);
  });

  attachPanGestures();

  /* ---------------- gestos: desplazar la ventana de tiempo ----------------
   * - Trackpad: deslizar con dos dedos a los lados (deltaX) o Shift + rueda → desplaza.
   *   La rueda vertical y el pellizco del trackpad (ctrl + rueda) siguen haciendo zoom (ECharts).
   * - Táctil: un dedo en horizontal → desplaza (con inercia al soltar); dos dedos → pellizco para
   *   acercar/alejar. touch-action: pan-y deja el scroll vertical de la página al navegador.
   * - El cambio de resolución lo sigue disparando el evento datazoom (con debounce). */
  function attachPanGestures() {
    const MIN_SPAN = 20 * MIN;
    const plotRect = () => {
      try { return chart.getModel().getComponent("grid", 0).coordinateSystem.getRect(); }
      catch { return { x: 0, width: el.clientWidth || 1 }; }
    };
    let queued = null, raf = 0;
    /** Aplica una ventana [a, b] acotada al rango, agrupando las peticiones por frame. */
    function setView(a, b) {
      if (!st.range) return false;
      const [r0, r1] = st.range;
      const span = Math.min(b - a, r1 - r0);
      let hit = false;
      if (a < r0) { a = r0; hit = true; }
      if (a + span > r1) { a = r1 - span; hit = true; }
      st.view = [a, a + span];
      queued = st.view;
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          if (queued) chart.dispatchAction({ type: "dataZoom", startValue: queued[0], endValue: queued[1] });
        });
      }
      return hit;
    }
    /** Desplaza la ventana `dpx` píxeles del área del gráfico (positivo = hacia fechas posteriores). */
    function panPx(dpx) {
      const [a, b] = st.view || st.range;
      const ms = (dpx * (b - a)) / Math.max(1, plotRect().width);
      return setView(a + ms, b + ms);
    }

    /* inercia al soltar (proyección exponencial, como el scroll nativo) */
    let inertia = 0;
    const stopInertia = () => { cancelAnimationFrame(inertia); inertia = 0; };
    function fling(v) { // v en px/ms
      if (reducedMotion() || Math.abs(v) < 0.08) return;
      let last = performance.now();
      const step = (now) => {
        const dt = Math.min(32, now - last);
        last = now;
        const hit = panPx(v * dt);
        v *= Math.pow(0.995, dt);
        inertia = !hit && Math.abs(v) > 0.02 ? requestAnimationFrame(step) : 0;
      };
      inertia = requestAnimationFrame(step);
    }

    /* trackpad / rueda horizontal */
    el.addEventListener("wheel", (e) => {
      if (e.ctrlKey) return; // pellizco del trackpad → zoom de ECharts
      const horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey;
      if (!horizontal) return; // rueda vertical → zoom de ECharts
      e.preventDefault(); // también evita el gesto atrás/adelante del navegador
      e.stopPropagation();
      stopInertia();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientWidth : 1;
      const d = Math.abs(e.deltaX) >= Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      panPx(d * unit);
    }, { capture: true, passive: false });

    /* táctil: arrastre horizontal y pellizco */
    const pts = new Map();
    let mode = null; // null | "pending" | "pan" | "pinch"
    let start = null, lastX = 0, samples = [], pinch = null, gestured = false;
    // al soltar tras un arrastre o pellizco, ECharts mostraría el tooltip bajo el dedo: se oculta
    const hideTipSoon = () => setTimeout(() => chart.dispatchAction({ type: "hideTip" }), 0);
    const midOf = () => {
      const [p, q] = [...pts.values()];
      return { x: (p.x + q.x) / 2, dist: Math.hypot(p.x - q.x, p.y - q.y) };
    };
    const localX = (clientX) => clientX - el.getBoundingClientRect().left;
    function beginPinch() {
      const m = midOf();
      const r = plotRect();
      const [a, b] = st.view || st.range;
      const frac = Math.min(1, Math.max(0, (localX(m.x) - r.x) / r.width));
      pinch = { dist: Math.max(1, m.dist), span: b - a, anchor: a + frac * (b - a) };
      mode = "pinch";
    }
    el.addEventListener("pointerdown", (e) => {
      // el ratón (y el toque en equipos híbridos con puntero fino) lo maneja el dataZoom de ECharts
      if (e.pointerType === "mouse" || !coarsePointer()) return;
      stopInertia();
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size === 1) {
        mode = "pending";
        start = { x: e.clientX, y: e.clientY };
        lastX = e.clientX;
        samples = [];
      } else if (pts.size === 2) {
        beginPinch();
        gestured = true;
        chart.dispatchAction({ type: "hideTip" });
      }
    });
    el.addEventListener("pointermove", (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (mode === "pending") {
        const dx = e.clientX - start.x, dy = e.clientY - start.y;
        if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy) * 1.2) {
          mode = "pan";
          gestured = true;
          lastX = e.clientX;
          try { el.setPointerCapture(e.pointerId); } catch {}
          chart.dispatchAction({ type: "hideTip" });
        } else if (Math.abs(dy) > 10) {
          mode = null; // gesto vertical: es scroll de la página
        }
        return;
      }
      if (mode === "pan") {
        const d = lastX - e.clientX; // dedo a la izquierda → fechas posteriores
        lastX = e.clientX;
        panPx(d);
        const now = performance.now();
        samples.push({ t: now, d });
        while (samples.length && now - samples[0].t > 100) samples.shift();
      } else if (mode === "pinch" && pts.size >= 2) {
        const m = midOf();
        const r = plotRect();
        const full = st.range[1] - st.range[0];
        const span = Math.min(full, Math.max(MIN_SPAN, (pinch.span * pinch.dist) / Math.max(1, m.dist)));
        const frac = Math.min(1, Math.max(0, (localX(m.x) - r.x) / r.width));
        setView(pinch.anchor - frac * span, pinch.anchor - frac * span + span);
      }
    });
    const end = (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.delete(e.pointerId);
      if (mode === "pinch" && pts.size === 1) { // queda un dedo: sigue desplazando sin salto
        const [p] = [...pts.values()];
        mode = "pan";
        lastX = p.x;
        samples = [];
        return;
      }
      if (mode === "pan" && pts.size === 0) {
        const dt = samples.length > 1 ? samples[samples.length - 1].t - samples[0].t : 0;
        const dist = samples.reduce((s, x) => s + x.d, 0);
        if (e.type === "pointerup" && dt > 0) fling(dist / dt);
        mode = null;
      }
      if (pts.size === 0) {
        mode = null;
        if (gestured) { gestured = false; hideTipSoon(); }
      }
    };
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
  }

  const api = {
    chart,
    setOverview(data, range) {
      st.range = range;
      st.overview = { points: normalize(data.points), baseline: normalize(data.baseline) };
      if (!st.view) st.view = range;
      render();
      report();
    },
    setAnnotations({ incidents, gaps }) {
      st.incidents = incidents || [];
      st.gaps = gaps || [];
      render();
    },
    setFilter(fn, active) {
      st.inFilter = fn;
      st.filterActive = active;
      render();
    },
    setShowScheduled(v) { st.showScheduled = v; render(); },
    setSelected(id) { st.selectedId = id; render(); },
    setResolution(mode) { st.resMode = mode; ensureResolution(); },
    zoomTo(a, b) {
      a = Math.max(st.range[0], a);
      b = Math.min(st.range[1], b);
      st.view = [a, b];
      chart.dispatchAction({ type: "dataZoom", startValue: a, endValue: b });
      ensureResolution();
    },
    /** Zoom + resaltado opcional de un incidente (null limpia el resaltado). */
    focus(a, b, { incidentId = null } = {}) {
      if (st.selectedId !== incidentId) { st.selectedId = incidentId; render(); }
      api.zoomTo(a, b);
    },
    resetZoom() { api.zoomTo(st.range[0], st.range[1]); },
    rerender: render,
    getView: () => st.view || st.range,
  };
  seriesInstance = api;
  return api;
}

/* ================================================================ HEATMAP */

export function createHeatmap(el, { onCellClick }) {
  const chart = echarts.init(el, null, { renderer: "canvas" });
  onResize(chart, el);
  const st = { data: null, incidents: [], inFilter: () => true, metric: "mean", first: true };

  function cellHasIncident(dayKey, hour) {
    const a = toWall(dayKey) + hour * HOUR, b = a + HOUR;
    return st.incidents.find((x) => x.type === "incident" && toWall(x.start) < b && toWall(x.end) > a);
  }

  function option() {
    const t = tokens();
    const { days, hours, cells } = st.data;
    const narrow = el.clientWidth < 560;
    let max = 0;
    for (const c of cells) if (c[2] != null && c[2] > max) max = c[2];
    const data = [];
    for (const [d, h, v] of cells) {
      if (v == null) continue;
      const dayMs = toWall(days[d]);
      const inF = st.inFilter(dayMs + h * HOUR + 30 * MIN);
      const inc = cellHasIncident(days[d], h);
      data.push({
        value: [h, d, v],
        itemStyle: {
          opacity: inF ? 1 : 0.22,
          borderColor: inc ? t.crit : t.surface,
          borderWidth: inc ? 2 : narrow ? 1 : 2,
        },
      });
    }
    return {
      animation: st.first && !reducedMotion(),
      animationDuration: 400,
      textStyle: baseText(t),
      grid: { left: narrow ? 48 : 58, right: 6, top: 6, bottom: 28, show: true, backgroundColor: t.surface3, borderWidth: 0 },
      xAxis: {
        type: "category",
        data: hours.map((h) => String(h).padStart(2, "0")),
        axisLine: { show: false },
        axisTick: { show: false },
        splitArea: { show: false },
        axisLabel: { color: t.text3, fontSize: 11, interval: narrow ? 5 : 2, fontFamily: t.mono },
      },
      yAxis: {
        type: "category",
        inverse: true,
        data: days.map((d) => fmtDayShort(toWall(d))),
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: t.text2, fontSize: 11 },
      },
      visualMap: { show: false, min: 0, max: max || 1, dimension: 2, inRange: { color: t.heat } },
      tooltip: {
        trigger: "item",
        confine: true,
        backgroundColor: "transparent",
        borderWidth: 0,
        padding: 0,
        extraCssText: "box-shadow:none;",
        transitionDuration: 0,
        formatter: (p) => {
          const [h, d, v] = p.data.value;
          const inc = cellHasIncident(days[d], h);
          const dayMs = toWall(days[d]);
          return `<div class="viz-tip">
            <div class="viz-tip__time">${fmtDay(dayMs)} · ${String(h).padStart(2, "0")}:00–${String((h + 1) % 24).padStart(2, "0")}:00</div>
            <div class="viz-tip__value">${fmtCompact(v, 2)}</div>
            <div class="viz-tip__label">${st.metric === "max" ? "máximo" : "promedio"} de tiendas visibles</div>
            ${inc ? `<div class="viz-tip__flag is-crit"><span class="sev-dot sev-dot--${esc(inc.severity)}"></span>Incidente · ${fmtSignedPct(dropOf(inc))}</div>` : ""}
            <div class="viz-tip__hint">Clic para ver en la serie</div>
          </div>`;
        },
      },
      series: [{
        type: "heatmap",
        data,
        progressive: 0,
        itemStyle: { borderRadius: 3 },
        emphasis: { itemStyle: { borderColor: t.text, borderWidth: 1.5 } },
      }],
    };
  }

  chart.on("click", (p) => {
    if (p.componentType !== "series") return;
    const [h, d] = p.data.value;
    const start = toWall(st.data.days[d]) + h * HOUR;
    onCellClick?.(start - 30 * MIN, start + HOUR + 30 * MIN);
  });

  function render() {
    if (!st.data) return;
    chart.setOption(option(), { notMerge: true });
    st.first = false;
  }
  return {
    chart,
    setData(data, metric) { st.data = data; st.metric = metric; render(); },
    setIncidents(list) { st.incidents = list || []; render(); },
    setFilter(fn) { st.inFilter = fn; render(); },
    maxValue() {
      if (!st.data) return 0;
      return st.data.cells.reduce((m, c) => (c[2] != null && c[2] > m ? c[2] : m), 0);
    },
    rerender: render,
  };
}

/* ================================================================ BARRAS POR DÍA */

export function createDailyBars(el, { onDayClick }) {
  const chart = echarts.init(el, null, { renderer: "canvas" });
  onResize(chart, el);
  const st = { rows: null, dayIn: () => true, first: true };

  function option() {
    const t = tokens();
    const rows = st.rows;
    const narrow = el.clientWidth < 520;
    const partialDecal = { symbol: "rect", symbolSize: 1, dashArrayX: [1, 0], dashArrayY: [2, 3], rotation: Math.PI / 4, color: "rgba(255,255,255,0.45)" };
    const item = (r, value, color) => {
      const inF = st.dayIn(r.date);
      return {
        value,
        itemStyle: { color, opacity: !inF ? 0.25 : r.is_partial ? 0.55 : 1, decal: r.is_partial ? partialDecal : null },
      };
    };
    return {
      animation: st.first && !reducedMotion(),
      animationDuration: 500,
      animationEasing: "cubicOut",
      textStyle: baseText(t),
      aria: { enabled: false },
      grid: { left: narrow ? 40 : 48, right: 8, top: 14, bottom: 44 },
      xAxis: {
        type: "category",
        data: rows.map((r) => r.date),
        axisLine: { lineStyle: { color: t.axis } },
        axisTick: { show: false },
        axisLabel: {
          color: t.text3,
          fontSize: 11,
          interval: 0,
          formatter: (d) => {
            const r = rows.find((x) => x.date === d);
            const w = toWall(d);
            const [wd, num] = fmtDayShort(w).split(" ");
            return `{wd|${narrow ? wd.slice(0, 1).toUpperCase() : wd}}\n{n|${num}${r?.is_partial ? "*" : ""}}`;
          },
          rich: { wd: { color: t.text3, fontSize: 11, lineHeight: 15 }, n: { color: t.text2, fontWeight: 600, fontSize: 11, lineHeight: 15 } },
        },
      },
      yAxis: {
        type: "value",
        min: 0,
        max: niceMax,
        splitNumber: 3,
        axisLabel: { color: t.text3, fontSize: 11, formatter: fmtAxis },
        splitLine: { lineStyle: { color: t.grid } },
      },
      tooltip: {
        trigger: "axis",
        confine: true,
        axisPointer: { type: "shadow", shadowStyle: { color: t.accentSoft } },
        backgroundColor: "transparent",
        borderWidth: 0,
        padding: 0,
        extraCssText: "box-shadow:none;",
        transitionDuration: 0,
        formatter: (ps) => {
          const r = rows[ps[0].dataIndex];
          const w = toWall(r.date);
          return `<div class="viz-tip">
            <div class="viz-tip__time">${fmtDay(w)}${r.is_partial ? " · día parcial" : ""}</div>
            <dl class="viz-tip__rows">
              <div><dt><i class="key key--box key--series-fill"></i>Mediana de la tarde</dt><dd>${fmtCompact(r.median_afternoon, 2)}</dd></div>
              <div><dt><i class="key key--box key--series2"></i>Pico del día</dt><dd>${fmtCompact(r.max, 2)}</dd></div>
              <div><dt>Hora del pico</dt><dd>${fmtTime(toWall(r.peak_ts))}</dd></div>
              ${r.min_operating_hours != null ? `<div><dt>Mínimo 08–23 h</dt><dd>${fmtCompact(r.min_operating_hours, 2)}</dd></div>` : ""}
              <div><dt>Cobertura</dt><dd>${fmtPct(r.coverage_pct, 1)}</dd></div>
              <div><dt>Incidentes</dt><dd>${r.incidents}</dd></div>
            </dl>
            <div class="viz-tip__hint">Clic para ver el día en la serie</div>
          </div>`;
        },
      },
      series: [
        {
          name: "Mediana de la tarde",
          type: "bar",
          barMaxWidth: 14,
          barGap: "18%",
          itemStyle: { borderRadius: [4, 4, 0, 0] },
          data: rows.map((r) => item(r, r.median_afternoon, t.series)),
        },
        {
          name: "Pico del día",
          type: "bar",
          barMaxWidth: 14,
          itemStyle: { borderRadius: [4, 4, 0, 0] },
          data: rows.map((r) => item(r, r.max, t.series2)),
        },
      ],
    };
  }

  chart.on("click", (p) => {
    if (p.componentType !== "series") return;
    const r = st.rows[p.dataIndex];
    const d = toWall(r.date);
    onDayClick?.(d + 6 * HOUR, d + DAY + 10 * MIN);
  });
  // clic en cualquier punto de la columna (no solo sobre la barra)
  chart.getZr().on("click", (e) => {
    if (e.target || !st.rows) return;
    const pt = [e.offsetX, e.offsetY];
    if (!chart.containPixel("grid", pt)) return;
    const idx = chart.convertFromPixel({ seriesIndex: 0 }, pt)?.[0];
    const r = st.rows[Math.round(idx)];
    if (!r) return;
    const d = toWall(r.date);
    onDayClick?.(d + 6 * HOUR, d + DAY + 10 * MIN);
  });

  function render() {
    if (!st.rows) return;
    chart.setOption(option(), { notMerge: true });
    st.first = false;
  }
  return {
    chart,
    setData(rows) { st.rows = rows; render(); },
    setFilter(dayIn) { st.dayIn = dayIn; render(); },
    rerender: render,
  };
}

