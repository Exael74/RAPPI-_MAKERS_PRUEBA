"""Tools del chatbot: envoltorios finos sobre app.analytics.

Son las MISMAS funciones que alimentan los endpoints del dashboard, así el bot nunca
contradice lo que se ve en pantalla. Las salidas se compactan (menos campos, números
redondeados) para gastar pocos tokens de la cuota gratuita.
"""
from __future__ import annotations

import json
from typing import Any, Callable

from .. import analytics as A

_TS_HELP = ("Fecha/hora local Colombia (UTC-5) en ISO 8601 sin offset, p. ej. "
            "'2026-02-10T15:00' o solo fecha '2026-02-10'. Datos: 2026-02-01 06:11 a 2026-02-11 15:00.")

# ------------------------------------------------------------------ esquemas (formato OpenAI)
SCHEMAS: list[dict] = [
    {"type": "function", "function": {
        "name": "get_stats",
        "description": "Estadísticas de tiendas visibles en un rango: min, max (con hora), media, mediana, "
                       "disponibilidad vs. lo esperado e incidentes dentro del rango.",
        "parameters": {"type": "object", "properties": {
            "start": {"type": "string", "description": _TS_HELP},
            "end": {"type": "string", "description": _TS_HELP + " Fecha sola = fin de ese día."},
        }, "required": ["start", "end"]}}},
    {"type": "function", "function": {
        "name": "get_value_at",
        "description": "Valor de tiendas visibles en un instante, comparado con lo esperado (baseline). "
                       "Indica si cae en un hueco de datos o dentro de un incidente.",
        "parameters": {"type": "object", "properties": {
            "ts": {"type": "string", "description": _TS_HELP}}, "required": ["ts"]}}},
    {"type": "function", "function": {
        "name": "get_daily_stats",
        "description": "Resumen por día (pico, mediana de 15-18h, mínimo en horario operativo, incidentes). "
                       "Sin 'date' devuelve todos los días.",
        "parameters": {"type": "object", "properties": {
            "date": {"type": "string", "description": "Día 'YYYY-MM-DD' (opcional)."}}}}},
    {"type": "function", "function": {
        "name": "get_hourly_profile",
        "description": "Promedio de tiendas visibles por hora del día (0-23), opcionalmente para un día de la semana.",
        "parameters": {"type": "object", "properties": {
            "weekday": {"type": "string", "description": "lunes, martes, ..., domingo (opcional)."}}}}},
    {"type": "function", "function": {
        "name": "list_incidents",
        "description": "Eventos detectados. type: 'incident' (caídas reales vs. lo esperado), "
                       "'scheduled' (cierres programados nocturnos ~23:05, ~23:35, 00:00), "
                       "'anomaly' (inestabilidades menores) o 'all'.",
        "parameters": {"type": "object", "properties": {
            "type": {"type": "string", "enum": ["incident", "scheduled", "anomaly", "all"]},
            "start": {"type": "string", "description": "Filtro opcional. " + _TS_HELP},
            "end": {"type": "string", "description": "Filtro opcional. " + _TS_HELP},
        }}}},
    {"type": "function", "function": {
        "name": "compare_periods",
        "description": "Compara dos rangos (A vs. B): media, mediana, min, max y diferencias absolutas y en %.",
        "parameters": {"type": "object", "properties": {
            "a_start": {"type": "string"}, "a_end": {"type": "string"},
            "b_start": {"type": "string"}, "b_end": {"type": "string"},
        }, "required": ["a_start", "a_end", "b_start", "b_end"]}}},
    {"type": "function", "function": {
        "name": "get_data_gaps",
        "description": "Huecos en los datos (periodos sin mediciones): nocturnos y no planificados.",
        "parameters": {"type": "object", "properties": {}}}},
    {"type": "function", "function": {
        "name": "focus_chart",
        "description": "Hace zoom en el gráfico principal del dashboard a una ventana de tiempo. Úsalo cuando la "
                       "respuesta trate de un momento o periodo concreto (con algo de margen antes y después).",
        "parameters": {"type": "object", "properties": {
            "start": {"type": "string", "description": _TS_HELP},
            "end": {"type": "string", "description": _TS_HELP},
        }, "required": ["start", "end"]}}},
]

TOOL_NAMES = {s["function"]["name"] for s in SCHEMAS}
_PARAMS = {s["function"]["name"]: set(s["function"]["parameters"].get("properties", {})) for s in SCHEMAS}


# ------------------------------------------------------------------ implementaciones
def _r(x: Any) -> Any:
    """Redondea floats para ahorrar tokens."""
    if isinstance(x, float):
        return round(x, 1) if abs(x) < 1000 else int(round(x))
    if isinstance(x, dict):
        return {k: _r(v) for k, v in x.items()}
    if isinstance(x, list):
        return [_r(v) for v in x]
    return x


def _event(e: dict) -> dict:
    keys = ("id", "type", "start", "end", "duration_min", "drop_pct", "severity",
            "baseline_value", "min_value", "min_ts", "description")
    return {k: e[k] for k in keys if k in e}


def get_stats(ds, start: str, end: str) -> dict:
    return A.stats_range(ds, start, end)


def get_value_at(ds, ts: str) -> dict:
    return A.value_at(ds, ts)


def get_daily_stats(ds, date: str | None = None) -> Any:
    keys = ("date", "weekday", "max", "peak_ts", "median_afternoon", "min_operating_hours",
            "mean", "incidents", "is_partial", "coverage_pct")
    rows = [{k: r.get(k) for k in keys} for r in A.daily(ds)]
    if date:
        d = str(date)[:10]
        hit = [r for r in rows if r["date"] == d]
        return hit[0] if hit else {"error": f"sin datos para {d}", "dias_disponibles": [r['date'] for r in rows]}
    return rows


def get_hourly_profile(ds, weekday: str | None = None) -> dict:
    prof = A.hourly_profile(ds, weekday)
    return {"weekday": weekday or "todos",
            "nota": "horas 01-05 sin datos (apagado nocturno del monitoreo)",
            "por_hora": {str(p["hour"]): p["mean"] for p in prof if p["mean"] is not None}}


def list_incidents(ds, type: str = "incident", start: str | None = None, end: str | None = None) -> Any:
    evs = A.list_incidents(ds, type or "incident", None, start, end)
    sched = [e for e in evs if e["type"] == "scheduled"]
    out: dict[str, Any] = {"eventos": [_event(e) for e in evs if e["type"] != "scheduled"]}
    if sched:
        # Los cierres programados se agrupan por hora típica: 28 eventos → 3 filas (ahorra tokens).
        groups: dict[str, list[dict]] = {}
        for e in sched:
            groups.setdefault(e.get("typical_time") or e["start"][11:16], []).append(e)
        out["cierres_programados"] = [{
            "hora_tipica": t, "noches": len(g),
            "caida_pct_media": sum(e["drop_pct"] for e in g) / len(g),
            "fechas": [e["start"][5:10] for e in g]} for t, g in sorted(groups.items())]
        out["total_cierres_programados"] = len(sched)
    return out


def compare_periods(ds, a_start: str, a_end: str, b_start: str, b_end: str) -> dict:
    res = A.compare_periods(ds, a_start, a_end, b_start, b_end)
    slim = ("start", "end", "mean", "median", "min", "max", "max_ts", "availability_vs_baseline_pct", "incidents")
    return {"a": {k: res["a"].get(k) for k in slim}, "b": {k: res["b"].get(k) for k in slim},
            "diff_pct": res["diff_pct"], "note": res["note"]}


def get_data_gaps(ds) -> list[dict]:
    return [{k: g[k] for k in ("start", "end", "duration_min", "kind")} for g in A.list_gaps(ds)]


_IMPL: dict[str, Callable[..., Any]] = {
    "get_stats": get_stats, "get_value_at": get_value_at, "get_daily_stats": get_daily_stats,
    "get_hourly_profile": get_hourly_profile, "list_incidents": list_incidents,
    "compare_periods": compare_periods, "get_data_gaps": get_data_gaps,
}


def parse_args(name: str, raw: Any) -> dict:
    """Tolerante: modelos gratuitos a veces mandan '{\"\":{}}', null o JSON con claves extra."""
    if isinstance(raw, dict):
        args = raw
    else:
        try:
            args = json.loads(raw or "{}")
        except (TypeError, json.JSONDecodeError):
            args = {}
    if not isinstance(args, dict):
        args = {}
    allowed = _PARAMS.get(name, set())
    return {k: v for k, v in args.items() if k in allowed and v not in (None, "")}


def run_tool(ds, name: str, args: dict, actions: list[dict]) -> str:
    """Ejecuta una tool y devuelve el resultado como JSON compacto (string)."""
    try:
        if name == "focus_chart":
            t0, t1 = A.parse_ts(args.get("start")), A.parse_ts(args.get("end"), end_of_day=True)
            if t0 is None or t1 is None or t1 <= t0:
                raise ValueError("start y end son obligatorios y end debe ser posterior a start")
            actions.append({"type": "focus_chart", "start": A.fmt_ts(t0), "end": A.fmt_ts(t1)})
            out: Any = {"ok": True, "nota": "el dashboard ya muestra esa ventana"}
        elif name in _IMPL:
            out = _IMPL[name](ds, **args)
        else:
            out = {"error": f"tool desconocida: {name}"}
    except (ValueError, TypeError) as exc:
        out = {"error": str(exc)}
    return json.dumps(_r(out), ensure_ascii=False, separators=(",", ":"))
