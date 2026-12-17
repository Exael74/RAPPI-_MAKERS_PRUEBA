"""Modo sin LLM: router de intenciones determinista.

Último eslabón de la cadena. Si todos los free tiers fallan (cuota agotada, caída del
proveedor, sin API keys), el chat sigue respondiendo las preguntas típicas con reglas
simples + las mismas funciones de analítica. Así la demo nunca se queda muda.
"""
from __future__ import annotations

import re
import unicodedata

import pandas as pd

from .. import analytics as A

MESES = {"enero": 1, "ene": 1, "febrero": 2, "feb": 2}
DIAS = ["lunes", "martes", "miercoles", "jueves", "viernes", "sabado", "domingo"]
DIAS_ABBR = ["lun", "mar", "mié", "jue", "vie", "sáb", "dom"]


# ------------------------------------------------------------------ formato es-CO
def _n(v) -> str:
    return f"{int(round(v)):,}".replace(",", ".") if v is not None else "—"


def _m(v) -> str:
    return (f"{v / 1e6:.2f}".replace(".", ",") + " M") if v is not None else "—"


def _pct(v) -> str:
    return f"{v:.1f}".replace(".", ",") + " %"


def _when(iso: str) -> str:
    t = pd.Timestamp(iso[:19])
    return f"{DIAS_ABBR[t.weekday()]} {t.day} feb, {t:%H:%M}"


def _norm(s: str) -> str:
    s = unicodedata.normalize("NFD", s.lower())
    return "".join(c for c in s if unicodedata.category(c) != "Mn")


# ------------------------------------------------------------------ extracción
def _dates(q: str) -> list[int]:
    days = [int(d) for d in re.findall(r"\b(\d{1,2})\s*(?:de\s+)?(?:febrero|feb)\b", q)]
    days += [int(d) for d in re.findall(r"\b(\d{1,2})/0?2\b", q)]
    days += [int(d) for d in re.findall(r"\b2026-02-(\d{2})\b", q)]
    if not days:
        days = [int(d) for d in re.findall(r"\b(?:el|dia)\s+(\d{1,2})\b", q)]
    return [d for d in dict.fromkeys(days) if 1 <= d <= 11]


def _hour(q: str) -> tuple[int, int] | None:
    m = re.search(r"\b(\d{1,2}):(\d{2})\b", q)
    if m:
        return int(m.group(1)), int(m.group(2))
    m = re.search(r"\b(\d{1,2})\s*(am|pm|a\.?\s?m\.?|p\.?\s?m\.?)", q)
    if m:
        h = int(m.group(1)) % 12
        return (h + 12 if m.group(2).startswith("p") else h), 0
    m = re.search(r"\ba las (\d{1,2})\b|\b(\d{1,2})\s*h\b", q)
    if m:
        return int(m.group(1) or m.group(2)), 0
    return None


def _weekdays(q: str) -> list[int]:
    return [i for i, d in enumerate(DIAS) if re.search(rf"\b{d}\b", q)]


def _focus(start: pd.Timestamp, end: pd.Timestamp) -> dict:
    return {"type": "focus_chart", "start": A.fmt_ts(start), "end": A.fmt_ts(end)}


# ------------------------------------------------------------------ respuestas
def answer(ds, question: str) -> tuple[str, list[dict]]:
    q = _norm(question)
    days, hour, wds = _dates(q), _hour(q), _weekdays(q)
    summ = A.summary(ds)
    k = summ["kpis"]
    daily = A.daily(ds)
    incidents = A.list_incidents(ds, "incident")

    # 1) comparar días de la semana o fechas
    if ("compar" in q or " vs" in q or "diferencia" in q) and (len(wds) >= 2 or len(days) >= 2):
        if len(days) >= 2:
            rows = [r for r in daily if int(r["date"][-2:]) in days[:2]]
        else:
            rows = [r for r in daily if r["weekday_num"] in wds[:2] and not r["is_partial"]]
        lines = [f"- {r['weekday']} {int(r['date'][-2:])} feb: pico {_m(r['max'])}, mediana 15–18 h "
                 f"{_m(r['median_afternoon'])}, incidentes {r['incidents']}" for r in rows]
        return "Comparativa por día:\n" + "\n".join(lines), []

    # 2) un momento concreto o un día concreto
    if days:
        d = days[0]
        if hour:
            ts = pd.Timestamp(2026, 2, d, hour[0], hour[1])
            v = A.value_at(ds, ts.isoformat())
            if v["value"] is None:
                txt = f"No hay datos para el {d} feb a las {ts:%H:%M} (cae en un hueco de monitoreo)."
            else:
                txt = (f"El {d} feb a las {ts:%H:%M} había {_n(v['value'])} tiendas visibles "
                       f"(esperado ≈ {_n(v.get('expected') or v['baseline'])}"
                       + (f", {_pct(v['vs_baseline_pct'])} vs. baseline" if v.get("vs_baseline_pct") is not None else "")
                       + ").")
            act = [e for e in incidents if pd.Timestamp(e["start"][:19]) <= ts <= pd.Timestamp(e["end"][:19])]
            if act:
                txt += f"\nEn ese momento había un incidente activo: {act[0]['description']}"
            return txt, [_focus(ts - pd.Timedelta(hours=1), ts + pd.Timedelta(hours=1))]
        row = next((r for r in daily if int(r["date"][-2:]) == d), None)
        if not row:
            return f"No hay datos del {d} de febrero (el rango es 1–11 feb 2026).", []
        incs = [e for e in incidents if e["start"].startswith(row["date"])]
        txt = (f"{row['weekday'].capitalize()} {d} feb: pico {_n(row['max'])} a las {row['peak_ts'][11:16]}, "
               f"mediana 15–18 h {_m(row['median_afternoon'])}.")
        txt += ("\nIncidentes: " + "; ".join(e["description"] for e in incs)) if incs else "\nSin incidentes ese día."
        day0 = pd.Timestamp(row["date"])
        if incs:
            s, e = pd.Timestamp(incs[0]["start"][:19]), pd.Timestamp(incs[0]["end"][:19])
            return txt, [_focus(s - pd.Timedelta(minutes=45), e + pd.Timedelta(minutes=45))]
        return txt, [_focus(day0 + pd.Timedelta(hours=6), day0 + pd.Timedelta(hours=24))]

    # 3) incidentes / caídas
    if re.search(r"peor|caida|cayo|incidente|falla|problema|outage|degrad", q):
        worst = max(incidents, key=lambda e: e["lost_store_minutes"]) if incidents else None
        lines = [f"- {_when(e['start'])}: {e['description']} ({e['severity']})" for e in incidents]
        txt = f"Se detectaron {len(incidents)} incidentes:\n" + "\n".join(lines)
        if worst:
            txt += f"\nEl peor fue el del {_when(worst['start'])}."
            s, e = pd.Timestamp(worst["start"][:19]), pd.Timestamp(worst["end"][:19])
            return txt, [_focus(s - pd.Timedelta(minutes=45), e + pd.Timedelta(minutes=45))]
        return txt, []

    # 4) cierres programados
    if re.search(r"cierre|programad|noche|medianoche", q):
        n = len(A.list_incidents(ds, "scheduled"))
        return (f"Hay {n} cierres programados: cada noche las tiendas visibles bajan de forma escalonada "
                "hacia las 23:05 y 23:35 (−20 a −27 %) y caen a ~0 a medianoche. No se cuentan como incidentes."), []

    # 5) huecos / cobertura
    if re.search(r"hueco|sin datos|falta|cobertura|calidad", q):
        miss = [g for g in A.list_gaps(ds) if g["kind"] == "missing"]
        big = max(miss, key=lambda g: g["duration_min"]) if miss else None
        txt = (f"Cobertura {_pct(summ['coverage']['pct'])}. Cada noche no hay mediciones entre ~00:06 y 06:11. "
               f"Además hay {len(miss)} huecos no planificados")
        txt += f"; el mayor: {_when(big['start'])} ({big['duration_min']:.0f} min)." if big else "."
        return txt, []

    # 6) hora del día con más tiendas
    if "hora" in q and re.search(r"mas|pico|mayor|maxim", q):
        prof = [p for p in A.hourly_profile(ds, wds[0] if wds else None) if p["mean"] is not None]
        top = max(prof, key=lambda p: p["mean"])
        return (f"La hora con más tiendas visibles en promedio es {top['hour']:02d}:00 "
                f"({_m(top['mean'])}). La meseta va de 15:00 a 18:00."), []

    # 7) día más alto / más bajo
    if re.search(r"\bdia\b", q) and re.search(r"bajo|menos|peor|alto|mejor|mas", q):
        full = [r for r in daily if not r["is_partial"]]
        low = bool(re.search(r"bajo|menos|peor", q))
        r = (min if low else max)(full, key=lambda r: r["median_afternoon"] or 0)
        return (f"El día {'más bajo' if low else 'más alto'} fue {r['weekday']} {int(r['date'][-2:])} feb "
                f"(mediana 15–18 h {_m(r['median_afternoon'])}, pico {_m(r['max'])})."), []

    # 8) pico máximo
    if re.search(r"pico|maxim|mayor|mas tiendas|record", q):
        p = k["peak"]
        t = pd.Timestamp(p["ts"][:19])
        return (f"El pico fue de {_n(p['value'])} tiendas visibles el {_when(p['ts'])}."),\
            [_focus(t - pd.Timedelta(hours=2), t + pd.Timedelta(hours=2))]

    # 9) promedio / disponibilidad
    if re.search(r"promedio|media|disponibilidad|esperado|baseline", q):
        return (f"En horas pico (15–18 h) el promedio es {_m(k['avg_peak_hours'])}. La disponibilidad frente a "
                f"lo esperado (08–23 h) fue {_pct(k['availability_vs_baseline_pct'])}, con "
                f"{k['incidents_count']} incidentes y {k['degraded_minutes']:.0f} min degradados."), []

    return ("Puedo responder sobre el pico de tiendas visibles, incidentes y caídas, un día u hora concretos "
            "(p. ej. «¿qué pasó el 10 de febrero a las 3 pm?»), comparar días, la hora con más tiendas, "
            "cierres programados y huecos en los datos."), []
