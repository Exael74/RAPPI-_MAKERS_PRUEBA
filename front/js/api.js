/* Cliente de la API con caída automática a fixtures locales (front/mock/).
 *
 * Base configurable:
 *   - ?api=http://host:puerto   → usa esa API
 *   - ?api=mock                  → fuerza los datos de demostración
 *   - window.__API_BASE__        → definible antes de cargar los módulos
 *   - DEFAULT_API_BASE           → por defecto
 *
 * Política: la primera llamada sondea la API real. Si falla (red, timeout, HTTP ≠ 2xx),
 * la sesión pasa a modo "mock" y se notifica a la UI (badge "datos de demostración").
 */
import { toWall, toIso, RES_MS } from "./format.js";

export const DEFAULT_API_BASE = "http://localhost:8000";

const params = new URLSearchParams(location.search);
export const API_BASE = String(params.get("api") || window.__API_BASE__ || DEFAULT_API_BASE).replace(/\/+$/, "");
const MOCK_URL = new URL("../mock/", import.meta.url).href;
const TIMEOUT_MS = 15000; // margen para el arranque en frío de AWS Lambda (~5 s)

let mode = API_BASE === "mock" ? "mock" : "unknown"; // unknown | live | mock
const listeners = new Set();

export function getSource() { return mode; }
export function onSourceChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function setMode(next) {
  if (mode === next) return;
  mode = next;
  listeners.forEach((fn) => fn(mode));
}

async function fetchJson(url, { timeout = TIMEOUT_MS, ...init } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal, headers: { Accept: "application/json", ...(init.headers || {}) } });
    if (!res.ok) throw new Error(`HTTP ${res.status} en ${url}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function qs(query) {
  const q = new URLSearchParams();
  Object.entries(query || {}).forEach(([k, v]) => { if (v != null && v !== "") q.set(k, String(v)); });
  const s = q.toString();
  return s ? "?" + s : "";
}

async function call(path, query) {
  if (mode !== "mock") {
    try {
      const data = await fetchJson(API_BASE + path + qs(query));
      setMode("live");
      return data;
    } catch (err) {
      console.info(`[api] ${path} no disponible (${err.message || err.name}); usando datos de demostración.`);
      setMode("mock");
    }
  }
  return mock(path, query || {});
}

/* ------------------------------------------------------------------ endpoints */

export const getSummary = () => call("/api/summary");
export const getDaily = () => call("/api/daily");
export const getHeatmap = (metric = "mean") => call("/api/heatmap", { metric });
export const getHourlyProfile = (weekday) => call("/api/hourly-profile", { weekday });
export const getIncidents = (type = "all") => call("/api/incidents", { type });
export const getGaps = () => call("/api/gaps");

/** start/end: ISO o wall ms. resolution: 10s|1m|5m|15m|1h */
export function getSeries({ start, end, resolution = "5m", baseline = true } = {}) {
  return call("/api/series", {
    start: start != null ? toIso(toWall(start)) : undefined,
    end: end != null ? toIso(toWall(end)) : undefined,
    resolution,
    baseline,
  });
}

/* ------------------------------------------------------------------ chat */

export class ChatUnavailableError extends Error {
  constructor(reason) { super("El asistente no está disponible"); this.reason = reason; }
}
/** 429: el backend limita preguntas seguidas; `detail` trae el mensaje para el usuario. */
export class ChatRateLimitError extends Error {
  constructor(detail) { super(detail || "Demasiadas preguntas seguidas. Espera un momento."); this.detail = this.message; }
}
/** 400: validación de la conversación. */
export class ChatInputError extends Error {
  constructor(detail) { super(detail || "La pregunta no es válida."); this.detail = this.message; }
}

async function readDetail(res) {
  try { const j = await res.json(); return typeof j.detail === "string" ? j.detail : null; } catch { return null; }
}

/**
 * POST /api/chat con { messages:[{role, content}] }.
 * Respuesta JSON del backend:
 *   { content, actions:[{type:"focus_chart", start, end}], provider, model, provider_label,
 *     tools_used:[], latency_ms, fallbacks:[], cached }
 * También tolera streaming (text/event-stream o text/plain) vía onToken, por si el backend lo activa.
 * Devuelve el objeto de respuesta normalizado.
 */
export async function sendChat(messages, { onToken, signal } = {}) {
  if (mode === "mock") throw new ChatUnavailableError("mock");
  let res;
  try {
    res = await fetch(API_BASE + "/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream, text/plain" },
      body: JSON.stringify({ messages }),
      signal,
    });
  } catch (err) {
    if (err.name === "AbortError") throw err;
    throw new ChatUnavailableError("network");
  }
  if (res.status === 429) throw new ChatRateLimitError(await readDetail(res));
  if (res.status === 400 || res.status === 422) throw new ChatInputError(await readDetail(res));
  if ([404, 501, 503].includes(res.status)) throw new ChatUnavailableError(String(res.status));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const ct = res.headers.get("content-type") || "";
  if (ct.includes("application/json")) {
    const data = await res.json();
    return {
      ...data,
      content: data.content ?? data.message?.content ?? data.reply ?? "",
      actions: Array.isArray(data.actions) ? data.actions : [],
      tools_used: Array.isArray(data.tools_used) ? data.tools_used : [],
      fallbacks: Array.isArray(data.fallbacks) ? data.fallbacks : [],
    };
  }

  // streaming (no lo usa el backend actual; se deja preparado)
  const actions = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const sse = ct.includes("event-stream");
  let full = "", buf = "";
  const emit = (t) => { if (t) { full += t; onToken?.(t); } };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    if (!sse) { emit(chunk); continue; }
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const evt = buf.slice(0, i);
      buf = buf.slice(i + 2);
      for (const line of evt.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const d = line.slice(5).replace(/^ /, "");
        if (d === "[DONE]") continue;
        try {
          const j = JSON.parse(d);
          if (j.action) actions.push(j.action);
          emit(j.delta ?? j.content ?? j.text ?? "");
        } catch {
          emit(d);
        }
      }
    }
  }
  return { content: full, actions, tools_used: [], fallbacks: [], streamed: true };
}

/* ------------------------------------------------------------------ mocks */

const mockCache = new Map();
function loadMock(file) {
  if (!mockCache.has(file)) {
    mockCache.set(file, fetchJson(MOCK_URL + file, { timeout: 15000 }).catch((e) => {
      mockCache.delete(file);
      throw e;
    }));
  }
  return mockCache.get(file);
}

/** Re-muestrea una serie [[iso, v|null]] a `step` ms (promedio de no nulos; null si el bucket está vacío). */
function resample(points, step, a, b) {
  const out = [];
  let key = null, sum = 0, n = 0;
  const flush = () => { if (key != null) out.push([toIso(key), n ? Math.round(sum / n) : null]); };
  for (const [ts, v] of points) {
    const t = toWall(ts);
    if (t < a || t > b) continue;
    const k = Math.floor(t / step) * step;
    if (k !== key) { flush(); key = k; sum = 0; n = 0; }
    if (v != null) { sum += v; n++; }
  }
  flush();
  return out;
}

async function mock(path, q) {
  switch (path) {
    case "/api/summary": return loadMock("summary.json");
    case "/api/daily": return loadMock("daily.json");
    case "/api/gaps": return loadMock("gaps.json");
    case "/api/heatmap": return loadMock(q.metric === "max" ? "heatmap_max.json" : "heatmap_mean.json");
    case "/api/hourly-profile": {
      // weekday numérico: 0 = lunes (como la API), no el getDay() de JS
      const wd = q.weekday;
      return loadMock(wd != null && wd !== "" ? `hourly_profile_${Number(wd)}.json` : "hourly_profile.json");
    }
    case "/api/incidents": {
      const all = await loadMock("incidents_all.json");
      const type = q.type || "incident"; // mismo default que la API
      return type === "all" ? all : all.filter((x) => x.type === type);
    }
    case "/api/series": {
      // Fixtures exportados por el back a 1m, 5m y 1h; 10 s se sirve como 1 min y 15 min se re-muestrea.
      const a = q.start ? toWall(q.start) : -Infinity;
      const b = q.end ? toWall(q.end) : Infinity;
      const res = q.resolution === "10s" || !RES_MS[q.resolution] ? "1m" : q.resolution;
      const file = { "5m": "series_5m.json", "1h": "series_1h.json" }[res] || "series_1m.json";
      const src = await loadMock(file);
      const step = RES_MS[res];
      return {
        resolution: res,
        points: resample(src.points, step, a, b),
        baseline: String(q.baseline) === "false" ? null : resample(src.baseline, step, a, b),
      };
    }
    default:
      throw new Error("Sin mock para " + path);
  }
}
