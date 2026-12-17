"""Analítica sobre la serie de tiendas visibles.

Diseño:
- Funciones puras de detección/cálculo (``compute_*`` / ``detect_*``) que reciben Series/DataFrames.
- ``Dataset``: contenedor inmutable con la serie limpia y los derivados precalculados
  (serie 1 min, baseline, huecos, incidentes, cierres programados).
- Funciones de consulta (``summary``, ``series``, ``daily``, ...) que reciben un ``Dataset``
  y devuelven estructuras JSON-serializables (dict/list con tipos nativos). Son las mismas
  que usa la API y que podrá usar el chatbot como "tools".

Todas las marcas de tiempo internas son naive en hora local (America/Bogota, UTC-5, sin DST).
"""
from __future__ import annotations

import math
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from functools import lru_cache
from typing import Any, Iterable

import numpy as np
import pandas as pd

from . import config, etl

# --------------------------------------------------------------------------------------
# Parámetros (documentados en README.md)
# --------------------------------------------------------------------------------------
INTERVAL_S = config.INTERVAL_SECONDS
GAP_MIN_SECONDS = 1.5 * INTERVAL_S          # separación > 15 s entre puntos válidos = hueco
PEAK_HOURS = (15, 18)                       # 15:00-18:00 (meseta de la curva diaria)
OPERATING_HOURS = (8, 23)                   # 08:00-23:00 para availability_vs_baseline_pct

# Incidentes
INC_MIN_BASELINE = 500_000                  # solo se evalúa cuando la baseline >= 500k
INC_CORE_DEFICIT = 0.25                     # valor < esperado * (1 - 0.25)
INC_EDGE_DEFICIT = 0.10                     # bordes del evento: déficit >= 10%
INC_MIN_CORE_MIN = 2                        # sostenido >= 2 min
INC_MERGE_GAP_MIN = 5                       # fusionar eventos separados < 5 min
INC_LEVEL_WINDOW_MIN = 60                   # ventana del nivel local (mediana de ratios)
INC_LEVEL_WARMUP_MIN = 30                   # primeros minutos elegibles para inicializar nivel
INC_ABRUPT_DROP = 0.20                      # caída vs. nivel de los 10 min previos >= 20%
INC_PRE_WINDOW_MIN = 10

# Anomalías menores (inestabilidad): sobre datos de 10 s
ANOM_DEFICIT = 0.10                         # >= 10% bajo lo esperado
ANOM_MIN_SECONDS = 30                       # durante >= 30 s (3+ muestras)
ANOM_MERGE_SECONDS = 120                    # tramos separados < 2 min se fusionan
ANOM_MIN_REAL_DROP = 0.08                   # y el valor realmente cae >= 8% vs. los 3 min previos
ANOM_PRE_SECONDS = 180

# Cierres programados
SCH_FALL_PER_MIN = 0.01                     # minuto "cayendo": baja > 1% vs minuto anterior
SCH_MIN_DROP = 0.15                         # caída total >= 15%
SCH_MAX_DURATION_MIN = 10                   # en <= 10 min (rampas de ~5 min en la métrica)
SCH_TOLERANCE_MIN = 3                       # misma hora del día +-3 min
SCH_MIN_DAYS = 5                            # en >= 5 días distintos

RESOLUTIONS = {"10s": "10s", "1m": "1min", "5m": "5min", "15m": "15min", "1h": "1h"}
RESOLUTION_SECONDS = {"10s": 10, "1m": 60, "5m": 300, "15m": 900, "1h": 3600}
MAX_AUTO_POINTS = 5000

WEEKDAYS_ES = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"]
_WEEKDAY_ALIASES = {
    **{w: i for i, w in enumerate(WEEKDAYS_ES)},
    "miercoles": 2, "sabado": 5,
    "monday": 0, "tuesday": 1, "wednesday": 2, "thursday": 3, "friday": 4, "saturday": 5, "sunday": 6,
    "lun": 0, "mar": 1, "mie": 2, "mié": 2, "jue": 3, "vie": 4, "sab": 5, "sáb": 5, "dom": 6,
}


# --------------------------------------------------------------------------------------
# Utilidades de formato / parseo
# --------------------------------------------------------------------------------------
def fmt_ts(ts: Any) -> str | None:
    """Timestamp naive local -> ISO 8601 con offset -05:00."""
    if ts is None or (isinstance(ts, float) and math.isnan(ts)) or ts is pd.NaT:
        return None
    ts = pd.Timestamp(ts)
    if ts.tzinfo is not None:
        ts = ts.tz_convert("America/Bogota").tz_localize(None)
    return ts.strftime("%Y-%m-%dT%H:%M:%S") + config.UTC_OFFSET


def num(x: Any, ndigits: int | None = None) -> float | int | None:
    """Convierte a número nativo JSON (None si NaN)."""
    if x is None:
        return None
    try:
        xf = float(x)
    except (TypeError, ValueError):
        return None
    if math.isnan(xf) or math.isinf(xf):
        return None
    if ndigits is not None:
        xf = round(xf, ndigits)
        if ndigits == 0:
            return int(xf)
    if xf.is_integer() and abs(xf) < 2**53:
        return int(xf)
    return xf


def parse_ts(value: str | None, *, end_of_day: bool = False) -> pd.Timestamp | None:
    """Parsea ISO 8601 (con o sin offset) o 'YYYY-MM-DD'. Devuelve naive en hora local.

    Fecha sin hora: inicio del día, o fin del día (23:59:59) si ``end_of_day``.
    Lanza ValueError si no es válido.
    """
    if value is None or str(value).strip() == "":
        return None
    s = str(value).strip().replace(" ", "T", 1) if "T" not in str(value) else str(value).strip()
    s = s.replace("Z", "+00:00")
    try:
        ts = pd.Timestamp(s)
    except Exception as exc:  # noqa: BLE001
        raise ValueError(f"fecha/hora inválida: {value!r}") from exc
    if ts is pd.NaT:
        raise ValueError(f"fecha/hora inválida: {value!r}")
    if ts.tzinfo is not None:
        ts = ts.tz_convert("America/Bogota").tz_localize(None)
    date_only = len(str(value).strip()) <= 10
    if date_only and end_of_day:
        ts = ts + pd.Timedelta(days=1) - pd.Timedelta(seconds=1)
    return ts


def parse_weekday(value: str | int | None) -> int | None:
    """'lunes'..'domingo' (con o sin tilde), nombres en inglés o 0-6 (0 = lunes)."""
    if value is None or str(value).strip() == "":
        return None
    s = str(value).strip().lower()
    if s.isdigit():
        i = int(s)
        if 0 <= i <= 6:
            return i
        raise ValueError("weekday numérico debe estar entre 0 (lunes) y 6 (domingo)")
    if s in _WEEKDAY_ALIASES:
        return _WEEKDAY_ALIASES[s]
    raise ValueError(f"weekday inválido: {value!r} (use lunes..domingo o 0-6, 0 = lunes)")


# --------------------------------------------------------------------------------------
# Cálculos puros
# --------------------------------------------------------------------------------------
def valid_series(df: pd.DataFrame) -> pd.Series:
    s = df.loc[df["valid"], ["ts", "value"]].set_index("ts")["value"]
    return s.sort_index()


def minute_series(s10: pd.Series) -> pd.Series:
    """Media por minuto sobre una rejilla completa de días calendario (NaN en huecos)."""
    m = s10.resample("1min").mean()
    start = m.index.min().normalize()
    end = m.index.max().normalize() + pd.Timedelta(days=1) - pd.Timedelta(minutes=1)
    return m.reindex(pd.date_range(start, end, freq="1min"))


def compute_baseline(m1: pd.Series) -> pd.Series:
    """Baseline leave-one-out: para cada minuto del día, mediana de ese minuto en los OTROS días."""
    n_days = len(m1) // 1440
    mat = m1.to_numpy().reshape(n_days, 1440)
    base = np.full_like(mat, np.nan)
    with np.errstate(all="ignore"):
        import warnings
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", category=RuntimeWarning)
            for i in range(n_days):
                base[i] = np.nanmedian(np.delete(mat, i, axis=0), axis=0)
    return pd.Series(base.ravel(), index=m1.index, name="baseline")


def compute_gaps(s10: pd.Series) -> list[dict]:
    """Huecos entre puntos válidos consecutivos (> 15 s). start/end = últimos/primeros puntos con dato."""
    idx = s10.index
    dt = idx.to_series().diff().dt.total_seconds()
    gaps = []
    for pos in np.where(dt.to_numpy() > GAP_MIN_SECONDS)[0]:
        start, end = idx[pos - 1], idx[pos]
        dur = (end - start).total_seconds() / 60
        nightly = (dur >= 180 and (start.hour >= 23 or start.hour < 1) and 5 <= end.hour <= 7)
        gaps.append({
            "start": start, "end": end, "duration_min": dur,
            "missing_points": int(round((end - start).total_seconds() / INTERVAL_S)) - 1,
            "kind": "nightly" if nightly else "missing",
        })
    return gaps


def detect_drop_events(m1: pd.Series) -> list[dict]:
    """Caídas bruscas: tramos de minutos consecutivos cayendo > 1%/min cuya caída total >= 15%
    en <= 10 min. Devuelve start (último minuto alto), end (último minuto cayendo) y drop."""
    v = m1.to_numpy()
    idx = m1.index
    falling = np.zeros(len(v), dtype=bool)
    falling[1:] = v[1:] < v[:-1] * (1 - SCH_FALL_PER_MIN)
    events = []
    i = 0
    n = len(v)
    while i < n:
        if not falling[i]:
            i += 1
            continue
        j = i
        while j + 1 < n and falling[j + 1]:
            j += 1
        s_i = i - 1
        hi, lo = v[s_i], v[j]
        if hi > 0 and not np.isnan(hi) and not np.isnan(lo):
            drop = 1 - lo / hi
            dur = j - s_i
            if drop >= SCH_MIN_DROP and dur <= SCH_MAX_DURATION_MIN:
                events.append({"start": idx[s_i], "end": idx[j], "from": hi, "to": lo, "drop": drop})
        i = j + 1
    return events


def _circ_minute_dist(a: int, b: int) -> int:
    d = abs(a - b) % 1440
    return min(d, 1440 - d)


def detect_scheduled(m1: pd.Series, s10: pd.Series) -> list[dict]:
    """Caídas bruscas que recurren a la misma hora del día (+-3 min) en >= 5 días distintos."""
    drops = detect_drop_events(m1)
    for d in drops:
        d["mod"] = d["start"].hour * 60 + d["start"].minute
        # día "operativo": las caídas de 00:00-00:06 pertenecen a la noche del día anterior
        d["op_day"] = (d["start"] - pd.Timedelta(hours=1)).normalize()
    out = []
    for d in drops:
        days = {e["op_day"] for e in drops if _circ_minute_dist(e["mod"], d["mod"]) <= SCH_TOLERANCE_MIN}
        if len(days) < SCH_MIN_DAYS:
            continue
        cluster_mods = sorted(e["mod"] for e in drops
                              if _circ_minute_dist(e["mod"], d["mod"]) <= SCH_TOLERANCE_MIN)
        typical = cluster_mods[len(cluster_mods) // 2]
        win = s10[d["start"]: d["end"] + pd.Timedelta(seconds=59)]
        min_ts = win.idxmin() if len(win) else d["end"]
        min_val = win.min() if len(win) else d["to"]
        drop_pct = (1 - min_val / d["from"]) * 100
        hhmm = f"{typical // 60:02d}:{typical % 60:02d}"
        label = "apagado nocturno" if drop_pct >= 80 else "cierre escalonado"
        out.append({
            "id": f"sch-{d['start']:%Y-%m-%d-%H%M}",
            "type": "scheduled",
            "start": d["start"], "end": d["end"],
            "duration_min": (d["end"] - d["start"]).total_seconds() / 60,
            "baseline_value": d["from"], "min_value": min_val, "min_ts": min_ts,
            "drop_pct": drop_pct, "severity": "low", "lost_store_minutes": 0.0,
            "description": (f"Cierre programado ({label}) {d['start']:%H:%M}-{d['end']:%H:%M}: caída de "
                            f"{drop_pct:.0f}% que se repite a ~{hhmm} en {len(days)} días."),
            "recurring_days": len(days), "typical_time": hhmm,
        })
    return sorted(out, key=lambda e: e["start"])


def compute_level(m1: pd.Series, baseline: pd.Series) -> pd.DataFrame:
    """Nivel local del día respecto a la baseline (k) y valor esperado = baseline * k.

    k = mediana del ratio valor/baseline de los últimos 60 minutos "no degradados" del mismo día
    (los minutos con déficit >= 25% no actualizan el nivel -> el nivel queda congelado durante
    un incidente). Se inicializa con la mediana de los primeros 30 minutos elegibles del día.
    """
    v = m1.to_numpy()
    b = baseline.to_numpy()
    k_arr = np.full(len(v), np.nan)
    eligible = (b >= INC_MIN_BASELINE) & ~np.isnan(v) & ~np.isnan(b)
    ratio = np.where(eligible, v / np.where(b > 0, b, np.nan), np.nan)
    days = m1.index.normalize()
    for day in pd.unique(days):
        pos = np.where(days == day)[0]
        elig_pos = pos[eligible[pos]]
        if len(elig_pos) == 0:
            continue
        hist: deque = deque(ratio[elig_pos[:INC_LEVEL_WARMUP_MIN]], maxlen=INC_LEVEL_WINDOW_MIN)
        for p in elig_pos:
            k = float(np.clip(np.median(hist), 0.5, 1.5))
            k_arr[p] = k
            deficit = 1 - ratio[p] / k
            if deficit < INC_CORE_DEFICIT:
                hist.append(ratio[p])
    expected = b * k_arr
    deficit = 1 - v / expected
    return pd.DataFrame({"value": v, "baseline": b, "k": k_arr, "expected": expected,
                         "deficit": deficit, "eligible": eligible}, index=m1.index)


def _severity(drop_pct: float, duration_min: float) -> str:
    if drop_pct >= 50 and duration_min >= 30:
        return "critical"
    if drop_pct >= 40 or (drop_pct >= 30 and duration_min >= 30):
        return "high"
    if drop_pct >= 25:
        return "medium"
    return "low"


def _fmt_m(x: float) -> str:
    return f"{x / 1e6:.2f}M".replace(".", ",")


def detect_incidents(level: pd.DataFrame, s10: pd.Series, scheduled: list[dict]) -> list[dict]:
    """Incidentes: valor < esperado*(1-0.25) sostenido >= 2 min (baseline >= 500k), fusionando
    eventos separados < 5 min, extendiendo bordes mientras el déficit sea >= 10%, y exigiendo
    una caída brusca (>= 20% vs. la mediana de los 10 min previos)."""
    deficit = level["deficit"].to_numpy()
    eligible = level["eligible"].to_numpy()
    idx = level.index
    core = eligible & (deficit >= INC_CORE_DEFICIT)
    core_pos = np.where(core)[0]
    if len(core_pos) == 0:
        return []
    # agrupar núcleos (separación < 5 min -> mismo evento)
    groups: list[list[int]] = [[core_pos[0]]]
    for p in core_pos[1:]:
        if p - groups[-1][-1] <= INC_MERGE_GAP_MIN:
            groups[-1].append(p)
        else:
            groups.append([p])
    sched_starts = [e["start"] for e in scheduled]
    out = []
    for g in groups:
        if len(g) < INC_MIN_CORE_MIN:
            continue
        a, z = g[0], g[-1]
        while a - 1 >= 0 and eligible[a - 1] and deficit[a - 1] >= INC_EDGE_DEFICIT:
            a -= 1
        while z + 1 < len(idx) and eligible[z + 1] and deficit[z + 1] >= INC_EDGE_DEFICIT:
            z += 1
        start, end = idx[a], idx[z] + pd.Timedelta(minutes=1)
        # caída brusca vs. nivel previo
        pre = level["value"].iloc[max(0, a - INC_PRE_WINDOW_MIN):a].median()
        ev = level.iloc[a:z + 1]
        if not (pre > 0) or (1 - ev["value"].min() / pre) < INC_ABRUPT_DROP:
            continue
        # no confundir con cierres programados ligeramente desfasados
        if any(abs((start - s).total_seconds()) <= 5 * 60 for s in sched_starts):
            continue
        w10 = s10[start: end - pd.Timedelta(seconds=1)]
        min_ts = w10.idxmin()
        min_val = float(w10.min())
        ref = float(level["expected"].loc[min_ts.floor("1min")])
        drop_pct = (1 - min_val / ref) * 100
        dur = (end - start).total_seconds() / 60
        lost = float(np.nansum(np.clip(ev["expected"] - ev["value"], 0, None)))  # x 1 min
        sev = _severity(drop_pct, dur)
        out.append({
            "id": f"inc-{start:%Y-%m-%d-%H%M}",
            "type": "incident",
            "start": start, "end": end, "duration_min": dur,
            "baseline_value": ref, "min_value": min_val, "min_ts": min_ts,
            "drop_pct": drop_pct, "severity": sev, "lost_store_minutes": lost,
            "description": (f"Caída de tiendas visibles de ~{_fmt_m(ref)} a {_fmt_m(min_val)} "
                            f"(-{drop_pct:.0f}%) durante {dur:.0f} min."),
            "pre_event_value": float(pre),
            "baseline_raw": float(level["baseline"].loc[min_ts.floor("1min")]),
        })
    return out


def detect_anomalies(level: pd.DataFrame, s10: pd.Series, exclude: list[dict]) -> list[dict]:
    """Inestabilidades menores sobre la serie de 10 s: déficit >= 10% vs. esperado durante >= 30 s,
    con caída real >= 8% respecto al máximo de los 3 min previos (descarta aperturas que solo
    arrancan más lento que otros días) y fuera de incidentes / cierres programados."""
    exp10 = level["expected"].reindex(s10.index.floor("1min")).to_numpy()
    v = s10.to_numpy()
    with np.errstate(all="ignore"):
        bad = ~np.isnan(exp10) & (v < exp10 * (1 - ANOM_DEFICIT))
    idx = s10.index
    # tramos contiguos de puntos "bad", luego fusión de tramos cercanos
    runs: list[list[int]] = []
    for p in np.where(bad)[0]:
        if runs and (idx[p] - idx[runs[-1][1]]).total_seconds() <= ANOM_MERGE_SECONDS:
            runs[-1][1] = p
        else:
            runs.append([p, p])
    out = []
    for i, j in runs:
        start, end = idx[i], idx[j] + pd.Timedelta(seconds=INTERVAL_S)
        dur_s = (end - start).total_seconds()
        if dur_s < ANOM_MIN_SECONDS:
            continue
        overlaps = any(start < e["end"] + pd.Timedelta(minutes=2) and end > e["start"] - pd.Timedelta(minutes=2)
                       for e in exclude)
        if overlaps:
            continue
        seg = slice(i, j + 1)
        k = int(np.argmin(v[seg])) + i
        pre = s10[start - pd.Timedelta(seconds=ANOM_PRE_SECONDS): start - pd.Timedelta(seconds=1)]
        if len(pre) == 0 or v[k] > pre.max() * (1 - ANOM_MIN_REAL_DROP):
            continue
        ref = float(exp10[k])
        drop_pct = (1 - v[k] / ref) * 100
        seg_bad = bad[seg]
        lost = float(np.sum((exp10[seg] - v[seg])[seg_bad]) * INTERVAL_S / 60)
        out.append({
            "id": f"anom-{start:%Y-%m-%d-%H%M}",
            "type": "anomaly",
            "start": start, "end": end, "duration_min": dur_s / 60,
            "baseline_value": ref, "min_value": float(v[k]), "min_ts": idx[k],
            "drop_pct": drop_pct, "severity": "low", "lost_store_minutes": lost,
            "description": (f"Inestabilidad menor: {drop_pct:.0f}% bajo lo esperado durante "
                            f"{dur_s / 60:.1f} min (no alcanza el umbral de incidente).".replace(".", ",", 1)),
            "pre_event_value": float(pre.max()),
        })
    return out


# --------------------------------------------------------------------------------------
# Dataset (cache en memoria)
# --------------------------------------------------------------------------------------
@dataclass
class Dataset:
    df: pd.DataFrame
    meta: dict
    s10: pd.Series = field(init=False)
    m1: pd.Series = field(init=False)
    baseline: pd.Series = field(init=False)
    level: pd.DataFrame = field(init=False)
    gaps: list[dict] = field(init=False)
    scheduled: list[dict] = field(init=False)
    incidents: list[dict] = field(init=False)
    anomalies: list[dict] = field(init=False)

    def __post_init__(self) -> None:
        self.s10 = valid_series(self.df)
        self.m1 = minute_series(self.s10)
        self.baseline = compute_baseline(self.m1)
        self.level = compute_level(self.m1, self.baseline)
        self.gaps = compute_gaps(self.s10)
        self.scheduled = detect_scheduled(self.m1, self.s10)
        self.incidents = detect_incidents(self.level, self.s10, self.scheduled)
        self.anomalies = detect_anomalies(self.level, self.s10, self.incidents + self.scheduled)

    @property
    def start(self) -> pd.Timestamp:
        return self.df["ts"].iloc[0]

    @property
    def end(self) -> pd.Timestamp:
        return self.df["ts"].iloc[-1]


@lru_cache(maxsize=1)
def get_dataset() -> Dataset:
    df, meta = etl.build()
    return Dataset(df, meta)


# --------------------------------------------------------------------------------------
# Consultas (API / tools del chatbot)
# --------------------------------------------------------------------------------------
def _event_out(e: dict) -> dict:
    out = {
        "id": e["id"], "type": e["type"], "start": fmt_ts(e["start"]), "end": fmt_ts(e["end"]),
        "duration_min": num(e["duration_min"], 2), "baseline_value": num(e["baseline_value"], 0),
        "min_value": num(e["min_value"], 0), "min_ts": fmt_ts(e["min_ts"]),
        "drop_pct": num(e["drop_pct"], 2), "severity": e["severity"],
        "lost_store_minutes": num(e["lost_store_minutes"], 0), "description": e["description"],
    }
    for extra in ("pre_event_value", "baseline_raw"):
        if extra in e:
            out[extra] = num(e[extra], 0)
    for extra in ("recurring_days", "typical_time"):
        if extra in e:
            out[extra] = e[extra]
    return out


def _gap_out(g: dict) -> dict:
    return {"start": fmt_ts(g["start"]), "end": fmt_ts(g["end"]),
            "duration_min": num(g["duration_min"], 2), "kind": g["kind"],
            "missing_points": g["missing_points"]}


def list_gaps(ds: Dataset, kind: str | None = None) -> list[dict]:
    if kind not in (None, "", "all", "nightly", "missing"):
        raise ValueError("kind debe ser nightly|missing|all")
    return [_gap_out(g) for g in ds.gaps if kind in (None, "", "all") or g["kind"] == kind]


def list_incidents(ds: Dataset, type: str = "incident", min_drop: float | None = None,
                   start: str | None = None, end: str | None = None) -> list[dict]:
    type = (type or "incident").lower()
    pools = {"incident": ds.incidents, "scheduled": ds.scheduled, "anomaly": ds.anomalies,
             "all": ds.incidents + ds.scheduled + ds.anomalies}
    if type not in pools:
        raise ValueError("type debe ser incident|scheduled|anomaly|all")
    if min_drop is not None and not (0 <= min_drop <= 100):
        raise ValueError("min_drop debe estar entre 0 y 100 (porcentaje)")
    t0, t1 = parse_ts(start), parse_ts(end, end_of_day=True)
    events = sorted(pools[type], key=lambda e: e["start"])
    out = []
    for e in events:
        if min_drop is not None and e["drop_pct"] < min_drop:
            continue
        if t0 is not None and e["end"] < t0:
            continue
        if t1 is not None and e["start"] > t1:
            continue
        out.append(_event_out(e))
    return out


def _coverage(ds: Dataset, t0: pd.Timestamp, t1: pd.Timestamp, n_points: int) -> float:
    expected = int((t1 - t0).total_seconds() // INTERVAL_S) + 1
    return n_points / expected * 100 if expected > 0 else 0.0


def summary(ds: Dataset) -> dict:
    s = ds.s10
    peak_ts = s.idxmax()
    start, end = ds.start, ds.end
    expected = int((end - start).total_seconds() // INTERVAL_S) + 1
    n_valid = int(len(s))
    missing_min = sum(g["missing_points"] for g in ds.gaps) * INTERVAL_S / 60
    unplanned = [g for g in ds.gaps if g["kind"] == "missing"]
    unplanned_missing_min = sum(g["missing_points"] for g in unplanned) * INTERVAL_S / 60
    nightly_missing_pts = sum(g["missing_points"] for g in ds.gaps if g["kind"] == "nightly")
    h = s.index.hour
    avg_peak = s[(h >= PEAK_HOURS[0]) & (h < PEAK_HOURS[1])].mean()
    daily_rows = daily(ds)
    full_days = [r["max"] for r in daily_rows if not r["is_partial"] and r["max"] is not None]
    lv = ds.level
    hh = lv.index.hour
    op = (hh >= OPERATING_HOURS[0]) & (hh < OPERATING_HOURS[1]) & lv["value"].notna() & lv["baseline"].notna()
    avail = lv.loc[op, "value"].sum() / lv.loc[op, "baseline"].sum() * 100
    return {
        "metric": {
            "name": config.METRIC_NAME, "label": config.METRIC_LABEL,
            "description": config.METRIC_DESCRIPTION, "interval_seconds": INTERVAL_S,
            "timezone": config.TIMEZONE,
        },
        "range": {"start": fmt_ts(start), "end": fmt_ts(end)},
        "coverage": {
            "points": n_valid, "expected_points": expected,
            "pct": num(n_valid / expected * 100, 2),
            "gaps_count": len(ds.gaps), "missing_minutes": num(missing_min, 2),
            # añadidos
            "raw_points": int(len(ds.df)), "invalid_points": int((~ds.df["valid"]).sum()),
            "unplanned_gaps_count": len(unplanned),
            "unplanned_missing_minutes": num(unplanned_missing_min, 2),
            "pct_excluding_nightly": num(n_valid / (expected - nightly_missing_pts) * 100, 2),
        },
        "kpis": {
            "peak": {"value": num(s.max()), "ts": fmt_ts(peak_ts)},
            "avg_peak_hours": num(avg_peak, 0),
            "peak_hours": f"{PEAK_HOURS[0]:02d}:00-{PEAK_HOURS[1]:02d}:00",
            "median_daily_peak": num(np.median(full_days), 0) if full_days else None,
            "incidents_count": len(ds.incidents),
            "degraded_minutes": num(sum(e["duration_min"] for e in ds.incidents), 2),
            "lost_store_minutes": num(sum(e["lost_store_minutes"] for e in ds.incidents), 0),
            "availability_vs_baseline_pct": num(avail, 2),
            # añadidos
            "scheduled_events_count": len(ds.scheduled),
            "anomalies_count": len(ds.anomalies),
            "operating_hours": f"{OPERATING_HOURS[0]:02d}:00-{OPERATING_HOURS[1]:02d}:00",
        },
    }


def _auto_resolution(t0: pd.Timestamp, t1: pd.Timestamp) -> str:
    span = max((t1 - t0).total_seconds(), 1)
    for r in ("10s", "1m", "5m", "15m", "1h"):
        if span / RESOLUTION_SECONDS[r] <= MAX_AUTO_POINTS:
            return r
    return "1h"


def _range(ds: Dataset, start: str | None, end: str | None) -> tuple[pd.Timestamp, pd.Timestamp]:
    t0 = parse_ts(start) or ds.start
    t1 = parse_ts(end, end_of_day=True) or ds.end
    if t1 < t0:
        raise ValueError("end debe ser posterior a start")
    return t0, t1


def series(ds: Dataset, start: str | None = None, end: str | None = None,
           resolution: str | None = None, baseline: bool = False) -> dict:
    t0, t1 = _range(ds, start, end)
    if resolution in (None, "", "auto"):
        resolution = _auto_resolution(t0, t1)
    if resolution not in RESOLUTIONS:
        raise ValueError("resolution debe ser 10s|1m|5m|15m|1h")
    freq = RESOLUTIONS[resolution]
    n_est = (t1 - t0).total_seconds() / RESOLUTION_SECONDS[resolution]
    if n_est > 200_000:
        raise ValueError(f"demasiados puntos ({int(n_est)}); use una resolución mayor o un rango menor")
    grid = pd.date_range(t0.floor(freq), t1.floor(freq), freq=freq)
    s = ds.s10[t0:t1]
    if resolution == "10s":
        vals = s.reindex(grid)
    else:
        vals = s.resample(freq).mean().reindex(grid)
    points = [[fmt_ts(t), num(v, 0 if resolution == "10s" else 1)] for t, v in zip(grid, vals.to_numpy())]
    base_out = None
    if baseline:
        b = ds.baseline[t0.floor("1min"):t1]
        if resolution == "10s":
            bvals = b.reindex(grid.floor("1min")).to_numpy()
        elif resolution == "1m":
            bvals = b.reindex(grid).to_numpy()
        else:
            bvals = b.resample(freq).mean().reindex(grid).to_numpy()
        base_out = [[fmt_ts(t), num(v, 1)] for t, v in zip(grid, bvals)]
    return {"resolution": resolution, "start": fmt_ts(t0), "end": fmt_ts(t1),
            "points": points, "baseline": base_out}


def daily(ds: Dataset) -> list[dict]:
    s = ds.s10
    dates = s.index.normalize()
    gaps_missing = [g for g in ds.gaps if g["kind"] == "missing"]
    rows = []
    for d, grp in s.groupby(dates):
        h = grp.index.hour
        aft = grp[(h >= PEAK_HOURS[0]) & (h < PEAK_HOURS[1])]
        oper = grp[(h >= OPERATING_HOURS[0]) & (h < OPERATING_HOURS[1])]
        d_end = d + pd.Timedelta(days=1)
        missing = 0
        for g in gaps_missing:
            if d <= g["start"] < d_end:
                missing += g["missing_points"]
        n = len(grp)
        first, last = grp.index[0], grp.index[-1]
        is_partial = bool(first.hour * 60 + first.minute > 6 * 60 + 30 or last < d + pd.Timedelta(hours=23, minutes=59))
        n_inc = sum(1 for e in ds.incidents if d <= e["start"] < d_end)
        rows.append({
            "date": d.strftime("%Y-%m-%d"), "weekday": WEEKDAYS_ES[d.weekday()],
            "min": num(grp.min()), "max": num(grp.max()), "mean": num(grp.mean(), 0),
            "median_afternoon": num(aft.median(), 0) if len(aft) else None,
            "peak_ts": fmt_ts(grp.idxmax()),
            "coverage_pct": num(n / (n + missing) * 100, 2),
            "is_partial": is_partial, "incidents": n_inc,
            # añadidos
            "weekday_num": int(d.weekday()), "points": int(n), "missing_minutes": num(missing * INTERVAL_S / 60, 2),
            "first_ts": fmt_ts(first), "last_ts": fmt_ts(last),
            "scheduled_events": sum(1 for e in ds.scheduled if d <= e["start"] < d_end),
            "min_operating_hours": num(oper.min()) if len(oper) else None,
        })
    return rows


def heatmap(ds: Dataset, metric: str = "mean") -> dict:
    if metric not in ("mean", "max", "min", "median"):
        raise ValueError("metric debe ser mean|max (también min|median)")
    s = ds.s10
    hourly = getattr(s.resample("1h"), metric)()
    days = pd.date_range(s.index[0].normalize(), s.index[-1].normalize(), freq="D")
    grid = pd.date_range(days[0], days[-1] + pd.Timedelta(hours=23), freq="1h")
    vals = hourly.reindex(grid).to_numpy().reshape(len(days), 24)
    cells = [[di, h, num(vals[di, h], 0)] for di in range(len(days)) for h in range(24)]
    return {"metric": metric, "days": [d.strftime("%Y-%m-%d") for d in days],
            "weekdays": [WEEKDAYS_ES[d.weekday()] for d in days],
            "hours": list(range(24)), "cells": cells}


def hourly_profile(ds: Dataset, weekday: str | int | None = None) -> list[dict]:
    wd = parse_weekday(weekday)
    s = ds.s10
    if wd is not None:
        s = s[s.index.weekday == wd]
    out = []
    hours = s.index.hour
    for h in range(24):
        x = s[hours == h]
        if len(x) == 0:
            out.append({"hour": h, "mean": None, "median": None, "p10": None, "p90": None, "points": 0})
            continue
        out.append({"hour": h, "mean": num(x.mean(), 0), "median": num(x.median(), 0),
                    "p10": num(x.quantile(0.1), 0), "p90": num(x.quantile(0.9), 0),
                    "points": int(len(x))})
    return out


def _in_gap(ds: Dataset, t: pd.Timestamp) -> bool:
    if t < ds.s10.index[0] or t > ds.s10.index[-1]:
        return True
    return any(g["start"] < t < g["end"] for g in ds.gaps)


def value_at(ds: Dataset, ts: str) -> dict:
    t = parse_ts(ts)
    if t is None:
        raise ValueError("ts es obligatorio")
    s = ds.s10
    pos = s.index.get_indexer([t], method="nearest")[0]
    near_ts, near_val = s.index[pos], float(s.iloc[pos])
    in_gap = _in_gap(ds, t)
    bkey = t.floor("1min")
    b = ds.baseline.get(bkey, np.nan)
    exp = ds.level["expected"].get(bkey, np.nan)
    if in_gap:
        out = {"ts": fmt_ts(t.round("10s")), "value": None, "in_gap": True, "baseline": num(b, 0),
               "nearest": {"ts": fmt_ts(near_ts), "value": num(near_val)}}
    else:
        out = {"ts": fmt_ts(near_ts), "value": num(near_val), "in_gap": False, "baseline": num(b, 0)}
        if not np.isnan(b) and b > 0:
            out["vs_baseline_pct"] = num((near_val / b - 1) * 100, 2)
    out["expected"] = num(exp, 0)
    active = [e["id"] for e in ds.incidents + ds.scheduled if e["start"] <= t < e["end"]]
    out["active_events"] = active
    return out


def stats_range(ds: Dataset, start: str | None = None, end: str | None = None) -> dict:
    t0, t1 = _range(ds, start, end)
    s = ds.s10[t0:t1]
    base = {"start": fmt_ts(t0), "end": fmt_ts(t1), "points": int(len(s)),
            "coverage_pct": num(_coverage(ds, t0, t1, len(s)), 2)}
    if len(s) == 0:
        return {**base, "min": None, "min_ts": None, "max": None, "max_ts": None,
                "mean": None, "median": None}
    b = ds.baseline[t0.floor("1min"):t1]
    m = ds.m1[t0.floor("1min"):t1]
    both = m.notna() & b.notna()
    vs_base = (m[both].sum() / b[both].sum() * 100) if both.any() and b[both].sum() > 0 else None
    return {**base, "min": num(s.min()), "min_ts": fmt_ts(s.idxmin()), "max": num(s.max()),
            "max_ts": fmt_ts(s.idxmax()), "mean": num(s.mean(), 0), "median": num(s.median(), 0),
            "p10": num(s.quantile(0.1), 0), "p90": num(s.quantile(0.9), 0),
            "availability_vs_baseline_pct": num(vs_base, 2),
            "incidents": [e["id"] for e in ds.incidents if e["start"] <= t1 and e["end"] >= t0]}


def compare_periods(ds: Dataset, a_start: str, a_end: str, b_start: str, b_end: str) -> dict:
    if not all([a_start, a_end, b_start, b_end]):
        raise ValueError("a_start, a_end, b_start y b_end son obligatorios")
    a = stats_range(ds, a_start, a_end)
    b = stats_range(ds, b_start, b_end)
    diff, diff_pct = {}, {}
    for k in ("mean", "median", "min", "max", "p10", "p90"):
        va, vb = a.get(k), b.get(k)
        if va is None or vb is None:
            diff[k] = diff_pct[k] = None
            continue
        diff[k] = num(vb - va, 0)
        diff_pct[k] = num((vb - va) / va * 100, 2) if va else None
    return {"a": a, "b": b, "diff": diff, "diff_pct": diff_pct,
            "note": "diff = b - a; diff_pct = (b - a) / a * 100"}
