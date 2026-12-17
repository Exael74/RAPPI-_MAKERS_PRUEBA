/* Asistente conectado a POST /api/chat.
 * - Escritorio (≥1200px): columna derecha desplegable (se contrae a un botón flotante; el estado se recuerda).
 * - 720–1199px: panel deslizable desde la derecha. Móvil: pantalla completa desde el botón flotante.
 * - La respuesta del modelo es texto plano: se pinta creando nodos (nunca innerHTML con su texto);
 *   líneas "- " / "1. " se convierten en listas.
 * - Debajo de cada respuesta: proveedor · modelo · latencia · herramientas (+ fallbacks, offline, caché).
 * - Acción focus_chart → zoom en la serie + chip "Ver en el gráfico" para repetirlo.
 */
import { sendChat, getSource, onSourceChange, ChatUnavailableError, ChatRateLimitError, ChatInputError } from "./api.js";
import { focusChart } from "./charts.js";
import { toWall, fmtDay, fmtTime, toDateKey } from "./format.js";

const SUGGESTIONS = [
  "¿Qué pasó el 10 de febrero a las 3 pm?",
  "¿Cuál fue la peor caída y cuánto duró?",
  "Compara el lunes 9 con el viernes 6",
  "¿A qué hora hay más tiendas visibles los domingos?",
  "¿Cuántos cierres programados hay cada noche?",
];
const PROVIDERS = { gemini: "Gemini", groq: "Groq", openrouter: "OpenRouter", offline: "Offline" };
const HISTORY_LIMIT = 12; // mensajes enviados como contexto (ahorra cuota del free tier)

let tipSeq = 0;

export function initChat() {
  const panel = document.getElementById("assistant");
  const list = document.getElementById("chatMessages");
  const empty = document.getElementById("chatEmpty");
  const sugg = document.getElementById("chatSuggestions");
  const form = document.getElementById("chatForm");
  const input = document.getElementById("chatInput");
  const sendBtn = document.getElementById("chatSend");
  const stopBtn = document.getElementById("chatStop");
  const closeBtn = document.getElementById("chatClose");
  const toggleBtn = document.getElementById("chatToggle");
  const fab = document.querySelector(".fab");
  const status = document.getElementById("chatStatus");
  const triggers = Array.from(document.querySelectorAll("[data-open-assistant]"));
  const root = document.documentElement;
  const mqDock = window.matchMedia("(min-width: 1200px)");
  const mqReduce = window.matchMedia("(prefers-reduced-motion: reduce)");
  const docked = () => mqDock.matches;
  const COLLAPSE_KEY = "pulso-chat-collapsed";

  const messages = []; // { role, content } que se envían al backend
  let lastTrigger = null;
  let pending = null;
  let closeTimer = 0;
  let vtSeq = 0;
  let collapsed = false; // solo aplica en escritorio (columna acoplada)
  try { collapsed = localStorage.getItem(COLLAPSE_KEY) === "1"; } catch {}

  /* ---------------- estado de conexión ---------------- */
  function renderStatus(mode) {
    const off = mode === "mock";
    status.textContent = off ? "sin API" : mode === "live" ? "en línea" : "conectando…";
    status.classList.toggle("is-off", off || mode === "unknown");
  }
  renderStatus(getSource());
  onSourceChange(renderStatus);

  /* ---------------- modo acoplado / flotante ---------------- */
  function applyMode() {
    clearTimeout(closeTimer);
    if (docked()) {
      root.classList.toggle("chat-collapsed", collapsed);
      root.classList.remove("chat-open");
      panel.hidden = false;
      panel.classList.add("is-open");
      panel.setAttribute("role", "complementary");
      // el panel sigue en la rejilla (se anima su ancho): inert lo saca del foco y del árbol accesible
      panel.inert = collapsed;
      if (fab) fab.inert = !collapsed;
      setExpanded(!collapsed);
      toggleBtn.setAttribute("aria-expanded", String(!collapsed));
      toggleBtn.setAttribute("aria-label", collapsed ? "Expandir asistente" : "Contraer asistente");
    } else {
      root.classList.remove("chat-collapsed");
      panel.setAttribute("role", "dialog");
      panel.classList.remove("is-open");
      panel.hidden = true;
      panel.inert = false;
      if (fab) fab.inert = false;
      setExpanded(false);
      toggleBtn.setAttribute("aria-expanded", "false");
    }
  }
  function setExpanded(v) {
    triggers.forEach((b) => b.setAttribute("aria-expanded", String(v)));
  }
  /** Aplica el cambio de modo; en escritorio con View Transitions anima las instantáneas (compositor)
   *  en vez de re-maquetar por frame. Si el navegador no la soporta, corre la transición CSS. */
  function commitMode(after) {
    const run = () => { applyMode(); after?.(); };
    if (!(docked() && document.startViewTransition && !mqReduce.matches)) { run(); return; }
    const seq = ++vtSeq;
    root.classList.remove("vt-play");
    root.classList.add("vt-fold");
    try {
      const t = document.startViewTransition(run);
      const done = () => { if (seq === vtSeq) root.classList.remove("vt-fold", "vt-play"); };
      // las instantáneas ya están tomadas: oculta el FAB real para que no asome por el hueco de la raíz
      t.ready.finally(() => { if (seq === vtSeq) root.classList.add("vt-play"); });
      t.finished.finally(done);
      t.updateCallbackDone.catch(done);
    } catch {
      root.classList.remove("vt-fold", "vt-play");
      run();
    }
  }
  function setCollapsed(v, { focus = true, after } = {}) {
    const next = !!v;
    const was = collapsed;
    collapsed = next;
    try { localStorage.setItem(COLLAPSE_KEY, collapsed ? "1" : "0"); } catch {}
    commitMode(() => {
      if (docked() && focus) {
        if (next) fab?.focus({ preventScroll: true });
        else if (was) toggleBtn.focus({ preventScroll: true });
      }
      after?.();
    });
  }
  function open(trigger) {
    if (docked()) {
      if (collapsed) setCollapsed(false, { focus: false, after: () => input.focus({ preventScroll: true }) });
      else input.focus({ preventScroll: true });
      return;
    }
    clearTimeout(closeTimer);
    lastTrigger = trigger || document.activeElement;
    panel.hidden = false;
    root.classList.add("chat-open");
    requestAnimationFrame(() => requestAnimationFrame(() => panel.classList.add("is-open")));
    setExpanded(true);
    setTimeout(() => input.focus({ preventScroll: true }), 60);
  }
  function close({ restoreFocus = true } = {}) {
    if (docked()) { setCollapsed(true, { focus: restoreFocus }); return; }
    panel.classList.remove("is-open");
    root.classList.remove("chat-open");
    setExpanded(false);
    const dur = parseFloat(getComputedStyle(panel).transitionDuration) * 1000 || 0;
    closeTimer = setTimeout(() => { panel.hidden = true; }, dur + 20);
    if (restoreFocus && lastTrigger && document.contains(lastTrigger)) lastTrigger.focus({ preventScroll: true });
  }
  const isOpen = () => (docked() ? !collapsed : panel.classList.contains("is-open"));

  const appEl = document.querySelector(".app");
  function syncAssistW() {
    if (!appEl || !docked()) { root.style.removeProperty("--assist-w"); return; }
    const gut = parseFloat(getComputedStyle(root).getPropertyValue("--gutter")) || 0;
    root.style.setProperty("--assist-w", Math.max(0, appEl.clientWidth * 0.4 - gut) + "px");
  }
  applyMode();
  syncAssistW();
  if (appEl) new ResizeObserver(syncAssistW).observe(appEl);
  if (document.startViewTransition) root.classList.add("vt-anim");
  mqDock.addEventListener("change", () => { syncAssistW(); applyMode(); });
  triggers.forEach((b) => b.addEventListener("click", () => (isOpen() ? close() : open(b))));
  closeBtn.addEventListener("click", () => close());
  toggleBtn.addEventListener("click", () => setCollapsed(!collapsed));
  panel.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.stopPropagation(); close(); }
  });

  /* ---------------- sugerencias ---------------- */
  SUGGESTIONS.forEach((q) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip chip--suggestion";
    b.textContent = q;
    b.addEventListener("click", () => ask(q));
    sugg.appendChild(b);
  });

  /* ---------------- input ---------------- */
  function autosize() {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 160) + "px";
  }
  input.addEventListener("input", () => { autosize(); syncSend(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const q = input.value.trim();
    if (!q || pending) return;
    input.value = "";
    autosize();
    ask(q);
  });
  stopBtn.addEventListener("click", () => pending?.abort());
  function syncSend() { sendBtn.disabled = !input.value.trim() || !!pending; }
  syncSend();

  function setPending(ctrl) {
    pending = ctrl;
    panel.classList.toggle("is-pending", !!ctrl);
    stopBtn.hidden = !ctrl;
    sendBtn.hidden = !!ctrl;
    syncSend();
  }

  /* ---------------- burbujas ---------------- */
  function bubble(role, text = "", variant = "") {
    empty.hidden = true;
    const li = document.createElement("li");
    li.className = `msg msg--${role}${variant ? " msg--" + variant : ""}`;
    const body = document.createElement("div");
    body.className = "msg__body";
    body.textContent = text;
    li.appendChild(body);
    list.appendChild(li);
    scrollToEnd();
    return { li, body };
  }
  function scrollToEnd() {
    const scroller = list.parentElement;
    scroller.scrollTop = scroller.scrollHeight;
  }

  /** Indicador de "pensando" con tiempo transcurrido (las respuestas tardan 2–12 s). */
  function thinkingBubble() {
    const { li, body } = bubble("assistant", "", "thinking");
    body.setAttribute("role", "status");
    const dots = document.createElement("span");
    dots.className = "dots";
    dots.setAttribute("aria-hidden", "true");
    dots.append(document.createElement("i"), document.createElement("i"), document.createElement("i"));
    const label = document.createElement("span");
    label.textContent = "Consultando los datos…";
    const time = document.createElement("span");
    time.className = "thinking__time";
    time.setAttribute("aria-hidden", "true");
    body.append(dots, label, time);
    const t0 = performance.now();
    const timer = setInterval(() => {
      const s = Math.round((performance.now() - t0) / 1000);
      if (s >= 2) time.textContent = `${s} s`;
      if (s === 8) label.textContent = "Sigue pensando; los modelos gratuitos pueden tardar…";
    }, 1000);
    return { remove() { clearInterval(timer); li.remove(); } };
  }

  /** Burbuja para streaming (se deja preparada por si el backend lo activa). */
  function streamingBubble() {
    const b = bubble("assistant", "", "streaming");
    let text = "";
    return {
      push(tok) { text += tok; b.body.textContent = text; scrollToEnd(); },
      remove() { b.li.remove(); },
      get text() { return text; },
    };
  }

  /** Respuesta final: texto enriquecido + metadatos + acciones. */
  function answerBubble(res, text) {
    const { li, body } = bubble("assistant", "");
    renderRich(body, text);
    li.appendChild(renderMeta(res));
    const act = (res.actions || []).find((a) => a?.type === "focus_chart" && a.start && a.end);
    if (act) li.appendChild(actionChip(act));
    scrollToEnd();
    return li;
  }

  function actionChip(act) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip--action";
    b.innerHTML = `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 19h16M5 15l4-5 4 3 6-7" /></svg>`;
    const span = document.createElement("span");
    span.textContent = `Ver en el gráfico · ${rangeLabel(act.start, act.end)}`;
    b.appendChild(span);
    b.addEventListener("click", () => goTo(act));
    return b;
  }
  function goTo(act) {
    if (!docked()) close({ restoreFocus: false });
    focusChart(act.start, act.end, { scroll: true });
  }

  function notice(title, text, variant = "notice") {
    const { body } = bubble("assistant", "", variant);
    const strong = document.createElement("strong");
    strong.textContent = title;
    body.append(strong, document.createTextNode(" " + text));
  }

  function errorBubble(q, userLi) {
    const { li, body } = bubble("assistant", "", "error");
    body.textContent = "No pude obtener una respuesta. ";
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "link-btn";
    retry.textContent = "Reintentar";
    retry.addEventListener("click", () => { li.remove(); userLi?.remove(); ask(q); });
    body.appendChild(retry);
  }

  /* ---------------- envío ---------------- */
  async function ask(q) {
    if (pending) return;
    if (!isOpen()) open();
    messages.push({ role: "user", content: q });
    const { li: userLi } = bubble("user", q);
    const think = thinkingBubble();
    let stream = null;
    const ctrl = new AbortController();
    setPending(ctrl);
    try {
      const res = await sendChat(messages.slice(-HISTORY_LIMIT), {
        signal: ctrl.signal,
        onToken: (tok) => {
          if (!stream) { think.remove(); stream = streamingBubble(); }
          stream.push(tok);
        },
      });
      think.remove();
      const text = (res.content || stream?.text || "").trim();
      stream?.remove();
      answerBubble(res, text || "No obtuve texto en la respuesta.");
      messages.push({ role: "assistant", content: text });
      const act = (res.actions || []).find((a) => a?.type === "focus_chart" && a.start && a.end);
      // en escritorio el gráfico está a la vista: se aplica el zoom directamente
      if (act) focusChart(act.start, act.end, { scroll: docked() });
    } catch (err) {
      think.remove();
      stream?.remove();
      messages.pop(); // la pregunta no obtuvo respuesta: no se envía como contexto
      if (err.name === "AbortError") {
        bubble("assistant", "Respuesta detenida.", "stopped");
      } else if (err instanceof ChatRateLimitError) {
        bubble("assistant", err.detail, "limit");
      } else if (err instanceof ChatInputError) {
        bubble("assistant", err.detail, "limit");
      } else if (err instanceof ChatUnavailableError) {
        if (err.reason === "mock") {
          notice("El asistente necesita la API.", "Estás viendo datos de demostración porque el backend no respondió; arráncalo o indica otra con ?api= para conversar. Mientras tanto, los incidentes y el mapa de calor llevan la serie a cada momento.");
        } else if (err.reason === "network") {
          errorBubble(q, userLi);
        } else {
          notice("El asistente no está disponible en este momento.", "Vuelve a intentarlo en unos minutos.");
        }
      } else {
        console.warn("[chat]", err);
        errorBubble(q, userLi);
      }
    } finally {
      setPending(null);
      if (isOpen()) input.focus({ preventScroll: true });
    }
  }

  return { open, close, ask };
}

/* =================================================================== render */

/** Texto plano → párrafos y listas, creando nodos (sin innerHTML con texto del modelo). */
function renderRich(el, text) {
  el.textContent = "";
  let list = null, listType = null, para = [];
  const flush = () => {
    if (!para.length) return;
    const p = document.createElement("p");
    p.textContent = para.join("\n");
    el.appendChild(p);
    para = [];
  };
  for (const raw of String(text).replace(/\r/g, "").split("\n")) {
    const line = raw.replace(/\s+$/, "");
    const ul = line.match(/^\s*[-•*]\s+(.*)$/);
    const ol = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
    if (ul || ol) {
      flush();
      const type = ul ? "ul" : "ol";
      if (!list || listType !== type) {
        list = document.createElement(type);
        listType = type;
        if (ol && ol[1] !== "1") list.start = Number(ol[1]);
        el.appendChild(list);
      }
      const li = document.createElement("li");
      li.textContent = ul ? ul[1] : ol[2];
      list.appendChild(li);
    } else if (!line.trim()) {
      flush();
      list = null;
    } else {
      list = null;
      para.push(line);
    }
  }
  flush();
}

function shortModel(provider, model) {
  if (!model) return "";
  let m = String(model).split("/").pop().replace(/:free$/, "").replace(/-latest$/, "");
  if (provider && m.toLowerCase().startsWith(provider.toLowerCase() + "-")) m = m.slice(provider.length + 1);
  return m;
}
function providerName(p, label) {
  return PROVIDERS[p] || (label ? String(label).split("·")[0].trim() : p) || "";
}
/** "gemini:gemini-flash-lite-latest (HTTP 503 saturado)" → "Gemini · flash-lite (HTTP 503 saturado)" */
function describeFallback(s) {
  const m = String(s).match(/^([\w-]+):(\S+)\s*(?:\((.*)\))?/);
  if (!m) return String(s);
  const model = shortModel(m[1], m[2]);
  return `${providerName(m[1])}${model ? " · " + model : ""}${m[3] ? ` (${m[3]})` : ""}`;
}
function fmtLatency(ms) {
  if (ms == null || Number.isNaN(Number(ms))) return null;
  if (Number(ms) < 1000) return `${Math.round(Number(ms))} ms`;
  const s = Number(ms) / 1000;
  return new Intl.NumberFormat("es-CO", { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(s) + " s";
}

function renderMeta(res) {
  const meta = document.createElement("div");
  meta.className = "msg__meta";
  const add = (text, cls) => {
    const s = document.createElement("span");
    if (cls) s.className = cls;
    s.textContent = text;
    meta.appendChild(s);
    return s;
  };

  if (res.provider === "offline") {
    add("Modo offline (sin LLM)", "meta-badge meta-badge--offline");
  } else if (res.provider || res.provider_label) {
    const model = shortModel(res.provider, res.model);
    add(`${providerName(res.provider, res.provider_label)}${model ? " · " + model : ""}`);
  }
  const lat = fmtLatency(res.latency_ms);
  if (lat && !res.cached) add(lat);
  if (res.tools_used?.length) {
    const s = add("herramientas: ", "msg__tools");
    res.tools_used.forEach((t, i) => {
      const c = document.createElement("code");
      c.textContent = t;
      s.appendChild(c);
      if (i < res.tools_used.length - 1) s.appendChild(document.createTextNode(", "));
    });
  }
  if (res.cached) add("respuesta en caché", "meta-badge meta-badge--cached");
  if (res.fallbacks?.length) {
    const id = `fb-tip-${++tipSeq}`;
    const wrap = document.createElement("span");
    wrap.className = "has-tip";
    const b = document.createElement("button");
    b.type = "button";
    b.className = "meta-badge meta-badge--fallback";
    b.setAttribute("aria-describedby", id);
    b.textContent = `respaldo · ${res.fallbacks.length}`;
    const tip = document.createElement("span");
    tip.className = "tip";
    tip.id = id;
    tip.setAttribute("role", "tooltip");
    const who = res.provider === "offline" ? "Respondió el modo offline" : `Respondió ${providerName(res.provider, res.provider_label)}`;
    tip.textContent = `${who} tras: ${res.fallbacks.map(describeFallback).join("; ")}`;
    wrap.append(b, tip);
    meta.appendChild(wrap);
  }
  if (!meta.childNodes.length) meta.hidden = true;
  return meta;
}

function rangeLabel(start, end) {
  const a = toWall(start), b = toWall(end);
  return toDateKey(a) === toDateKey(b)
    ? `${fmtDay(a)}, ${fmtTime(a)}–${fmtTime(b)}`
    : `${fmtDay(a)} ${fmtTime(a)} – ${fmtDay(b)} ${fmtTime(b)}`;
}
