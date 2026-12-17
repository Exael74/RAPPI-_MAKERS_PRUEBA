"""Orquestador del chatbot: LLM gratuito + tool calling + fallback + caché.

Flujo por pregunta:
  1. ¿Está en caché? → responder sin gastar cuota.
  2. Para cada proveedor de la cadena (Gemini → Groq → ...):
       LLM decide qué tools llamar → se ejecutan sobre los datos → LLM redacta la respuesta.
     Si el proveedor falla (429/5xx/timeout/tool inválida) → siguiente proveedor.
  3. Si todos fallan → router offline determinista.
"""
from __future__ import annotations

import logging
import re
import threading
import time
from collections import OrderedDict, defaultdict, deque

import httpx

from .. import analytics as A
from .. import config
from . import offline, tools
from .providers import ProviderError, chain

log = logging.getLogger("app.chat")

MAX_HISTORY = 8
MAX_CHARS = 1500


def _system_prompt(ds) -> str:
    s = A.summary(ds)
    k = s["kpis"]
    incs = "; ".join(f"{e['start'][5:16]}→{e['end'][11:16]} −{e['drop_pct']:.0f}% ({e['severity']})"
                     for e in A.list_incidents(ds, "incident"))
    return f"""Eres el asistente del dashboard de disponibilidad de tiendas de Rappi.

DATOS: métrica synthetic_monitoring_visible_stores = tiendas visibles en la app según monitoreo sintético, cada 10 s. \
No hay datos por tienda ni por ciudad. Rango 2026-02-01 06:11 → 2026-02-11 15:00, hora Colombia (UTC-5). \
Sin mediciones cada noche ~00:06–06:11. Cierres programados nocturnos (~23:05, ~23:35, 00:00) NO son incidentes. \
"Esperado"/baseline = mediana del mismo minuto en los otros días, ajustada al nivel del día.

CONTEXTO RÁPIDO (úsalo sin llamar tools si basta): pico {k['peak']['value']:,} el {k['peak']['ts'][:16]}; \
promedio 15–18 h {k['avg_peak_hours']:,.0f}; disponibilidad vs. esperado (08–23 h) {k['availability_vs_baseline_pct']:.2f}%; \
incidentes: {incs}.

REGLAS:
- Toda cifra que no esté en el contexto rápido sale de una tool. Nunca inventes números ni fechas.
- Si preguntan por un momento o periodo concreto, llama también focus_chart (con margen) para mostrarlo en el gráfico.
- Responde en español, breve (máx. ~120 palabras), en texto plano SIN markdown (nada de **, #, tablas). \
Usa guiones simples para listas. Formato de números es-CO: 6.198.472 o 5,2 M; fechas como "mar 10 feb, 15:24".
- Si algo está fuera del rango o cae en un hueco de datos, dilo. Si la pregunta no es sobre estos datos, \
redirige amablemente a lo que puedes responder."""


# ------------------------------------------------------------------ caché y rate limit
_cache: "OrderedDict[str, dict]" = OrderedDict()
_cache_lock = threading.Lock()
_hits: dict[str, deque] = defaultdict(deque)
_hits_lock = threading.Lock()


def _cache_key(messages: list[dict]) -> str | None:
    """Solo se cachean preguntas sin historial (las sugeridas, típicamente)."""
    users = [m for m in messages if m["role"] == "user"]
    if len(users) != 1 or len(messages) != 1:
        return None
    return re.sub(r"[^\w]+", " ", users[0]["content"].lower()).strip()


def rate_limited(ip: str) -> bool:
    now = time.monotonic()
    with _hits_lock:
        q = _hits[ip]
        while q and now - q[0] > config.CHAT_RATE_WINDOW_S:
            q.popleft()
        if len(q) >= config.CHAT_RATE_LIMIT:
            return True
        q.append(now)
        return False


# ------------------------------------------------------------------ núcleo
def _clean_history(messages: list[dict]) -> list[dict]:
    out = []
    for m in messages[-MAX_HISTORY:]:
        role = m.get("role")
        content = str(m.get("content") or "")[:MAX_CHARS]
        if role in ("user", "assistant") and content.strip():
            out.append({"role": role, "content": content})
    while out and out[0]["role"] != "user":
        out.pop(0)
    return out


def _assistant_msg(msg: dict) -> dict:
    """Reenvía solo lo necesario. Conserva `extra_content` (thought signatures de Gemini)."""
    keep = {"role": "assistant", "content": msg.get("content") or ""}
    if msg.get("tool_calls"):
        keep["tool_calls"] = [
            {k: v for k, v in tc.items() if k in ("id", "type", "function", "extra_content")}
            for tc in msg["tool_calls"]
        ]
    return keep


def _run_with(provider, client, ds, history: list[dict]) -> dict:
    messages = [{"role": "system", "content": _system_prompt(ds)}, *history]
    actions: list[dict] = []
    used: list[str] = []
    for _ in range(config.LLM_MAX_TOOL_ROUNDS):
        msg = provider.complete(client, messages, tools.SCHEMAS)
        calls = msg.get("tool_calls") or []
        if not calls:
            text = (msg.get("content") or "").strip()
            if not text:
                raise ProviderError(provider.name, provider.model, "respuesta vacía")
            return {"content": text, "actions": actions, "tools_used": used}
        messages.append(_assistant_msg(msg))
        for tc in calls:
            fn = tc.get("function") or {}
            name = fn.get("name", "")
            if name not in tools.TOOL_NAMES:
                raise ProviderError(provider.name, provider.model, f"tool inexistente {name!r}")
            args = tools.parse_args(name, fn.get("arguments"))
            used.append(name)
            result = tools.run_tool(ds, name, args, actions)
            log.info("tool %s(%s) → %d chars", name, args, len(result))
            messages.append({"role": "tool", "tool_call_id": tc.get("id", name), "name": name, "content": result})
    raise ProviderError(provider.name, provider.model, "demasiadas rondas de tools")


def _make_client() -> httpx.Client:
    """Punto de inyección: los tests lo reemplazan por un cliente con transporte simulado."""
    return httpx.Client()


def answer(messages: list[dict]) -> dict:
    ds = A.get_dataset()
    history = _clean_history(messages)
    if not history:
        raise ValueError("messages debe incluir al menos un mensaje del usuario")

    key = _cache_key(history)
    if key:
        with _cache_lock:
            if key in _cache:
                _cache.move_to_end(key)
                return {**_cache[key], "cached": True}

    errors: list[str] = []
    with _make_client() as client:
        for p in chain():
            try:
                t0 = time.perf_counter()
                res = _run_with(p, client, ds, history)
                res.update(provider=p.name, model=p.model, provider_label=p.label,
                           latency_ms=int((time.perf_counter() - t0) * 1000), fallbacks=errors)
                break
            except ProviderError as exc:
                log.warning("proveedor falló: %s", exc)
                errors.append(f"{exc.provider}:{exc.model} ({exc.reason})")
        else:
            text, actions = offline.answer(ds, history[-1]["content"])
            res = {"content": text, "actions": actions, "tools_used": [], "provider": "offline",
                   "model": "reglas", "provider_label": "Modo offline", "latency_ms": 0, "fallbacks": errors}

    if key and res["provider"] != "offline":
        with _cache_lock:
            _cache[key] = res
            if len(_cache) > 200:
                _cache.popitem(last=False)
    return {**res, "cached": False}
